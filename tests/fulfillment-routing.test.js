const assert = require("node:assert/strict");
const test = require("node:test");
const mongoose = require("mongoose");
const {
  getCoordinates, distanceMeters, resolvePickupStore, findCompanyDriver,
  isCompanyFulfillableProduct,
  reconcileUnassignedPickupStores,
} = require("../helpers/fulfillment-routing");
const { assignDriverToOrder } = require("../service/dispatchService");
const { dispatchPendingOrders } = require("../service/dispatchScheduler");
const orderRouter = require("../routers/orders");

function query(value) {
  const chain = {
    lean: () => chain, select: () => chain, sort: () => chain, populate: () => chain,
    limit: () => chain, session: () => chain,
    then: (resolve, reject) => Promise.resolve(value).then(resolve, reject),
  };
  return chain;
}

function store(id, longitude, company = false, overrides = {}) {
  return {
    _id: id, isCompanyOwned: company, isOpen: true, approvalStatus: "approved",
    location: { coordinates: [longitude, 0] }, ...overrides,
  };
}

function storeModel(stores) {
  return { find: (filter) => {
    assert.deepEqual(filter, { approvalStatus: "approved", isOpen: { $ne: false }, isSuspended: { $ne: true }, depositBlocked: { $ne: true } });
    return query(stores.filter((entry) => entry.approvalStatus === "approved" && entry.isOpen !== false && !entry.isSuspended && !entry.depositBlocked));
  } };
}

test("pickup preserves a nearby preferred partner and otherwise chooses the nearest partner within 10 km", async () => {
  const Store = storeModel([store("preferred", 0.08), store("nearest", 0.01), store("company", 0, true)]);
  const customerLocation = { latitude: 0, longitude: 0 };
  assert.equal((await resolvePickupStore(Store, { customerLocation, preferredStoreId: "preferred" }))._id, "preferred");
  assert.equal((await resolvePickupStore(Store, { customerLocation }))._id, "nearest");
});

test("outside the 10 km partner radius, nearest company wins without a radius limit", async () => {
  const Store = storeModel([
    store("outside-partner", 0.1), store("far-company", 2, true), store("nearest-company", 1, true),
    store("closed-company", 0, true, { isOpen: false }),
    store("pending-company", 0, true, { approvalStatus: "pending" }),
  ]);
  const assigned = await resolvePickupStore(Store, {
    customerLocation: { coordinates: [0, 0] }, preferredStoreId: "outside-partner",
  });
  assert.equal(assigned._id, "nearest-company");
  assert.ok(distanceMeters([0, 0], assigned.location.coordinates) > 10000);
});

test("suspended stores cannot receive new pickup assignments", async () => {
  const Store = storeModel([store("suspended", 0, false, { isSuspended: true }), store("active", 0.01)]);
  assert.equal((await resolvePickupStore(Store, { customerLocation: { coordinates: [0, 0] }, preferredStoreId: "suspended" }))._id, "active");
});

test("company fallback uses the preferred or stable available store when proximity cannot be ranked", async () => {
  assert.equal((await resolvePickupStore(storeModel([store("sole", 30, true)])))._id, "sole");
  const companies = storeModel([store("b", 2, true), store("a", 1, true)]);
  assert.equal((await resolvePickupStore(companies))._id, "a");
  assert.equal((await resolvePickupStore(companies, { preferredStoreId: "b" }))._id, "b");
  assert.equal((await resolvePickupStore(storeModel([
    store("b", 2, true, { location: null }), store("a", 1, true, { location: null }),
  ]), { customerLocation: { coordinates: [0, 0] } }))._id, "a");
  assert.equal(await resolvePickupStore(storeModel([]), { customerLocation: { coordinates: [0, 0] } }), null);
  assert.deepEqual(getCoordinates({ longitude: 0, latitude: 0 }), [0, 0]);
  for (const location of [{ coordinates: [181, 0] }, { coordinates: [null, null] }, {}, { coordinates: [0] }]) {
    assert.equal(getCoordinates(location), null);
  }
});

test("company products are not mistaken for nearby partner coverage", () => {
  const location = { coordinates: [0, 0] };
  for (const productStore of [
    null, store("company", 0, true), store("far-partner", 1),
    store("closed", 0, false, { isOpen: false }),
    store("pending", 0, false, { approvalStatus: "pending" }),
  ]) {
    assert.equal(isCompanyFulfillableProduct({ store: productStore }, location), true);
  }
  assert.equal(isCompanyFulfillableProduct({ store: store("nearby", 0.01) }, location), false);
});

test("legacy unfinished orders get pickup stores without changing drivers, fees or schedules", async () => {
  const orders = [
    { _id: "driver-assigned", store: null, driver: "driver", deliveryStatus: "Driver Assigned",
      status: "2", deliveryFee: 19, customerLocation: { coordinates: [0, 0] } },
    { _id: "future", driver: null, deliveryStatus: "Pending", status: "1",
      dispatchStatus: "scheduled", scheduledFor: new Date("2099-01-01"), customerLocation: { coordinates: [2, 0] } },
    { _id: "partner-order", store: null, deliveryStatus: "Pending", status: "1",
      customerLocation: { coordinates: [1, 0] } },
    { _id: "already-assigned", store: "original", status: "1" },
    { _id: "completed", store: null, status: "3" },
    { _id: "delivered", store: null, status: "1", deliveryStatus: "Delivered" },
    { _id: "cancelled", store: null, status: "4" },
    { _id: "raced", store: null, status: "1" },
  ];
  const matches = (order, scope) => order.store == null &&
    !scope.status.$nin.includes(order.status) && order.deliveryStatus !== scope.deliveryStatus.$ne;
  const models = {
    Store: storeModel([store("near-company", 0, true), store("far-company", 2, true), store("partner", 1)]),
    Order: {
      find: (scope) => {
        assert.equal(scope.driver, undefined);
        assert.equal(scope.dispatchStatus, undefined);
        return query(orders.filter((order) => matches(order, scope)));
      },
      findOneAndUpdate: async (scope, update) => {
        assert.deepEqual(Object.keys(update.$set), ["store"]);
        const order = orders.find((entry) => entry._id === scope._id);
        if (order._id === "raced") order.store = "concurrent-store";
        if (!matches(order, scope)) return null;
        Object.assign(order, update.$set);
        return order;
      },
    },
  };
  assert.equal(await reconcileUnassignedPickupStores(models), 3);
  assert.equal(orders[0].store, "near-company");
  assert.equal(orders[0].driver, "driver");
  assert.equal(orders[0].deliveryFee, 19);
  assert.equal(orders[1].store, "far-company");
  assert.equal(orders[1].dispatchStatus, "scheduled");
  assert.equal(orders[1].scheduledFor.toISOString(), "2099-01-01T00:00:00.000Z");
  assert.equal(orders[2].store, "partner");
  assert.equal(orders[3].store, "original");
  for (const order of orders.slice(4, 7)) assert.equal(order.store, null);
  assert.equal(orders[7].store, "concurrent-store");
  assert.equal(await reconcileUnassignedPickupStores(models), 0);
});

test("company driver fallback selects the nearest approved available driver with capacity, without a radius", async () => {
  const drivers = [
    store("full", 0.2, true), store("nearest", 1, true), store("far", 2, true),
    store("offline", 0, true, { isAvailable: false }),
    store("suspended", 0, true, { isSuspended: true }),
  ].map((entry) => ({ isAvailable: true, ...entry }));
  const Driver = { updateMany: async () => {}, find: (filter) => {
    assert.equal(filter.approvalStatus, "approved");
    assert.equal(filter.isSuspended.$ne, true);
    assert.equal(filter.location, undefined);
    return query(drivers.filter((entry) => entry.isAvailable && !entry.isSuspended &&
      !filter._id.$nin.includes(entry._id)));
  } };
  const Order = { countDocuments: async (filter) => filter.driver === "full" ? 3 : 0 };
  assert.equal((await findCompanyDriver(Driver, Order, [0, 0]))._id, "nearest");
  assert.equal((await findCompanyDriver(Driver, Order, [0, 0], { excludedDriverIds: ["nearest"] }))._id, "far");
});

test("the sole company driver with spare capacity is the default even when another driver is full", async () => {
  const Driver = { updateMany: async () => {}, find: () => query([
    { _id: "full", location: { coordinates: [0, 0] } },
    { _id: "sole" },
  ]) };
  const Order = { countDocuments: async (filter) => filter.driver === "full" ? 3 : 0 };
  assert.equal((await findCompanyDriver(Driver, Order, [0, 0]))._id, "sole");
});

test("vehicle-sized deliveries use an exact matching idle company driver, not a smaller or already-loaded vehicle", async () => {
  const Driver = { updateMany: async () => {}, find: () => query([
    { _id: "car", vehicleType: "car", location: { coordinates: [0, 0] } },
    { _id: "loaded-van", vehicleType: "van", location: { coordinates: [0, 0] } },
    { _id: "exclusive-van", vehicleType: "van", exclusiveDelivery: "active", location: { coordinates: [0, 0] } },
    { _id: "idle-van", vehicleType: "van", location: { coordinates: [1, 0] } },
  ]) };
  const Order = { countDocuments: async (filter) => filter.driver === "loaded-van" ? 1 : 0 };
  assert.equal((await findCompanyDriver(Driver, Order, [0, 0], { requiredVehicle: "van" }))._id, "idle-van");
  assert.equal(await findCompanyDriver(Driver, Order, [0, 0], { requiredVehicle: "motorcycle" }), null);
});

function dispatchFixture({ partner = false, full = false, assigned = false, future = false, collision = false } = {}) {
  const driverId = new mongoose.Types.ObjectId();
  const candidate = {
    _id: driverId, user: "company-user", isCompanyOwned: !partner, isAvailable: true,
    approvalStatus: "approved", location: { coordinates: [1, 0] }, pushTokens: [],
    socketId: partner ? "partner-socket" : undefined,
  };
  const order = {
    _id: new mongoose.Types.ObjectId(), store: store("pickup", 0, true),
    driver: assigned ? driverId : null, orderItems: [], deliveryStatus: "Pending", status: "1",
    dispatchStatus: future ? "scheduled" : "pending_assignment",
    deliveryWindowStart: new Date(Date.now() + 86400000),
  };
  let assignments = 0;
  let companyQueries = 0;
  const models = {
    Order: {
      db: { transaction: (action) => action({}) },
      findById: () => query(order),
      find: () => query([]),
      countDocuments: () => query(full ? 3 : order.driver ? 1 : 0),
      findOne: () => query(null),
      findOneAndUpdate: (filter, update) => {
        assert.equal(filter.driver, null);
        assert.equal(filter.deliveryStatus, "Pending");
        assignments += 1;
        if (collision) return query(null);
        Object.assign(order, update);
        return query(order);
      },
      findByIdAndUpdate: async (id, update) => Object.assign(order, update),
    },
    Driver: {
      findOne: () => query(candidate),
      updateMany: async () => {},
      find: (filter) => {
        if (filter.isCompanyOwned === true) {
          companyQueries += 1;
          assert.equal(filter.location, undefined);
          return query(filter._id.$nin.some((id) => String(id) === String(candidate._id)) ? [] : [candidate]);
        }
        assert.equal(filter.isCompanyOwned.$ne, true);
        assert.equal(filter.location.$near.$maxDistance, 5000);
        return query(partner ? [candidate] : []);
      },
      findOneAndUpdate: async (filter, update, options) => {
        assert.equal(filter.activeRideTrip, null);
        assert.equal(filter.pendingRideOffer, null);
        assert.equal(filter["serviceModes.delivery"].$ne, false);
        assert.equal(update.$inc.dispatchVersion, 1, "Every assignment must write the driver, including non-vehicle-sized loads.");
        assert.ok(options.session, "Ride exclusion and order assignment must share a transaction.");
        return candidate;
      },
    },
    Store: { ...storeModel([order.store]), findById: () => query(order.store) },
    User: { findById: () => query(null) },
  };
  const io = {
    to: () => ({ emit: () => {} }),
    on: (event, listener) => queueMicrotask(() => listener({
      orderId: String(order._id), driverId: String(driverId), accepted: true,
    })),
    off: () => {},
  };
  return { order, candidate, models, io, counts: () => ({ assignments, companyQueries }) };
}

test("automatic dispatch offers out-of-radius delivery without assigning it before acceptance", async () => {
  const fixture = dispatchFixture();
  const result = await assignDriverToOrder(String(fixture.order._id), fixture.io, { models: fixture.models });
  assert.equal(result.success, true);
  assert.equal(result.offered, true);
  assert.equal(fixture.order.driver, null);
  assert.equal(String(fixture.order.companyOfferDriver), String(fixture.candidate._id));
  const assignments = fixture.counts().assignments;
  await assignDriverToOrder(String(fixture.order._id), fixture.io, { models: fixture.models });
  assert.equal(fixture.counts().assignments, assignments, "retry must not repeatedly notify an unchanged offer");
});

test("shared legacy delivery claims accept company and partner drivers without a designated offer or socket", async () => {
  for (const partner of [false, true]) {
    const f = dispatchFixture({ partner });
    f.candidate.location = { coordinates: [0, 0] };
    f.candidate.socketId = null;
    f.order.companyOfferDriver = new mongoose.Types.ObjectId();
    f.io.on = () => assert.fail("An explicit claim must not wait for a socket acceptance");
    const result = await assignDriverToOrder(String(f.order._id), f.io, {
      models: f.models, sharedDriverId: String(f.candidate._id),
    });
    assert.equal(result.success, true);
    assert.equal(String(f.order.driver), String(f.candidate._id));
    assert.equal(f.order.companyOfferDriver, null);
    const second = await assignDriverToOrder(String(f.order._id), f.io, {
      models: f.models, sharedDriverId: String(new mongoose.Types.ObjectId()),
    });
    assert.equal(second.success, false, "A claimed delivery cannot be claimed a second time");
  }
});

test("shared legacy claims enforce driver readiness and do not modify queued orders on failed eligibility", async () => {
  for (const change of [
    (f) => { f.candidate.isAvailable = false; },
    (f) => { f.candidate.approvalStatus = "pending"; },
    (f) => { f.candidate.isSuspended = true; },
    (f) => { f.candidate.serviceModes = { delivery: false }; },
    (f) => { f.candidate.activeRideTrip = "ride"; },
    (f) => { f.candidate.activeCartRoutes = ["cart"]; },
    (f) => { f.order.inventoryManaged = true; f.order.fulfillmentStatus = "pending"; },
    (f) => { f.order.adminReviewRequired = "driver"; },
    (f) => { f.order.fallbackStore = "store"; },
    (f) => { f.order.dispatchStatus = "scheduled"; },
    (f) => { f.order.companyDriverResponses = [{ driver: f.candidate._id, status: "rejected" }]; },
    (f) => { f.order.requiredVehicle = "van"; f.candidate.vehicleType = "car"; },
  ]) {
    const f = dispatchFixture();
    change(f);
    const result = await assignDriverToOrder(String(f.order._id), f.io, {
      models: f.models, sharedDriverId: String(f.candidate._id),
    });
    assert.equal(result.success, false);
    assert.equal(f.order.driver, null);
    assert.equal(f.counts().assignments, 0);
  }
  const full = dispatchFixture({ full: true });
  assert.equal((await assignDriverToOrder(String(full.order._id), full.io, {
    models: full.models, sharedDriverId: String(full.candidate._id),
  })).success, false);
  const distant = dispatchFixture({ partner: true });
  assert.equal((await assignDriverToOrder(String(distant.order._id), distant.io, {
    models: distant.models, sharedDriverId: String(distant.candidate._id),
  })).success, false);
});

test("a shared vehicle-sized legacy claim reserves the complete vehicle after eligibility is rechecked", async () => {
  const f = dispatchFixture({ partner: true });
  f.candidate.location = { coordinates: [0, 0] };
  f.candidate.vehicleType = "van";
  f.order.requiredVehicle = "van";
  f.models.Driver.updateOne = async (filter, update, options) => {
    assert.equal(String(filter._id), String(f.candidate._id));
    assert.ok(options.session);
    assert.equal(String(update.$set.exclusiveDelivery), String(f.order._id));
    Object.assign(f.candidate, update.$set);
  };
  const result = await assignDriverToOrder(String(f.order._id), f.io, {
    models: f.models, sharedDriverId: String(f.candidate._id),
  });

  assert.equal(result.success, true);
  assert.equal(String(f.candidate.exclusiveDelivery), String(f.order._id));
  assert.equal(f.candidate.isAvailable, false);
});

test("shared legacy claims recheck eligibility inside the driver transaction", async () => {
  const f = dispatchFixture();
  const lock = f.models.Driver.findOneAndUpdate;
  f.models.Driver.findOneAndUpdate = async (...args) => {
    await lock(...args);
    return { ...f.candidate, serviceModes: { delivery: false } };
  };
  await assert.rejects(assignDriverToOrder(String(f.order._id), f.io, {
    models: f.models, sharedDriverId: String(f.candidate._id),
  }), (error) => error.status === 409);
  assert.equal(f.counts().assignments, 0);
  assert.equal(f.order.driver, null);
});

test("shared assignment APIs authenticate drivers and claim using the profile linked to the session", async () => {
  const driverRouter = require("../routers/drivers");
  const handler = (path) => driverRouter.stack.find((entry) => entry.route?.path === path).route.stack[0].handle;
  const response = () => ({ code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; } });
  const list = handler("/me/available-deliveries");
  const claim = handler("/me/available-deliveries/:id/claim");
  for (const endpoint of [list, claim]) {
    const unauthenticated = response();
    await endpoint({ auth: null }, unauthenticated);
    assert.equal(unauthenticated.code, 401);
    const customer = response();
    await endpoint({ auth: { userId: "customer" }, params: { id: String(new mongoose.Types.ObjectId()) },
      dbModels: { Driver: { findOne: () => query(null) } } }, customer);
    assert.equal(customer.code, 403);
  }
  const f = dispatchFixture({ partner: true });
  f.candidate.location = { coordinates: [0, 0] };
  const result = response();
  await claim({ auth: { userId: f.candidate.user }, params: { id: String(f.order._id) },
    body: { driverId: "another-driver" }, dbModels: f.models, app: { get: () => f.io } }, result);
  assert.equal(result.code, 200);
  assert.equal(result.body.success, true);
  assert.equal(String(f.order.driver), String(f.candidate._id));
});

test("a mismatched company vehicle is not selected for a durable fallback offer", async () => {
  const fixture = dispatchFixture();
  fixture.order.requiredVehicle = "van";
  fixture.candidate.vehicleType = "car";
  const result = await assignDriverToOrder(String(fixture.order._id), fixture.io, { models: fixture.models });
  assert.equal(result.success, false);
  assert.equal(fixture.order.companyOfferDriver, null);
  assert.equal(fixture.order.driver, null);
  const claim = await assignDriverToOrder(String(fixture.order._id), fixture.io, {
    models: fixture.models, companyDriverId: String(fixture.candidate._id),
  });
  assert.equal(claim.reason, "company_offer_unavailable");
  assert.equal(fixture.order.driver, null);
});

test("a matching grouped delivery locks the whole vehicle and blocks another delivery until completion", async () => {
  const fixture = dispatchFixture();
  fixture.order.requiredVehicle = "van";
  fixture.order.companyOfferDriver = fixture.candidate._id;
  fixture.candidate.vehicleType = "van";
  fixture.models.Driver.findOneAndUpdate = async (filter, update) => {
    assert.equal(filter.exclusiveDelivery, null);
    assert.equal(filter.activeRideTrip, null);
    assert.equal(filter.pendingRideOffer, null);
    assert.equal(update.$inc.dispatchVersion, 1);
    Object.assign(fixture.candidate, update);
    return fixture.candidate;
  };
  const result = await assignDriverToOrder(String(fixture.order._id), fixture.io, {
    models: fixture.models, companyDriverId: String(fixture.candidate._id),
  });
  assert.equal(result.success, true);
  assert.equal(String(fixture.candidate.exclusiveDelivery), String(fixture.order._id));
  assert.equal(fixture.candidate.isAvailable, false);
  assert.equal(await findCompanyDriver(fixture.models.Driver, fixture.models.Order, [0, 0], { requiredVehicle: "van" }), null);
});

test("accepting a company offer assigns the driver without needing a live socket", async () => {
  const fixture = dispatchFixture();
  fixture.order.companyOfferDriver = fixture.candidate._id;
  const result = await assignDriverToOrder(String(fixture.order._id), fixture.io, {
    models: fixture.models, companyDriverId: String(fixture.candidate._id),
  });

  assert.equal(result.success, true);
  assert.equal(result.companyFallback, true);
  assert.equal(result.socketId, null);
  assert.equal(String(fixture.order.driver), String(fixture.candidate._id));
  assert.equal(fixture.order.dispatchStatus, "driver_assigned");
  assert.equal(fixture.order.deliveryStatus, "Driver Assigned");
  assert.equal(fixture.order.queueSequence, 1);
  assert.ok(fixture.order.queueBatchId);
  assert.equal(fixture.order.companyOfferDriver, null);
});

test("company claim completes after persistence even when user notification lookup stalls", async () => {
  const fixture = dispatchFixture();
  fixture.order.companyOfferDriver = fixture.candidate._id;
  fixture.models.User.findById = () => ({ select: () => new Promise(() => {}) });
  let timer;
  try {
    const result = await Promise.race([
      assignDriverToOrder(String(fixture.order._id), fixture.io, {
        models: fixture.models, companyDriverId: String(fixture.candidate._id),
      }),
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Claim blocked on notification")), 200);
      }),
    ]);
    assert.equal(result.success, true);
    assert.equal(fixture.order.deliveryStatus, "Driver Assigned");
    assert.equal(String(fixture.order.driver), String(fixture.candidate._id));
  } finally {
    clearTimeout(timer);
  }
});

test("company claim does not wait behind another order's partner response in the same database", async () => {
  const partner = dispatchFixture({ partner: true });
  const company = dispatchFixture();
  company.order.companyOfferDriver = company.candidate._id;
  let partnerListener;
  const waitingForPartner = new Promise((resolve) => {
    partner.io.on = (event, listener) => {
      partnerListener = listener;
      resolve();
    };
  });
  const partnerAssignment = assignDriverToOrder(String(partner.order._id), partner.io, {
    models: partner.models, dbName: "E_Shopping",
  });
  await waitingForPartner;
  let timer;
  try {
    const result = await Promise.race([
      assignDriverToOrder(String(company.order._id), company.io, {
        models: company.models, dbName: "E_Shopping",
        companyDriverId: String(company.candidate._id),
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Company claim queued behind partner response")), 200);
      }),
    ]);
    assert.equal(result.success, true);
    assert.equal(String(company.order.driver), String(company.candidate._id));
  } finally {
    clearTimeout(timer);
    partnerListener({
      orderId: String(partner.order._id),
      driverId: String(partner.candidate._id), accepted: true,
    });
    await partnerAssignment;
  }
});

test("company claim persists a missing pickup store without waiting on its notification", async () => {
  const f = dispatchFixture();
  const pickupStore = { ...f.order.store, owner: "store-owner" };
  f.order.store = null;
  f.order.customerLocation = { coordinates: [0, 0] };
  f.order.companyOfferDriver = f.candidate._id;
  f.models.Store = storeModel([pickupStore]);
  f.models.User.findById = () => ({ select: () => new Promise(() => {}) });
  const update = f.models.Order.findOneAndUpdate;
  f.models.Order.findOneAndUpdate = (filter, changes) => {
    if (changes.store) {
      assert.equal(filter.store, null);
      f.order.store = pickupStore;
      return query(f.order);
    }
    return update(filter, changes);
  };
  let timer;
  try {
    const result = await Promise.race([
      assignDriverToOrder(String(f.order._id), f.io, {
        models: f.models, dbName: "missing-store-test", companyDriverId: String(f.candidate._id),
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Claim blocked on store notification")), 200);
      }),
    ]);
    assert.equal(result.success, true);
    assert.equal(f.order.deliveryStatus, "Driver Assigned");
    assert.equal(f.order.store, pickupStore);
  } finally {
    clearTimeout(timer);
  }
});

test("concurrent company claims still serialize capacity checks and cannot exceed the driver limit", async () => {
  const first = dispatchFixture();
  const second = dispatchFixture();
  second.candidate._id = first.candidate._id;
  const fixtures = [first, second];
  for (const f of fixtures) {
    f.order.companyOfferDriver = f.candidate._id;
    f.models.Order.countDocuments = () => query((async () => {
      const activeCount = 2 + fixtures.filter((entry) => entry.order.driver).length;
      await new Promise(setImmediate);
      return activeCount;
    })());
    f.models.Driver.findByIdAndUpdate = async (id, update) => {
      Object.assign(f.candidate, update);
      return f.candidate;
    };
  }
  const results = await Promise.all(fixtures.map((f) =>
    assignDriverToOrder(String(f.order._id), f.io, {
      models: f.models, dbName: "capacity-test", companyDriverId: String(f.candidate._id),
    })));
  assert.equal(results.filter((result) => result.success).length, 1);
  assert.equal(fixtures.filter((f) => f.order.driver).length, 1);
  assert.equal(first.order.queueSequence, 3);
  assert.equal(first.candidate.isAvailable, false);
});

test("a rejected partner is retried through the serialized assignment path", async () => {
  const f = dispatchFixture({ partner: true });
  const company = dispatchFixture().candidate;
  f.models.Driver.find = (filter) => query(filter.isCompanyOwned === true
    ? [company]
    : filter._id?.$nin?.some((id) => String(id) === String(f.candidate._id)) ? [] : [f.candidate]);
  f.models.Driver.findById = async () => f.candidate;
  f.io.on = (event, listener) => queueMicrotask(() => listener({
    orderId: String(f.order._id), driverId: String(f.candidate._id), accepted: false,
  }));
  const result = await assignDriverToOrder(String(f.order._id), f.io, {
    models: f.models, dbName: "partner-retry-test",
  });
  assert.equal(result.success, true);
  assert.equal(result.offered, true);
  assert.equal(result.driverId, String(company._id));
  assert.equal(f.order.driver, null);
  assert.equal(f.order.deliveryStatus, "Pending");
  assert.equal(f.order.companyOfferDriver, company._id);
});

test("eligible nearby partners take priority over company drivers", async () => {
  const fixture = dispatchFixture({ partner: true });
  const result = await assignDriverToOrder(String(fixture.order._id), fixture.io, { models: fixture.models });
  assert.equal(result.success, true);
  assert.equal(fixture.counts().companyQueries, 0);
});

test("a rejected company driver does not receive the same offer on retry", async () => {
  const fixture = dispatchFixture();
  fixture.order.companyDriverResponses = [{ driver: fixture.candidate._id, status: "rejected" }];
  const result = await assignDriverToOrder(String(fixture.order._id), fixture.io, { models: fixture.models });
  assert.equal(result.success, false);
  assert.equal(fixture.order.driver, null);
  assert.equal(fixture.order.companyOfferDriver, null);
});

test("a company driver cannot accept an offer targeted at someone else", async () => {
  const fixture = dispatchFixture();
  fixture.order.companyOfferDriver = new mongoose.Types.ObjectId();
  const result = await assignDriverToOrder(String(fixture.order._id), fixture.io, {
    models: fixture.models, companyDriverId: String(fixture.candidate._id),
  });
  assert.equal(result.reason, "company_offer_unavailable");
  assert.equal(fixture.counts().assignments, 0);
});

test("the offered delivery is listed with claim/reject data and rejection passes it to the next driver", async () => {
  const fixture = dispatchFixture();
  fixture.order.companyDriverResponses = [];
  fixture.models.Driver.findOne = () => query(fixture.candidate);
  fixture.models.Order.find = (filter) => {
    if (filter.$or) {
      assert.equal(String(filter.$or[0].companyOfferDriver), String(fixture.candidate._id));
      return query([fixture.order]);
    }
    return query([]);
  };
  await assignDriverToOrder(String(fixture.order._id), fixture.io, { models: fixture.models });
  const response = () => ({
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  });
  const handler = (routePath, method) => orderRouter.stack
    .find((entry) => entry.route?.path === routePath && entry.route.methods[method]).route.stack.at(-1).handle;
  const req = { auth: { userId: fixture.candidate.user }, path: "/order/company-reroute", params: { id: String(fixture.order._id) }, dbModels: fixture.models };
  const listed = response();
  await handler("/company/my-deliveries", "get")(req, listed);
  assert.equal(listed.statusCode, 200);
  assert.equal(listed.body.orders.length, 1);
  assert.equal(String(listed.body.orders[0]._id), String(fixture.order._id));

  const update = fixture.models.Order.findOneAndUpdate;
  fixture.models.Order.findOneAndUpdate = (filter, changes) => {
    if (changes.$push) {
      assert.equal(filter.driver, null);
      assert.equal(filter.companyOfferDriver, undefined, "Shared backlog responses do not need a designated offer");
      Object.assign(fixture.order, changes.$set);
      fixture.order.companyDriverResponses.push(changes.$push.companyDriverResponses);
      return query(fixture.order);
    }
    return update(filter, changes);
  };
  const rejected = response();
  const nextDriver = { ...fixture.candidate, _id: new mongoose.Types.ObjectId() };
  const findDriver = fixture.models.Driver.find;
  fixture.models.Driver.find = (filter) => {
    if (filter.isCompanyOwned === true && filter._id.$nin.length) return query([nextDriver]);
    return findDriver(filter);
  };
  await handler("/:id/company-reroute", "put")(req, rejected);
  assert.equal(rejected.statusCode, 200);
  assert.equal(fixture.order.companyOfferDriver, null);
  assert.equal(fixture.order.companyDriverResponses[0].status, "rejected");
  fixture.models.Driver.find = (filter) => {
    if (filter.isCompanyOwned === true) {
      assert.ok(filter._id.$nin.some((id) => String(id) === String(fixture.candidate._id)));
      return query([nextDriver]);
    }
    return findDriver(filter);
  };
  const next = await assignDriverToOrder(String(fixture.order._id), fixture.io, { models: fixture.models });
  assert.equal(next.offered, true);
  assert.equal(String(fixture.order.companyOfferDriver), String(nextDriver._id));
  assert.equal(fixture.order.driver, null);
});

test("Ethio sole company driver dashboard recovers pending orders without an existing offer", async () => {
  const fixture = dispatchFixture();
  delete fixture.candidate.location;
  fixture.order.companyOfferDriver = null;
  fixture.order.companyDriverResponses = [];
  fixture.order.dispatchStatus = "assignment_failed";
  fixture.order.orderItems = [{ quantity: 2, product: { name: "Ordered product", image: "product.jpg" } }];
  fixture.models.Driver.findOne = () => query(fixture.candidate);
  fixture.models.Order.find = (filter) => {
    if (filter.$or) {
      assert.equal(filter.driver, null);
      assert.equal(filter.deliveryStatus, "Pending");
      assert.deepEqual(filter.$or, [
        { companyOfferDriver: fixture.candidate._id }, { companyOfferDriver: null },
      ]);
      return query([fixture.order]);
    }
    return query([]);
  };
  const handler = orderRouter.stack.find((entry) =>
    entry.route?.path === "/company/my-deliveries" && entry.route.methods.get).route.stack.at(-1).handle;
  const response = {
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  await handler({
    auth: { userId: fixture.candidate.user }, dbName: "E_Shopping",
    dbModels: fixture.models,
  }, response);
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.orders.length, 1);
  assert.equal(response.body.orders[0].itemCount, 2);
  assert.equal(response.body.orders[0].items[0].name, "Ordered product");
  assert.equal(String(fixture.order.companyOfferDriver), String(fixture.candidate._id));
  assert.equal(fixture.order.driver, null, "Dashboard recovery must offer, not auto-claim");
});

test("Ethio dashboard restores a sole AdminDriver auto-suspended for an empty wallet and offers pending products", async () => {
  const fixture = dispatchFixture();
  Object.assign(fixture.candidate, {
    isSuspended: true, autoSuspended: true, isAvailable: false, walletBalance: -20,
    suspensionReason: "Wallet balance too low to cover platform commission.",
  });
  fixture.order.companyOfferDriver = null;
  fixture.order.companyDriverResponses = [];
  fixture.order.customerLocation = { coordinates: [38.7906911, 8.993362] };
  fixture.order.orderItems = [{ quantity: 1, product: { name: "Pending Ethio product" } }];
  fixture.models.Driver.updateMany = async (filter, update) => {
    assert.equal(filter.autoSuspended, true);
    assert.equal(filter.isCompanyOwned, true);
    if (fixture.candidate.isSuspended && fixture.candidate.autoSuspended &&
      fixture.candidate.suspensionReason === filter.suspensionReason) {
      Object.assign(fixture.candidate, update.$set);
    }
  };
  const findDrivers = fixture.models.Driver.find;
  fixture.models.Driver.find = (filter) => {
    if (filter.isCompanyOwned === true) {
      assert.equal(fixture.candidate.isSuspended, false);
      assert.equal(fixture.candidate.isAvailable, true);
    }
    return findDrivers(filter);
  };
  fixture.models.Driver.findOne = () => query(fixture.candidate);
  fixture.models.Order.find = (filter) => query(filter.$or ? [fixture.order] : []);
  const handler = orderRouter.stack.find((entry) =>
    entry.route?.path === "/company/my-deliveries" && entry.route.methods.get).route.stack.at(-1).handle;
  const response = {
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  await handler({
    auth: { userId: fixture.candidate.user }, dbName: "E_Shopping",
    dbModels: fixture.models, app: { get: () => fixture.io },
  }, response);
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.orders.length, 1);
  assert.equal(response.body.orders[0].items[0].name, "Pending Ethio product");
  assert.equal(fixture.candidate.walletBalance, -20);
  assert.equal(fixture.candidate.isSuspended, false);
  assert.equal(String(fixture.order.companyOfferDriver), String(fixture.candidate._id));
});

test("dashboard recovery leaves unoffered deliveries for nearby partner drivers", async () => {
  const fixture = dispatchFixture({ partner: true });
  const companyDriver = { ...fixture.candidate, _id: new mongoose.Types.ObjectId(), isCompanyOwned: true };
  fixture.order.companyOfferDriver = null;
  fixture.order.companyDriverResponses = [];
  fixture.models.Driver.findOne = () => query(companyDriver);
  fixture.models.Order.find = (filter) => query(filter.$or ? [fixture.order] : []);
  const handler = orderRouter.stack.find((entry) =>
    entry.route?.path === "/company/my-deliveries" && entry.route.methods.get).route.stack.at(-1).handle;
  const response = {
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  await handler({
    auth: { userId: companyDriver.user }, dbName: "E_Shopping",
    dbModels: fixture.models, app: { get: () => fixture.io },
  }, response);
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.orders.length, 0);
  assert.equal(fixture.counts().assignments, 0);
  assert.equal(fixture.counts().companyQueries, 0);
});

test("dashboard recovery lists offers for a full default driver but excludes a rerouting driver", async () => {
  for (const rejected of [false, true]) {
    const fixture = dispatchFixture({ full: !rejected });
    fixture.order.companyOfferDriver = null;
    fixture.order.companyDriverResponses = rejected
      ? [{ driver: fixture.candidate._id, status: "rejected" }] : [];
    fixture.models.Driver.findOne = () => query(fixture.candidate);
    fixture.models.Order.find = (filter) => query(filter.$or ? [fixture.order] : []);
    const handler = orderRouter.stack.find((entry) =>
      entry.route?.path === "/company/my-deliveries" && entry.route.methods.get).route.stack.at(-1).handle;
    const response = {
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    };
    await handler({
      auth: { userId: fixture.candidate.user }, dbName: "E_Shopping",
      dbModels: fixture.models, app: { get: () => fixture.io },
    }, response);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.orders.length, rejected ? 0 : 1);
    assert.equal(fixture.counts().assignments, rejected ? 0 : 1);
    assert.equal(String(fixture.order.companyOfferDriver), rejected ? "null" : String(fixture.candidate._id));
  }
});

test("full default drivers receive a persistent offer without exceeding capacity", async () => {
  const fixture = dispatchFixture({ full: true });
  const result = await assignDriverToOrder(String(fixture.order._id), fixture.io, { models: fixture.models });
  assert.equal(result.offered, true);
  assert.equal(fixture.order.driver, null);
  const claim = await assignDriverToOrder(String(fixture.order._id), fixture.io, {
    models: fixture.models, companyDriverId: String(fixture.candidate._id),
  });
  assert.equal(claim.reason, "driver_unavailable");
  assert.equal(fixture.order.driver, null);
});

test("offline default driver offers stay listed and cannot claim until the driver is available", async () => {
  const f = dispatchFixture();
  f.candidate.isAvailable = false;
  f.order.companyDriverResponses = [];
  const offered = await assignDriverToOrder(String(f.order._id), f.io, { models: f.models });
  assert.equal(offered.offered, true);
  const handler = orderRouter.stack.find((entry) => entry.route?.path === "/company/my-deliveries").route.stack.at(-1).handle;
  f.models.Order.find = () => query([f.order]);
  const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
  await handler({ auth: { userId: f.candidate.user }, dbModels: f.models }, res);
  assert.equal(res.body.orders.length, 1);
  assert.equal(res.body.driverEligibility.eligible, false);
  assert.equal((await assignDriverToOrder(String(f.order._id), f.io, {
    models: f.models, companyDriverId: String(f.candidate._id),
  })).reason, "driver_unavailable");
  f.candidate.isAvailable = true;
  assert.equal((await assignDriverToOrder(String(f.order._id), f.io, {
    models: f.models, companyDriverId: String(f.candidate._id),
  })).success, true);
});

test("company rejection and reroute preserve payment and leave requests queued for other drivers even without an alternative", async () => {
  for (const action of ["reject", "reroute"]) {
    const f = dispatchFixture();
    f.candidate.isAvailable = false;
    f.order.companyOfferDriver = null;
    f.order.companyDriverResponses = [];
    f.order.paymentStatus = "completed";
    const update = f.models.Order.findOneAndUpdate;
    f.models.Order.findOneAndUpdate = (filter, changes) => {
      if (!changes.$push) return update(filter, changes);
      assert.equal(filter.adminReviewRequired.$exists, false);
      assert.equal(filter.companyOfferDriver, undefined);
      assert.equal(filter.fallbackStore, null);
      assert.equal(filter.$and.length, 2);
      assert.equal(String(filter.companyDriverResponses.$not.$elemMatch.driver), String(f.candidate._id));
      Object.assign(f.order, changes.$set);
      f.order.companyDriverResponses.push(changes.$push.companyDriverResponses);
      return query(f.order);
    };
    const handler = (path) => orderRouter.stack.find((entry) => entry.route?.path === path).route.stack.at(-1).handle;
    const req = { auth: { userId: f.candidate.user }, params: { id: String(f.order._id) }, dbModels: f.models, path: `/order/company-${action}` };
    const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
    await handler(`/:id/company-${action}`)(req, res);
    assert.equal(res.code, 200);
    assert.equal(f.order.adminReviewRequired, undefined);
    assert.equal(f.order.companyOfferDriver, null);
    assert.equal(f.order.dispatchStatus, "pending_assignment");
    assert.equal(f.order.paymentStatus, "completed");
    assert.equal(f.order.status, "1");
    await handler(`/:id/company-${action}`)(req, res);
    assert.equal(res.code, 409, "A second response must not be appended");
    assert.equal(f.order.companyDriverResponses.length, 1);
    assert.equal(f.order.companyDriverResponses[0].action, action);
    const retry = await assignDriverToOrder(String(f.order._id), f.io, { models: f.models });
    assert.equal(retry.reason, "no_available_partner_or_company_driver");
    assert.equal(f.order.driver, null);
    f.candidate._id = new mongoose.Types.ObjectId();
    f.candidate.isAvailable = true;
    f.candidate.isCompanyOwned = false;
    f.candidate.location = { coordinates: [0, 0] };
    const claimed = await assignDriverToOrder(String(f.order._id), f.io, {
      models: f.models, sharedDriverId: String(f.candidate._id),
    });
    assert.equal(claimed.success, true, "A later eligible partner can claim the released request");
    assert.equal(String(f.order.driver), String(f.candidate._id));
  }
});

test("Admin delivery review flags reject responses without blocking dispatch and excludes reroute-only responses", async () => {
  const handler = orderRouter.stack.find((entry) => entry.route?.path === "/admin/company-rejections").route.stack.at(-1).handle;
  const orders = [
    { _id: "reject", companyDriverResponses: [{ status: "rejected", action: "reject" }] },
    { _id: "reroute", companyDriverResponses: [{ status: "rejected", action: "reroute" }] },
    { _id: "historical", companyDriverResponses: [{ status: "rejected" }] },
    { _id: "accepted", companyDriverResponses: [{ status: "accepted", action: "reject" }] },
    { _id: "mixed", companyDriverResponses: [{ status: "accepted", action: "reject" }, { status: "rejected", action: "reroute" }] },
  ];
  const models = { Order: { find: (filter) => {
    assert.deepEqual(filter, {
      companyDriverResponses: { $elemMatch: { status: "rejected", action: { $ne: "reroute" } } },
    });
    const match = filter.companyDriverResponses.$elemMatch;
    return query(orders.filter((order) => order.companyDriverResponses.some((entry) =>
      entry.status === match.status && entry.action !== match.action.$ne)));
  } } };
  const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
  await handler({ dbModels: models }, res);
  assert.equal(res.code, 200);
  assert.deepEqual(res.body.orders.map((order) => order._id), ["reject", "historical"]);
  assert.ok(res.body.orders.every((order) => !order.adminReviewRequired));
  const { Order } = require("../models/order");
  const order = new Order({
    companyDriverResponses: [
      { driver: new mongoose.Types.ObjectId(), status: "rejected", action: "reject" },
      { driver: new mongoose.Types.ObjectId(), status: "rejected", action: "reroute" },
    ],
  });
  assert.deepEqual(order.toObject().companyDriverResponses.map((entry) => entry.action), ["reject", "reroute"]);
  assert.equal(order.adminReviewRequired, undefined);
});

test("company responses reject stale or ineligible legacy requests and cannot overwrite concurrent claims", async () => {
  const handler = orderRouter.stack.find((entry) => entry.route?.path === "/:id/company-reject").route.stack.at(-1).handle;
  const unauthorized = { status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
  await handler({ auth: null }, unauthorized);
  assert.equal(unauthorized.code, 401);
  for (const changes of [
    { driver: "claimed" }, { adminReviewRequired: "store" }, { fallbackStore: "store" },
    { status: "4" }, { deliveryStatus: "Delivered" },
    { dispatchStatus: "scheduled" }, { inventoryManaged: true, fulfillmentStatus: "pending" },
    {},
  ]) {
    const f = dispatchFixture();
    Object.assign(f.order, changes);
    let updates = 0;
    f.models.Order.findOneAndUpdate = (filter) => {
      updates += 1;
      assert.equal(filter.driver, null);
      assert.equal(filter.deliveryStatus, "Pending");
      return query(null);
    };
    const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
    await handler({ auth: { userId: f.candidate.user }, path: "/order/company-reject",
      params: { id: String(f.order._id) }, dbModels: f.models }, res);
    assert.equal(res.code, 409);
    assert.equal(updates, Object.keys(changes).length ? 0 : 1);
    assert.equal(f.order.companyDriverResponses, undefined);
  }
  const f = dispatchFixture({ partner: true });
  f.models.Driver.findOne = (filter) => {
    assert.equal(filter.user, f.candidate.user);
    return query(null);
  };
  const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
  await handler({ auth: { userId: f.candidate.user }, params: { id: String(f.order._id) }, dbModels: f.models }, res);
  assert.equal(res.code, 403);
});

test("independent drivers can reroute only their own assigned delivery through the response endpoint", async () => {
  const f = dispatchFixture({ partner: true, assigned: true });
  f.order.deliveryStatus = "Driver Assigned";
  f.order.status = "Driver Assigned";
  f.order.dispatchStatus = "driver_assigned";
  f.order.companyDriverResponses = [];
  f.order.save = async () => f.order;
  f.models.Driver.findOneAndUpdate = async () => f.candidate;
  const handler = orderRouter.stack.find((entry) => entry.route?.path === "/:id/company-reroute" &&
    entry.route.methods.put).route.stack.at(-1).handle;
  const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
  await handler({ auth: { userId: f.candidate.user }, path: "/order/company-reroute",
    params: { id: String(f.order._id) }, dbModels: f.models }, res);
  assert.equal(res.code, undefined);
  assert.equal(res.body.success, true);
  assert.equal(f.order.driver, null);
  assert.equal(f.order.companyDriverResponses[0].action, "reroute");
});

test("already assigned and future scheduled orders are not dispatched", async () => {
  for (const options of [{ assigned: true }, { future: true }]) {
    const fixture = dispatchFixture(options);
    const result = await assignDriverToOrder(String(fixture.order._id), fixture.io, { models: fixture.models });
    assert.equal(result.success, false);
    assert.equal(fixture.counts().assignments, 0);
    assert.equal(fixture.counts().companyQueries, 0);
  }
});

test("conditional assignment cannot overwrite an order claimed concurrently", async () => {
  const fixture = dispatchFixture({ collision: true });
  fixture.order.companyOfferDriver = fixture.candidate._id;
  const result = await assignDriverToOrder(String(fixture.order._id), fixture.io, {
    models: fixture.models, companyDriverId: String(fixture.candidate._id),
  });
  assert.equal(result.success, false);
  assert.equal(result.reason, "order_already_assigned");
});

test("orders with no pickup remain pending and are assigned after a company store becomes available", async () => {
  const fixture = dispatchFixture();
  fixture.order.store = null;
  fixture.models.Store = storeModel([]);
  const first = await assignDriverToOrder(String(fixture.order._id), fixture.io, { models: fixture.models });
  assert.equal(first.reason, "no_available_pickup_store");
  assert.equal(fixture.order.driver, null);
  const pickup = store("new-company", 1, true);
  fixture.models.Store = storeModel([pickup]);
  const updateOrder = fixture.models.Order.findOneAndUpdate;
  fixture.models.Order.findOneAndUpdate = (filter, update) => {
    if (update.store) {
      fixture.order.store = pickup;
      return query(fixture.order);
    }
    return updateOrder(filter, update);
  };
  const second = await assignDriverToOrder(String(fixture.order._id), fixture.io, { models: fixture.models });
  assert.equal(second.success, true);
  assert.equal(fixture.order.store._id, "new-company");
  assert.equal(fixture.order.driver, null);
  assert.equal(String(fixture.order.companyOfferDriver), String(fixture.candidate._id));
});

test("future scheduled orders can receive pickup stores without dispatching their drivers early", async () => {
  const fixture = dispatchFixture({ future: true });
  fixture.order.store = null;
  const pickup = store("company", 1, true);
  fixture.models.Store = storeModel([pickup]);
  fixture.models.Order.findOneAndUpdate = (filter, update) => {
    assert.equal(filter.store, null);
    assert.equal(update.store, pickup._id);
    fixture.order.store = pickup;
    return query(fixture.order);
  };
  const result = await assignDriverToOrder(String(fixture.order._id), fixture.io, { models: fixture.models });
  assert.equal(result.reason, "delivery_not_due");
  assert.equal(fixture.order.store._id, "company");
  assert.equal(fixture.order.driver, null);
  assert.equal(fixture.order.dispatchStatus, "scheduled");
});

test("manual company claims cannot bypass the nearest eligible fallback driver", async () => {
  const fixture = dispatchFixture();
  const requester = { ...fixture.candidate, _id: new mongoose.Types.ObjectId(), location: { coordinates: [2, 0] } };
  fixture.models.Driver.findOne = () => query(requester);
  const req = {
    auth: { userId: "requester" },
    params: { id: String(fixture.order._id) },
    dbModels: fixture.models,
  };
  const res = {
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  const route = orderRouter.stack.find((entry) => entry.route?.path === "/:id/company-claim").route;
  await route.stack.at(-1).handle(req, res);
  assert.equal(res.statusCode, 409);
  assert.match(res.body.message, /another eligible driver/);
  assert.equal(fixture.order.driver, null);
});

test("retry scan respects databases and includes released scheduled batches before their windows", async () => {
  const calls = [];
  const now = new Date();
  await dispatchPendingOrders({}, {
    now, databaseNames: ["E_Shopping", "E_ShopUSA"],
    modelsForDb: (dbName) => ({ Store: storeModel([]), Order: { find: (filter) => {
      if (filter.fallbackStore === null && filter.store === null) {
        assert.equal(filter.adminReviewRequired.$exists, false);
        return query([]);
      }
      assert.equal(filter.driver, null);
      assert.equal(filter.deliveryStatus, "Pending");
      assert.deepEqual(filter.$or[1], { dispatchStatus: "scheduled", deliveryWindowStart: { $lte: now } });
      assert.deepEqual(filter.$or[2], { dispatchStatus: "scheduled", storeDispatchBatch: { $ne: null } });
      assert.ok(filter.status.$nin.includes("Cancelled"));
      return query([{ _id: `${dbName}-order` }]);
    } } }),
    assign: async (orderId, io, options) => calls.push({ orderId, dbName: options.dbName }),
  });
  assert.deepEqual(calls, [
    { orderId: "E_Shopping-order", dbName: "E_Shopping" },
    { orderId: "E_ShopUSA-order", dbName: "E_ShopUSA" },
  ]);
});

test("checkout persists the company pickup and GeoJSON coordinates instead of an out-of-radius client store", async () => {
  const partnerId = new mongoose.Types.ObjectId();
  const companyId = new mongoose.Types.ObjectId();
  const stores = [store(partnerId, 0.2), store(companyId, 1, true)];
  let savedOrder;
  let savedItemCount = 0;
  class OrderItem {
    constructor(fields) { Object.assign(this, fields); this._id = new mongoose.Types.ObjectId(); }
    async save() { savedItemCount += 1; return this; }
  }
  class Order {
    constructor(fields) { Object.assign(this, fields); this._id = new mongoose.Types.ObjectId(); }
    async save() { savedOrder = this; return this; }
    async populate() { return this; }
  }
  Order.db = { transaction: (action) => action({}) };
  const Store = { ...storeModel(stores), findById: (id) => query(stores.find((entry) => String(entry._id) === String(id))),
    updateOne: async (filter) => ({ modifiedCount: stores.some((entry) => String(entry._id) === String(filter._id) && !entry.isSuspended) ? 1 : 0 }) };
  const req = {
    auth: { userId: "customer" }, app: { get: () => null },
    body: {
      storeId: String(partnerId),
      customerLocation: { latitude: 0, longitude: 0 },
      orderItems: [{ product: "product", quantity: 2 }],
      status: "1", deliveryMode: "EXPRESS",
    },
    dbModels: {
      Order, OrderItem, Store,
      Product: { findById: () => query({ store: partnerId, approvalStatus: "approved", countInStock: 10, price: 20 }) },
      User: { findById: () => query(null) },
      SiteSetting: { findOne: () => query(null) },
    },
  };
  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    send(body) { this.body = body; return this; },
  };
  const route = orderRouter.stack.find((entry) => entry.route?.path === "/" && entry.route.methods.post).route;
  await route.stack.at(-1).handle(req, res);
  assert.equal(res.statusCode, 201);
  assert.equal(String(savedOrder.store), String(companyId));
  assert.deepEqual(savedOrder.customerLocation, { type: "Point", coordinates: [0, 0] });
  assert.equal(savedOrder.itemsSubtotal, 40);
  assert.equal(savedOrder.totalPrice, 53);
  assert.equal(savedItemCount, 1);
  assert.equal(savedOrder.driver, null);
  assert.equal(res.body.order, savedOrder);

  req.dbModels.Store = { findById: Store.findById, ...storeModel([]) };
  await route.stack.at(-1).handle(req, res);
  assert.equal(res.statusCode, 201);
  assert.match(res.body.message, /waiting for an eligible pickup store/);
  assert.equal(res.body.assignmentPending, true);
  assert.equal(savedOrder.store, null);
  // EXPRESS is a future business-day window, so it waits as scheduled instead of routing immediately.
  assert.equal(savedOrder.dispatchStatus, "scheduled");
  assert.equal(savedItemCount, 2);

  req.dbModels.Store = { ...Store, updateOne: async () => ({ modifiedCount: 0 }) };
  savedOrder = null;
  savedItemCount = 0;
  await route.stack.at(-1).handle(req, res);
  assert.equal(res.statusCode, 409);
  assert.equal(savedOrder, null);
  assert.equal(savedItemCount, 0);
});
