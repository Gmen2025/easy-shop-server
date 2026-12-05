const STORE_RADIUS_METERS = 10000;
const DRIVER_RADIUS_METERS = 5000;
const { restoreCompanyDriversSuspendedForBalance } = require("./driver-wallet");
const { vehicleMatches } = require("./vehicle-delivery");

function getCompanyDriverEligibility(driver, activeOrders, maxActiveOrders = 3) {
  const available = driver.isAvailable === true || driver.availabilityStatus === true;
  let message = "Eligible for delivery offers. Orders must be pending, ready for dispatch and selected for you.";
  if (driver.approvalStatus !== "approved") {
    message = "Your driver profile is not approved for dispatch. Contact the administrator.";
  } else if (driver.isSuspended) {
    message = "Your driver profile is suspended. Contact the administrator to check the suspension.";
    if (driver.suspensionReason?.trim()) {
      message += ` Reason: ${driver.suspensionReason.trim()}`;
    }
  } else if (driver.depositBlocked) {
    message = "Your deposit balance is too low. Top up and verify the deposit before accepting new work.";
  } else if (driver.exclusiveDelivery) {
    message = "Complete your vehicle-sized delivery before accepting another load.";
  } else if (driver.activeRideTrip || driver.pendingRideOffer || driver.serviceModes?.delivery === false) {
    message = "Product delivery is unavailable while a ride is active/offered or delivery service is disabled.";
  } else if (activeOrders >= maxActiveOrders) {
    message = `Your delivery capacity is full (${activeOrders}/${maxActiveOrders}). Complete an active delivery before claiming another.`;
  } else if (!available) {
    message = "Your driver profile is offline/unavailable. Ask the administrator to enable availability; approval alone does not enable dispatch.";
  }
  return {
    approvalStatus: driver.approvalStatus || "unknown",
    isAvailable: available,
    isSuspended: Boolean(driver.isSuspended),
    activeOrders,
    maxActiveOrders,
    eligible: driver.approvalStatus === "approved" && !driver.isSuspended && !driver.depositBlocked && !driver.exclusiveDelivery &&
      !driver.activeRideTrip && !driver.pendingRideOffer && driver.serviceModes?.delivery !== false &&
      available && activeOrders < maxActiveOrders,
    message,
  };
}

function getCoordinates(location) {
  const coordinates = Array.isArray(location?.coordinates)
    ? location.coordinates
    : [location?.longitude, location?.latitude];
  if (coordinates.length !== 2 || !coordinates.every(Number.isFinite)) return null;
  const [longitude, latitude] = coordinates;
  return Math.abs(longitude) <= 180 && Math.abs(latitude) <= 90 ? coordinates : null;
}

function distanceMeters(start, end) {
  if (!start || !end) return Infinity;
  const toRad = (degrees) => degrees * Math.PI / 180;
  const latitudeDelta = toRad(end[1] - start[1]);
  const longitudeDelta = toRad(end[0] - start[0]);
  const a = Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(toRad(start[1])) * Math.cos(toRad(end[1])) * Math.sin(longitudeDelta / 2) ** 2;
  return 6371000 * 2 * Math.asin(Math.sqrt(Math.min(1, a)));
}

function rankByDistance(candidates, coordinates) {
  return [...candidates].sort((left, right) =>
    distanceMeters(coordinates, getCoordinates(left.location)) -
      distanceMeters(coordinates, getCoordinates(right.location)) ||
    String(left._id).localeCompare(String(right._id)));
}

async function resolvePickupStore(Store, { customerLocation, preferredStoreId, excludedStoreIds = [] } = {}) {
  const stores = await Store.find({ approvalStatus: "approved", isOpen: { $ne: false }, isSuspended: { $ne: true }, depositBlocked: { $ne: true } }).lean();
  return selectPickupStore(stores.filter((store) => !excludedStoreIds.some((id) => String(id) === String(store._id))), { customerLocation, preferredStoreId });
}

function selectPickupStore(stores, { customerLocation, preferredStoreId } = {}) {
  stores = stores.filter((store) => !store.depositBlocked && !store.isSuspended);
  const preferred = stores.find((store) => String(store._id) === String(preferredStoreId));
  const coordinates = getCoordinates(customerLocation) || getCoordinates(preferred?.location);
  const partners = rankByDistance(stores.filter((store) => !store.isCompanyOwned), coordinates)
    .filter((store) => distanceMeters(coordinates, getCoordinates(store.location)) <= STORE_RADIUS_METERS);
  if (partners.length) {
    return partners.find((store) => String(store._id) === String(preferredStoreId)) || partners[0];
  }
  const companies = rankByDistance(stores.filter((store) => store.isCompanyOwned), coordinates);
  return companies.find((store) => coordinates && getCoordinates(store.location)) ||
    companies.find((store) => String(store._id) === String(preferredStoreId)) ||
    companies[0] || null;
}

async function reconcileUnassignedPickupStores({ Store, Order }) {
  const stores = await Store.find({ approvalStatus: "approved", isOpen: { $ne: false }, isSuspended: { $ne: true }, depositBlocked: { $ne: true } }).lean();
  if (!stores.length) return 0;
  const scope = {
    inventoryManaged: { $ne: true },
    store: null,
    fallbackStore: null,
    adminReviewRequired: { $exists: false },
    status: { $nin: ["3", "4", "Delivered", "Cancelled"] },
    deliveryStatus: { $ne: "Delivered" },
  };
  const orders = await Order.find(scope)
    .select("_id customerLocation orderItems fallbackStoreAttempts")
    .populate({ path: "orderItems", populate: { path: "product", select: "store" } })
    .lean();
  let assigned = 0;
  for (const order of orders) {
    const preferredStoreId = (order.orderItems || []).find((item) => item?.product?.store)?.product.store;
    const pickup = selectPickupStore(stores.filter((store) =>
      !(order.fallbackStoreAttempts || []).some((id) => String(id) === String(store._id))), { customerLocation: order.customerLocation, preferredStoreId });
    if (!pickup) continue;
    const updated = await Order.findOneAndUpdate(
      { ...scope, _id: order._id },
      { $set: { store: pickup._id } }
    );
    if (updated) assigned += 1;
  }
  return assigned;
}

function isCompanyFulfillableProduct(product, companyLocation, radiusMeters = STORE_RADIUS_METERS) {
  const store = product.store;
  if (!store || store.isCompanyOwned || store.isOpen === false || store.isSuspended || store.depositBlocked ||
    (store.approvalStatus && store.approvalStatus !== "approved")) return true;
  return distanceMeters(getCoordinates(companyLocation), getCoordinates(store.location)) > radiusMeters;
}

async function findCompanyDriver(Driver, Order, coordinates, { excludedDriverIds = [], maxActiveOrders = 3, requiredVehicle, allowUnavailable = false } = {}) {
  await restoreCompanyDriversSuspendedForBalance(Driver);
  const drivers = await Driver.find({
    isCompanyOwned: true,
    approvalStatus: "approved",
    isSuspended: { $ne: true },
    depositBlocked: { $ne: true },
    ...(!allowUnavailable ? {
      $or: [{ isAvailable: true }, { availabilityStatus: true }],
    } : {}),
    _id: { $nin: excludedDriverIds },
  }).lean();
  const eligible = [];
  const waiting = [];
  for (const driver of drivers) {
    if (driver.isSuspended || driver.depositBlocked || driver.exclusiveDelivery || driver.activeRideTrip || driver.pendingRideOffer ||
        driver.serviceModes?.delivery === false) continue;
    if (!vehicleMatches(driver, requiredVehicle)) continue;
    waiting.push(driver);
    const activeCount = await Order.countDocuments({
      driver: driver._id, deliveryStatus: { $in: ["Driver Assigned", "Picked Up"] },
    });
    if (activeCount < (requiredVehicle ? 1 : maxActiveOrders)) eligible.push(driver);
  }
  const available = eligible.filter((driver) => !allowUnavailable || driver.isAvailable === true || driver.availabilityStatus === true);
  return rankByDistance(available.length ? available : allowUnavailable ? eligible.length ? eligible : waiting : [], coordinates)[0] || null;
}

module.exports = {
  getCompanyDriverEligibility,
  STORE_RADIUS_METERS, DRIVER_RADIUS_METERS, getCoordinates, distanceMeters,
  resolvePickupStore, findCompanyDriver,
  isCompanyFulfillableProduct,
  reconcileUnassignedPickupStores,
  rankByDistance,
};
