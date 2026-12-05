const express = require("express");
const router = require("express").Router();
const mongoose = require("mongoose");

// For sending emails and SMS
//const Preview = require('twilio/lib/rest/Preview');
//const twilio = require("twilio");
const { sendMailSafe } = require("../helpers/mailer");
const { getDeliverySchedule, hasDeliveryPlanChange, resolveDeliveryPlan } = require("../helpers/delivery");
const { isGoogleDistanceApiConfigured, getDrivingDistanceKm } = require("../helpers/google-distance");
const { sendPushToUser } = require("../helpers/push-notify");
const { assignDriverToOrder, offerCompanyDelivery, syncDriverAvailability, MAX_ACTIVE_ORDERS_PER_DRIVER } = require("../service/dispatchService");
const { resolvePickupStore, getCoordinates, DRIVER_RADIUS_METERS, findCompanyDriver, getCompanyDriverEligibility } = require("../helpers/fulfillment-routing");
const { restoreCompanyDriversSuspendedForBalance } = require("../helpers/driver-wallet");
const { getDriverLocation } = require("../helpers/driver-location");
const { buildDriverOrderSummary, isDropoffRevealed } = require("../helpers/driver-view");
const {
  inventoryEnabled, nearestStorePricingEnabled, normalizeLines, eligibleStores,
  reserve, assignStore, updateManagedOrder,
} = require("../helpers/store-inventory");
const { vehicleMatches } = require("../helpers/vehicle-delivery");
const { orderReady, driverRejected } = require("../helpers/delivery-availability");

const ALLOWED_DELIVERY_STATUSES = ["Pending", "Driver Assigned", "Picked Up", "Delivered"];

const requireAdmin = (req, res, next) => {
  if (!req.auth?.isAdmin) {
    return res.status(403).json({ success: false, message: "Admin access required" });
  }
  next();
};

const STATUS_LABELS = {
  0: 'Pending',
  1: 'Processing',
  2: 'Shipped',
  3: 'Delivered',
  4: 'Cancelled',
  pending: 'Pending',
  processing: 'Processing',
  shipped: 'Shipped',
  delivered: 'Delivered',
  cancelled: 'Cancelled',
};

const resolveStatusLabel = (status) => {
  if (status === undefined || status === null) return 'Updated';
  const key = String(status).toLowerCase();
  return STATUS_LABELS[key] || STATUS_LABELS[status] || String(status);
};

const isTruthy = (value) => {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value === 1;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    return normalized === "true" || normalized === "1" || normalized === "yes";
  }
  return false;
};

const isValidEmail = (value) => {
  if (!value) return false;
  const email = String(value).trim();
  return email.includes("@") && !email.includes(" ");
};

const buildPaymentDetailsEmailLines = (order) => {
  const lines = [];
  const paymentMethod = String(order?.paymentMethod || "").trim();

  if (paymentMethod) {
    lines.push(`Payment Method: ${paymentMethod}`);
  }

  if (String(paymentMethod).toLowerCase() === "bank transfer") {
    if (order?.bankName) {
      lines.push(`Bank Name: ${order.bankName}`);
    }
    if (order?.senderName) {
      lines.push(`Sender Name: ${order.senderName}`);
    }
    if (order?.transferReference) {
      lines.push(`Transfer Reference: ${order.transferReference}`);
    }
    if (order?.paymentNote) {
      lines.push(`Payment Note: ${order.paymentNote}`);
    }
  }

  return lines.length > 0 ? lines.join("\n") : "Payment details unavailable.";
};

const buildOrderItemsEmailLines = (orderItems = []) => {
  if (!Array.isArray(orderItems) || orderItems.length === 0) {
    return "No item details available.";
  }

  return orderItems
    .map((item, index) => {
      const product = item?.product || {};
      const quantity = Number(item?.quantity || 0);
      const price = Number(product?.price || 0);
      const subtotal = quantity * price;
      return `${index + 1}. ${product?.name || "Unnamed item"}\n   Qty: ${quantity}\n   Price: ${price}\n   Subtotal: ${subtotal}`;
    })
    .join("\n\n");
};

const buildDeliveryDetailsEmailLines = (order) => {
  const modeLabel = String(order?.deliveryMode || "SAME_DAY").replace(/_/g, " ");
  const lines = [
    `Delivery Mode: ${modeLabel}`,
    `Delivery Fee: ${Number(order?.deliveryFee || 0)}`,
  ];

  if (order?.scheduledFor) {
    lines.push(`Scheduled For: ${new Date(order.scheduledFor).toLocaleString()}`);
  }
  if (order?.deliveryWindowStart && order?.deliveryWindowEnd) {
    lines.push(
      `Delivery Window: ${new Date(order.deliveryWindowStart).toLocaleString()} - ${new Date(
        order.deliveryWindowEnd
      ).toLocaleString()}`
    );
  }

  return lines.join("\n");
};

const shouldAutoDispatchOrder = (order) => {
  if (!order) return false;
  if (require("../helpers/customer-pickup").isStorePickup(order)) return false;
  if (order.inventoryManaged && order.fulfillmentStatus !== "accepted") return false;

  const hasDriver = Boolean(order.driver);
  if (hasDriver) return false;

  const mode = String(order.deliveryMode || "");
  const dispatchStatus = String(order.dispatchStatus || "");
  return mode === "SAME_DAY" || dispatchStatus === "pending_assignment";
};

/**
 * @swagger
 * /api/v1/orders:
 *   get:
 *     summary: Get all orders
 *     tags: [Orders]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: List of all orders
 *       500:
 *         description: Server error
 */
router.get(`/`, async (req, res) => {
  const { Order } = req.dbModels;
  const orderList = await Order.find()
    .populate("user", "name email phone")
    .populate("customer", "name email phone")
    .populate("store", "name address location")
    .populate("driver", "name isAvailable vehicleType location")
    .populate({
      path: "orderItems",
      populate: {
        path: "product",
        select: "name image price",
      },
    })
    .sort({ dateOrdered: -1 }); // sort in descending order

  if (!orderList) {
    return res.status(500).json({ success: false });
  }

  res.send(orderList);
});

router.get("/admin/dashboard", requireAdmin, async (req, res) => {
  try {
    const { Order, Product, Payout } = req.dbModels;
    const now = new Date();
    const startForDays = (days) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
    const periodStarts = {
      daily: startForDays(1),
      weekly: startForDays(7),
      monthly: startForDays(30),
      quarterly: startForDays(90),
      yearly: startForDays(365),
    };
    const oldestPeriodStart = periodStarts.yearly;

    const [deliveredOrders, currentYearOrders, products, payouts, outstandingOrders, activeDeliveries] = await Promise.all([
      Order.find({
        $or: [{ status: { $in: ["3", "Delivered"] } }, { deliveryStatus: "Delivered" }],
      })
        .select(
          "_id orderItems itemsSubtotal totalPrice deliveryFee deliveryDistanceKm dateOrdered deliveredAt paymentStatus paymentMethod methodName paymentProvider deliveryMode scheduledFor deliveryWindowStart deliveryWindowEnd"
        )
        .populate("orderItems", "quantity")
        .sort({ deliveredAt: -1, dateOrdered: -1 })
        .lean(),
      Order.find({ dateOrdered: { $gte: oldestPeriodStart, $lte: now } })
        .select("_id status deliveryStatus dateOrdered paymentStatus")
        .lean(),
      Product.find({})
        .select("price countInStock minStock approvalStatus")
        .lean(),
      Payout.find({}).select("amount status").lean(),
      Order.countDocuments({
        status: { $nin: ["3", "4", "Delivered", "Cancelled"] },
        deliveryStatus: { $ne: "Delivered" },
      }),
      Order.countDocuments({ deliveryStatus: { $in: ["Driver Assigned", "Picked Up"] } }),
    ]);

    const completed = deliveredOrders.map((order) => {
      const deliveryIncome = Number(order.deliveryFee || 0);
      const productSales = Number(order.itemsSubtotal || 0) || Math.max(
        0,
        Number(order.totalPrice || 0) - deliveryIncome
      );
      const unitsSold = (order.orderItems || []).reduce(
        (sum, item) => sum + Number(item.quantity || 0),
        0
      );

      return {
        ...order,
        productSales,
        deliveryIncome,
        totalSales: productSales + deliveryIncome,
        unitsSold,
        completedAt: order.deliveredAt || order.dateOrdered,
        paymentMethodLabel: order.paymentMethod || order.methodName || order.paymentProvider || "Other",
      };
    });

    const periods = Object.fromEntries(
      Object.entries(periodStarts).map(([key, start]) => {
        const periodCompleted = completed.filter((order) => new Date(order.completedAt) >= start);
        const periodOrders = currentYearOrders.filter((order) => new Date(order.dateOrdered) >= start);
        const productSales = periodCompleted.reduce((sum, order) => sum + order.productSales, 0);
        const deliveryIncome = periodCompleted.reduce((sum, order) => sum + order.deliveryIncome, 0);
        const totalSales = productSales + deliveryIncome;
        const completedOrderCount = periodCompleted.length;
        const paymentMethods = periodCompleted.reduce((totals, order) => {
          const label = order.paymentMethodLabel;
          totals[label] = (totals[label] || 0) + order.totalSales;
          return totals;
        }, {});

        return [key, {
          totalSales,
          productSales,
          deliveryIncome,
          orders: periodOrders.length,
          completedOrders: completedOrderCount,
          cancelledOrders: periodOrders.filter(
            (order) => ["4", "Cancelled"].includes(order.status)
          ).length,
          paidOrders: periodCompleted.filter((order) => order.paymentStatus === "completed").length,
          pendingPaymentOrders: periodCompleted.filter((order) => order.paymentStatus === "pending").length,
          unitsSold: periodCompleted.reduce((sum, order) => sum + order.unitsSold, 0),
          deliveryDistanceKm: periodCompleted.reduce(
            (sum, order) => sum + Number(order.deliveryDistanceKm || 0),
            0
          ),
          averageOrder: completedOrderCount ? totalSales / completedOrderCount : 0,
          averageDeliveryFee: completedOrderCount ? deliveryIncome / completedOrderCount : 0,
          paymentMethods,
          start,
          end: now,
        }];
      })
    );

    const paidPayouts = payouts
      .filter((payout) => payout.status === "paid")
      .reduce((sum, payout) => sum + Number(payout.amount || 0), 0);
    const pendingPayouts = payouts
      .filter((payout) => ["pending", "processing"].includes(payout.status))
      .reduce((sum, payout) => sum + Number(payout.amount || 0), 0);

    return res.status(200).json({
      success: true,
      periods,
      operations: { outstandingOrders, activeDeliveries },
      inventory: {
        products: products.length,
        approvedProducts: products.filter((product) => product.approvalStatus === "approved").length,
        unitsInStock: products.reduce((sum, product) => sum + Number(product.countInStock || 0), 0),
        value: products.reduce(
          (sum, product) => sum + Number(product.price || 0) * Number(product.countInStock || 0),
          0
        ),
        lowStock: products.filter(
          (product) => product.countInStock > 0 && product.countInStock <= Number(product.minStock || 0)
        ).length,
        outOfStock: products.filter((product) => product.countInStock <= 0).length,
      },
      payouts: { paid: paidPayouts, pending: pendingPayouts },
      lifetime: completed.reduce(
        (totals, order) => ({
          totalSales: totals.totalSales + order.totalSales,
          productSales: totals.productSales + order.productSales,
          deliveryIncome: totals.deliveryIncome + order.deliveryIncome,
          completedOrders: totals.completedOrders + 1,
        }),
        { totalSales: 0, productSales: 0, deliveryIncome: 0, completedOrders: 0 }
      ),
      recentSales: completed.slice(0, 5).map((order) => ({
        _id: order._id,
        ...getDeliverySchedule(order),
        totalSales: order.totalSales,
        productSales: order.productSales,
        deliveryIncome: order.deliveryIncome,
        completedAt: order.completedAt,
      })),
    });
  } catch (error) {
    console.error("Admin dashboard fetch error:", error);
    return res.status(500).json({ success: false, message: "Unable to load admin dashboard." });
  }
});

/**
 * @swagger
 * /api/v1/orders/{id}:
 *   get:
 *     summary: Get order by ID
 *     tags: [Orders]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Order ID
 *     responses:
 *       200:
 *         description: Order details with populated user and products
 *       500:
 *         description: Order not found
 */
// Get a specific order by ID
router.get(`/:id`, async (req, res) => {
  const { Order, Driver } = req.dbModels;
  const order = await Order.findById(req.params.id)
    .populate("user", "name")
    .populate("customer", "name email phone")
    .populate("store", "name address location")
    .populate("driver", "name isAvailable vehicleType location")
    .populate({
      path: "orderItems",
      populate: {
        path: "product",
        populate: "category",
      },
    });

  if (!order) {
    return res.status(500).json({ success: false });
  }

  // Drivers only see the exact drop-off address/phone once they've marked pickup.
  if (req.auth?.isDriver && !req.auth?.isAdmin) {
    const driverProfile = await Driver.findOne({ user: req.auth.userId }).select("_id");
    const isAssignedDriver = driverProfile && String(order.driver?._id || order.driver) === String(driverProfile._id);
    if (isAssignedDriver && !isDropoffRevealed(order)) {
      return res.send(buildDriverOrderSummary(order));
    }
  }

  res.send(order);
});

/**
 * @swagger
 * /api/v1/orders/{id}/tracking:
 *   get:
 *     summary: Get live delivery tracking info for an order (driver location, pickup, dropoff)
 *     tags: [Orders]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Order ID
 *     responses:
 *       200:
 *         description: Tracking payload with driver location, pickup and dropoff
 *       403:
 *         description: Not allowed to track this order
 *       404:
 *         description: Order not found
 */
// Live delivery tracking for the customer (order owner or admin only)
router.get(`/:id/tracking`, async (req, res) => {
  const { Order } = req.dbModels;

  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({ success: false, message: "Invalid order id." });
  }

  const order = await Order.findById(req.params.id)
    .populate("store", "name address location")
    .populate("driver", "name isAvailable vehicleType location")
    .populate("user", "_id")
    .populate("customer", "_id");

  if (!order) {
    return res.status(404).json({ success: false, message: "Order not found." });
  }

  const authUserId = String(req.auth?.userId || "");
  const isAdmin = Boolean(req.auth?.isAdmin);
  const ownerIds = [order.user?._id, order.customer?._id].map((id) => String(id || ""));
  if (!isAdmin && !ownerIds.includes(authUserId)) {
    return res
      .status(403)
      .json({ success: false, message: "You are not allowed to track this order." });
  }

  const driver = order.driver || null;
  const driverId = driver?._id ? String(driver._id) : null;

  // Live location from the Redis geo index; fall back to the last persisted Mongo location.
  let driverLocation = null;
  if (driverId) {
    driverLocation = await getDriverLocation(driverId);
    if (
      !driverLocation &&
      Array.isArray(driver?.location?.coordinates) &&
      driver.location.coordinates.length === 2
    ) {
      const [lng, lat] = driver.location.coordinates;
      if (Number.isFinite(lat) && Number.isFinite(lng) && (lat !== 0 || lng !== 0)) {
        driverLocation = { driverId, latitude: lat, longitude: lng, recordedAt: null };
      }
    }
  }

  const storeCoords = order.store?.location?.coordinates;
  const pickup =
    order.store && Array.isArray(storeCoords) && storeCoords.length === 2
      ? {
          storeId: String(order.store._id),
          name: order.store.name || "",
          address: order.store.address || "",
          latitude: Number(storeCoords[1]),
          longitude: Number(storeCoords[0]),
        }
      : null;

  res.send({
    success: true,
    orderId: String(order._id),
    checkoutGroup: order.checkoutGroup ? String(order.checkoutGroup) : null,
    status: order.status,
    deliveryStatus: order.deliveryStatus,
    internationalShipping: order.internationalShipping,
    dispatchStatus: order.dispatchStatus,
    ...getDeliverySchedule(order),
    driver: driver
      ? {
          driverId,
          name: driver.name || "",
          vehicleType: driver.vehicleType || "",
          isAvailable: Boolean(driver.isAvailable),
        }
      : null,
    driverLocation,
    pickup,
    dropoff: {
      address1: order.shippingAddress1 || "",
      address2: order.shippingAddress2 || "",
      city: order.city || "",
      zip: order.zip || "",
      country: order.country || "",
      latitude: null,
      longitude: null,
    },
  });
});

/**
 * @swagger
 * /api/v1/orders/admin/company-fulfillable:
 *   get:
 *     summary: List deliveries not claimable by any nearby partner driver, for company-driver fulfillment
 *     tags: [Orders]
 *     security:
 *       - bearerAuth: []
 */
router.get("/admin/company-fulfillable", requireAdmin, async (req, res) => {
  try {
    const latitude = Number(req.query.latitude);
    const longitude = Number(req.query.longitude);
    const radiusKm = Number(req.query.radiusKm) > 0 ? Number(req.query.radiusKm) : 10;

    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      return res.status(400).json({ success: false, message: "latitude and longitude are required." });
    }

    const { Order, Driver, Store } = req.dbModels;
    const orders = await Order.find({
      driver: null,
      $nor: [{ fulfillmentMethod: "pickup", internationalShipping: null }],
      adminReviewRequired: { $exists: false },
      fallbackStore: null,
      deliveryStatus: "Pending",
      status: { $nin: ["3", "4", "Delivered", "Cancelled"] },
      dispatchStatus: { $in: ["pending_assignment", "assignment_failed"] },
    })
      .populate("store", "name address location")
      .populate({
        path: "orderItems",
        populate: { path: "product", select: "store" },
      })
      .sort({ dateOrdered: -1 })
      .limit(100);

    const results = [];
    for (const order of orders) {
      // Same lazy pickup-store resolution as /company/my-deliveries - order.store is often
      // still null for pre-dispatch orders.
      let resolvedStore = order.store;
      if (!resolvedStore) {
        const productWithStore = (order.orderItems || []).find((item) => item?.product?.store);
        if (productWithStore) {
          resolvedStore = await Store.findById(productWithStore.product.store).select("name address location");
        }
      }

      const coords = resolvedStore?.location?.coordinates || order.customerLocation?.coordinates || [longitude, latitude];

      const nearbyPartnerDriver = await Driver.findOne({
        isCompanyOwned: { $ne: true },
        isSuspended: { $ne: true },
        depositBlocked: { $ne: true },
        $or: [{ isAvailable: true }, { availabilityStatus: true }],
        location: {
          $near: {
            $geometry: { type: "Point", coordinates: coords },
            $maxDistance: radiusKm * 1000,
          },
        },
      });

      if (!nearbyPartnerDriver) {
        results.push({ ...order.toObject(), store: resolvedStore });
      }
    }

    return res.status(200).json({ success: true, radiusKm, orders: results });
  } catch (error) {
    console.error("Admin company-fulfillable orders error:", error);
    return res.status(500).json({ success: false, message: "Unable to load unassigned deliveries." });
  }
});

async function hasNearbyPartnerDriver(Driver, Order, coords, requiredVehicle) {
  const nearbyPartnerDrivers = await Driver.find({
    isCompanyOwned: { $ne: true },
    isSuspended: { $ne: true },
    depositBlocked: { $ne: true },
    approvalStatus: "approved",
    $or: [{ isAvailable: true }, { availabilityStatus: true }],
    location: {
      $near: {
        $geometry: { type: "Point", coordinates: coords },
        $maxDistance: DRIVER_RADIUS_METERS,
      },
    },
  });
  for (const driver of nearbyPartnerDrivers) {
    if (!vehicleMatches(driver, requiredVehicle)) continue;
    const activeOrders = await Order.countDocuments({
      driver: driver._id, deliveryStatus: { $in: ["Driver Assigned", "Picked Up"] },
    });
    if (activeOrders < (requiredVehicle ? 1 : MAX_ACTIVE_ORDERS_PER_DRIVER)) return true;
  }
  return false;
}

/**
 * @swagger
 * /api/v1/orders/company/my-deliveries:
 *   get:
 *     summary: Self-service list of deliveries for the authenticated company driver to accept/reject
 *     tags: [Orders]
 *     security:
 *       - bearerAuth: []
 */
router.get("/company/my-deliveries", async (req, res) => {
  try {
    const { Order, Driver, Store } = req.dbModels;
    await restoreCompanyDriversSuspendedForBalance(Driver);
    const driver = await Driver.findOne({ user: req.auth?.userId, isCompanyOwned: true });
    if (!driver) {
      return res.status(403).json({ success: false, message: "Only company drivers can access this list." });
    }

    const radiusKm = DRIVER_RADIUS_METERS / 1000;

    const orders = await Order.find({
      driver: null,
      adminReviewRequired: { $exists: false },
      fallbackStore: null,
      dispatchStatus: { $in: ["pending_assignment", "assignment_failed"] },
      "companyDriverResponses.driver": { $ne: driver._id },
      $or: [{ companyOfferDriver: driver._id }, { companyOfferDriver: null }],
      deliveryStatus: "Pending",
      status: { $nin: ["3", "4", "Delivered", "Cancelled"] },
      $and: [{ $or: [{ inventoryManaged: { $ne: true } }, { fulfillmentStatus: "accepted" }] }],
    })
      .populate("store", "name address location")
      .populate({
        path: "orderItems",
        populate: { path: "product", select: "name image price store" },
      })
      .sort({ dateOrdered: -1 })
      .limit(100);

    const results = [];
    const seenCarts = new Set();
    for (const order of orders) {
      if (order.storeRouteVersion && !order.storeDispatchBatch) continue;
      if (order.cartRouteVersion === 1 || order.storeDispatchBatch) {
        const key = require("../service/cartDispatch").unit(order);
        if (seenCarts.has(key)) continue;
        seenCarts.add(key);
        if (order.storeDispatchBatch) await require("../service/cartDispatch").ensureCompanyOffer(
          req.dbModels, order, MAX_ACTIVE_ORDERS_PER_DRIVER);
        const cart = await require("../service/cartDispatch").loadCart(req.dbModels, order);
        if (!require("../service/cartDispatch").ready(cart.orders) || cart.group.routeDriver) continue;
        const live = require("../service/cartDispatch").liveOrders(cart.orders);
        if (!live.every((entry) => String(entry.companyOfferDriver) === String(driver._id))) continue;
        results.push({ _id: order._id, store: order.store, checkoutGroup: order.storeDispatchBatch || order.checkoutGroup,
          storeDispatchBatch: order.storeDispatchBatch,
          cartRoute: require("../service/cartDispatch").assignmentRoute(cart.group, live),
          cartOrderIds: live.map((entry) => String(entry._id)),
          deliveryFee: cart.group.deliveryFee, requiredVehicle: cart.group.cartRoute.vehicle,
          ...getDeliverySchedule(order), dateOrdered: order.dateOrdered,
          dropoffAddress: { address1: order.shippingAddress1, city: order.city, country: order.country },
          itemCount: cart.group.cart.reduce((sum, line) => sum + line.quantity, 0),
          items: cart.group.deliveries.flatMap((delivery) => delivery.lines.map((line) => ({
            name: line.name || "Item", quantity: line.quantity,
          }))),
        });
        continue;
      }
      let orderStore = order.store;
      if (!orderStore) {
        const preferredStoreId = (order.orderItems || []).find((item) => item?.product?.store)?.product.store;
        orderStore = await resolvePickupStore(Store, { customerLocation: order.customerLocation, preferredStoreId, excludedStoreIds: order.fallbackStoreAttempts });
      }
      if (!orderStore) continue;

      const orderCoords = getCoordinates(orderStore?.location) || getCoordinates(order.customerLocation);
      const excludedDriverIds = (order.companyDriverResponses || [])
        .filter((entry) => entry.status === "rejected").map((entry) => entry.driver);
      if (!order.companyOfferDriver && orderCoords && await hasNearbyPartnerDriver(Driver, Order, orderCoords, order.requiredVehicle)) {
        continue;
      }
      const fallback = order.companyOfferDriver
        ? { _id: order.companyOfferDriver }
        : await findCompanyDriver(Driver, Order, orderCoords, { excludedDriverIds, maxActiveOrders: MAX_ACTIVE_ORDERS_PER_DRIVER, requiredVehicle: order.requiredVehicle, allowUnavailable: true });
      if (!order.companyOfferDriver && fallback && String(fallback._id) === String(driver._id)) {
        const result = await offerCompanyDelivery({
          Order, User: req.dbModels.User, order, candidate: fallback,
        });
        if (!result.success || !result.offered || String(result.driverId) !== String(driver._id)) {
          continue;
        }
        order.companyOfferDriver = driver._id;
      }
      if (fallback && String(fallback._id) === String(driver._id) &&
        String(order.companyOfferDriver) === String(driver._id)) {
        results.push({
          _id: order._id,
          store: orderStore,
          deliveryFee: order.deliveryFee,
          requiredVehicle: order.requiredVehicle,
          checkoutGroup: order.checkoutGroup,
          ...getDeliverySchedule(order),
          dateOrdered: order.dateOrdered,
          // Company drivers pick their own routes, so the full drop-off address/coordinates are
          // shown up front (unlike partner drivers, whose exact address unlocks after pickup).
          dropoffAddress: {
            address1: order.shippingAddress1 || "",
            address2: order.shippingAddress2 || "",
            city: order.city || "",
            zip: order.zip || "",
            country: order.country || "",
            coordinates: order.customerLocation?.coordinates || null,
          },
          dropZone: { city: order.city || "", zip: order.zip || "" },
          itemCount: (order.orderItems || []).reduce((sum, item) => sum + Number(item.quantity || 0), 0),
          items: (order.orderItems || []).map((item) => ({
            name: item.product?.name || "Item",
            image: item.product?.image || "",
            quantity: item.quantity,
          })),
        });
      }
    }

    let activeOrders = await Order.countDocuments({
      driver: driver._id, deliveryStatus: { $in: ["Driver Assigned", "Picked Up"] },
    });
    if (driver.activeCartRoutes?.length) {
      const active = await Order.find({ driver: driver._id, deliveryStatus: { $in: ["Driver Assigned", "Picked Up"] } })
        .select("_id checkoutGroup cartRouteVersion storeDispatchBatch").lean();
      activeOrders = new Set(active.map(require("../service/cartDispatch").unit)).size;
    }
    return res.status(200).json({
      success: true, radiusKm, orders: results,
      driverEligibility: getCompanyDriverEligibility(driver, activeOrders, MAX_ACTIVE_ORDERS_PER_DRIVER),
    });
  } catch (error) {
    console.error("Company driver my-deliveries error:", error);
    return res.status(500).json({ success: false, message: "Unable to load your unassigned deliveries." });
  }
});

/**
 * @swagger
 * /api/v1/orders/{id}/company-claim:
 *   put:
 *     summary: Authenticated company driver accepts (claims) a delivery
 *     tags: [Orders]
 *     security:
 *       - bearerAuth: []
 */
router.put("/:id/company-claim", async (req, res) => {
  try {
    const { Order, Driver, Store } = req.dbModels;
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid order id." });
    }

    const driver = await Driver.findOne({ user: req.auth?.userId, isCompanyOwned: true });
    if (!driver) {
      return res.status(403).json({ success: false, message: "Only company drivers can claim deliveries." });
    }

    const order = await Order.findById(req.params.id).populate("store", "location");
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found." });
    }
    if (order.driver) {
      return res.status(409).json({ success: false, message: "This delivery has already been claimed." });
    }
    if (order.cartRouteVersion === 1 || order.storeDispatchBatch) {
      const result = await assignDriverToOrder(String(order._id), req.app.get("io"), {
        dbName: req.dbName, models: req.dbModels, companyDriverId: String(driver._id),
      });
      if (!result.success || String(result.driverId) !== String(driver._id)) return res.status(409).json({
        success: false, message: "The complete cart is not ready or exceeds your remaining vehicle capacity.",
      });
      return res.json({ success: true, message: "Complete cart route claimed.", cartOrderIds: result.cartOrderIds,
        order: await Order.findById(order._id) });
    }
    if (order.storeRouteVersion) return res.status(409).json({ success: false, message: "The store must prepare and dispatch this package first." });
    if (require("../helpers/customer-pickup").isStorePickup(order) || order.deliveryStatus !== "Pending" ||
      order.adminReviewRequired || order.fallbackStore ||
      (order.inventoryManaged && order.fulfillmentStatus !== "accepted") ||
      !["pending_assignment", "assignment_failed"].includes(order.dispatchStatus) ||
      ["3", "4", "Delivered", "Cancelled"].includes(order.status)) {
      return res.status(409).json({ success: false, message: "This order is not ready for dispatch." });
    }
    const pickupStore = order.store || await resolvePickupStore(Store, { customerLocation: order.customerLocation, excludedStoreIds: order.fallbackStoreAttempts });
    const orderCoords = getCoordinates(pickupStore?.location) || getCoordinates(order.customerLocation);
    if (!orderCoords) {
      return res.status(400).json({ success: false, message: "Pickup location is required for driver assignment." });
    }
    if (String(order.companyOfferDriver) !== String(driver._id)) {
      return res.status(409).json({ success: false, message: "This delivery belongs to another eligible driver." });
    }
    const activeCount = await Order.countDocuments({
      driver: driver._id, deliveryStatus: { $in: ["Driver Assigned", "Picked Up"] },
    });
    const eligibility = getCompanyDriverEligibility(driver, activeCount, order.requiredVehicle ? 1 : MAX_ACTIVE_ORDERS_PER_DRIVER);
    if (!eligibility.eligible || !vehicleMatches(driver, order.requiredVehicle)) {
      return res.status(409).json({ success: false, message: !eligibility.eligible ? eligibility.message : "This delivery requires a different vehicle." });
    }

    if (!order.companyOfferDriver) {
      return res.status(409).json({ success: false, message: "This delivery has not been offered yet. Refresh and try again." });
    }
    const result = await assignDriverToOrder(String(order._id), req.app.get("io"), {
      dbName: req.dbName, models: req.dbModels, companyDriverId: String(driver._id),
    });
    if (!result.success || String(result.driverId) !== String(driver._id)) {
      return res.status(409).json({ success: false, message: "This delivery is no longer available to you." });
    }
    const assigned = await Order.findById(order._id);

    return res.status(200).json({ success: true, message: "Delivery claimed.", order: assigned });
  } catch (error) {
    console.error("Company driver claim error:", error);
    return res.status(error.status || 500).json({ success: false, message: error.status ? error.message : "Unable to claim this delivery." });
  }
});

/**
 * @swagger
 * /api/v1/orders/{id}/company-reject:
 *   put:
 *     summary: Assigned driver releases or flags a delivery before pickup, leaving it available to other drivers
 *     tags: [Orders]
 *     security:
 *       - bearerAuth: []
 */
const respondToCompanyOffer = async (req, res) => {
  try {
    if (!req.auth?.userId) return res.status(401).json({ success: false, message: "Unauthorized" });
    const { Order, Driver } = req.dbModels;
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid order id." });
    }

    const driver = await Driver.findOne({ user: req.auth?.userId });
    if (!driver) {
      return res.status(403).json({ success: false, message: "A driver profile is required to respond to deliveries." });
    }
    const order = await Order.findById(req.params.id);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found." });
    }
    if (!order.driver && !driver.isCompanyOwned && String(order.companyOfferDriver) !== String(driver._id)) {
      return res.status(403).json({ success: false, message: "This delivery is not assigned or offered to you." });
    }
    if (order.cartRouteVersion === 1 || order.storeDispatchBatch) {
      const action = req.path.endsWith("/company-reroute") ? "reroute" : "reject";
      await require("../service/cartDispatch").respond(req.dbModels, order, driver, action);
      return res.json({ success: true, message: `Complete cart returned to available drivers.${action === "reject" ? " Flagged for Admin review without pausing delivery." : ""} It stays queued if nobody is available. No payment has been cancelled or refunded.` });
    }
    if (order.driver && String(order.driver) === String(driver._id)) {
      await require("../service/driverAssignment").reroute(req.dbModels, order._id, {
        respondingDriver: driver, action: req.path.endsWith("/company-reroute") ? "reroute" : "reject",
      });
      return res.json({ success: true, message: "Delivery released before pickup. Rejection is retained for Admin review; payment is unchanged." });
    }

    if (!orderReady(order) || driverRejected(order, driver)) {
      return res.status(409).json({ success: false, message: "This delivery is no longer available or you have already responded." });
    }

    const rejected = await Order.findOneAndUpdate({
      _id: order._id, driver: null, fallbackStore: null,
      adminReviewRequired: { $exists: false },
      status: { $nin: ["3", "4", "Delivered", "Cancelled"] },
      deliveryStatus: "Pending",
      $and: [
        { $or: [{ inventoryManaged: { $ne: true } }, { fulfillmentStatus: "accepted" }] },
        { $or: [
          { dispatchStatus: { $in: ["pending_assignment", "assignment_failed"] } },
          { dispatchStatus: "scheduled", deliveryWindowStart: { $lte: new Date() } },
        ] },
      ],
      companyDriverResponses: { $not: { $elemMatch: { driver: driver._id, status: "rejected" } } },
    }, {
      $set: {
        companyOfferDriver: null,
        dispatchStatus: "pending_assignment",
      },
      $push: { companyDriverResponses: { driver: driver._id, status: "rejected",
        action: req.path.endsWith("/company-reroute") ? "reroute" : "reject" } },
    }, { new: true });
    if (!rejected) {
      return res.status(409).json({ success: false, message: "This delivery is no longer available or you have already responded." });
    }

    return res.status(200).json({ success: true, message: `Delivery returned to available drivers.${req.path.endsWith("/company-reroute") ? "" : " Flagged for Admin review without pausing delivery."} It stays queued if nobody is available. The order and payment have not been cancelled.` });
  } catch (error) {
    console.error("Company driver reject error:", error);
    return res.status(error.status || 500).json({ success: false, message: error.status ? error.message : "Unable to reject this delivery." });
  }
};
router.put("/:id/company-reject", respondToCompanyOffer);
router.put("/:id/company-reroute", respondToCompanyOffer);

/**
 * @swagger
 * /api/v1/orders/admin/company-rejections:
 *   get:
 *     summary: Admin lists deliveries rejected by company drivers
 *     tags: [Orders]
 *     security:
 *       - bearerAuth: []
 */
router.get("/admin/company-rejections", requireAdmin, async (req, res) => {
  try {
    const { Order } = req.dbModels;
    const orders = await Order.find({
      companyDriverResponses: { $elemMatch: { status: "rejected", action: { $ne: "reroute" } } },
    })
      .populate("store", "name address")
      .populate("companyDriverResponses.driver", "name email")
      .sort({ dateOrdered: -1 })
      .limit(100);

    return res.status(200).json({ success: true, orders });
  } catch (error) {
    console.error("Admin company-rejections (orders) error:", error);
    return res.status(500).json({ success: false, message: "Unable to load rejected deliveries." });
  }
});

/**
 * @swagger
 * /api/v1/orders/{id}/company-responses/{responseId}:
 *   delete:
 *     summary: Admin deletes a rejected company-driver response, re-opening the order
 *     tags: [Orders]
 *     security:
 *       - bearerAuth: []
 */
router.delete("/:id/company-responses/:responseId", requireAdmin, async (req, res) => {
  try {
    const { Order } = req.dbModels;
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid order id." });
    }

    const order = await Order.findById(req.params.id);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found." });
    }

    const response = order.companyDriverResponses.id(req.params.responseId);
    if (!response) {
      return res.status(404).json({ success: false, message: "Response not found." });
    }
    if (response.status !== "rejected") {
      return res.status(400).json({ success: false, message: "Only rejected responses can be deleted." });
    }

    response.deleteOne();
    if (order.adminReviewRequired === "driver") order.adminReviewRequired = undefined;
    await order.save();

    return res.status(200).json({ success: true, message: "Rejection removed; the order is re-opened." });
  } catch (error) {
    console.error("Delete company-driver response error:", error);
    return res.status(500).json({ success: false, message: "Unable to delete this rejection." });
  }
});

/**
 * @swagger
 * /api/v1/orders:
 *   post:
 *     summary: Create a new order
 *     tags: [Orders]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - orderItems
 *               - shippingAddress1
 *               - city
 *               - zip
 *               - country
 *               - phone
 *               - user
 *             properties:
 *               orderItems:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     quantity:
 *                       type: number
 *                     product:
 *                       type: string
 *               shippingAddress1:
 *                 type: string
 *               shippingAddress2:
 *                 type: string
 *               city:
 *                 type: string
 *               zip:
 *                 type: string
 *               country:
 *                 type: string
 *               phone:
 *                 type: string
 *               status:
 *                 type: string
 *                 default: Pending
 *               paymentMethod:
 *                 type: string
 *               methodName:
 *                 type: string
 *               cardType:
 *                 type: string
 *               bankName:
 *                 type: string
 *               transferReference:
 *                 type: string
 *               senderName:
 *                 type: string
 *               deliveryMode:
 *                 type: string
 *                 enum: [EXPRESS, STANDARD, SCHEDULED]
 *                 default: STANDARD
 *                 description: EXPRESS is 1-2 and STANDARD 2-5 business days (Mon-Fri, no holidays) by default. SAME_DAY/NEXT_DAY are retired for new orders.
 *               deliveryDistanceKm:
 *                 type: number
 *               deliveryFee:
 *                 type: number
 *                 description: Optional override. If omitted, backend computes fee by delivery mode and distance.
 *               scheduledFor:
 *                 type: string
 *                 format: date-time
 *                 description: Required when deliveryMode is SCHEDULED.
 *               user:
 *                 type: string
 *     responses:
 *       201:
 *         description: Order created successfully and email sent
 *       400:
 *         description: Invalid order data
 */
// Create a new order
router.post(`/`, async (req, res) => {
  const { Order, OrderItem, Product, User, Store, Driver } = req.dbModels;
  const authenticatedUserId = req.auth?.userId;
  const orderUserId = authenticatedUserId || req.body.user;

  if (!orderUserId) {
    return res.status(400).json({
      success: false,
      message: "User is required to create an order.",
    });
  }

  const requestedStoreId = req.body.store || req.body.storeId || req.body.pickupStoreId;
  const requestedDriverId = req.body.driver;
  const requestedDeliveryStatus = req.body.deliveryStatus;

  if (
    requestedDeliveryStatus !== undefined &&
    !ALLOWED_DELIVERY_STATUSES.includes(String(requestedDeliveryStatus))
  ) {
    return res.status(400).json({
      success: false,
      message: `deliveryStatus must be one of: ${ALLOWED_DELIVERY_STATUSES.join(", ")}`,
    });
  }

  let validatedStore = null;
  if (requestedStoreId !== undefined && requestedStoreId !== null && requestedStoreId !== "") {
    if (!mongoose.isValidObjectId(requestedStoreId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid store id.",
      });
    }

    validatedStore = await Store.findById(requestedStoreId).select("_id isSuspended");
    if (!validatedStore) {
      return res.status(400).json({
        success: false,
        message: "Store not found.",
      });
    }
    if (validatedStore.isSuspended) return res.status(409).json({ success: false, message: "This store is suspended." });
  }

  let validatedDriver = null;
  if (requestedDriverId !== undefined && requestedDriverId !== null && requestedDriverId !== "") {
    if (!mongoose.isValidObjectId(requestedDriverId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid driver id.",
      });
    }

    validatedDriver = await Driver.findById(requestedDriverId).select("_id isCompanyOwned");
    if (!validatedDriver) {
      return res.status(400).json({
        success: false,
        message: "Driver not found.",
      });
    }
    if (validatedDriver.isCompanyOwned) {
      return res.status(409).json({ success: false, message: "Company drivers must claim product deliveries through dispatch; direct assignment bypasses ride locks." });
    }
  }

  const orderUserRecord = await User.findById(orderUserId).select("email");
  const customerEmail =
    orderUserRecord?.email || req.body.customerEmail || req.body.email || "";

  const deliverySetting = await req.dbModels.SiteSetting.findOne({ key: "delivery-config" })
    .select("deliveryConfig deliveryOrigin")
    .lean();

  const inventoryManaged = await inventoryEnabled(req.dbModels);
  const nearestPricing = await nearestStorePricingEnabled(req.dbModels);
  if (nearestPricing && !inventoryManaged) {
    return res.status(409).json({ success: false, message: "Nearest-store pricing requires migrated store inventory." });
  }
  if (nearestPricing && !req.body.storefrontId) {
    return res.status(409).json({ success: false, message: "Resolve a storefront using the customer's location before checkout." });
  }
  let inventoryLines = [];
  let inventoryStores = [];
  if (inventoryManaged) {
    try {
      inventoryLines = normalizeLines(req.body.orderItems);
      if (req.body.storefrontId && !mongoose.isValidObjectId(req.body.storefrontId)) {
        return res.status(400).json({ success: false, message: "Invalid storefront ID." });
      }
      inventoryStores = await eligibleStores(req.dbModels, inventoryLines, {
        customerLocation: req.body.customerLocation, storefrontId: req.body.storefrontId,
      });
      if (!inventoryStores.length) {
        return res.status(409).json({ success: false, message: "No single store can fulfill your entire cart at the quoted prices. Refresh checkout or remove unavailable items." });
      }
      if (requestedDriverId || (requestedDeliveryStatus && requestedDeliveryStatus !== "Pending")) {
        return res.status(400).json({ success: false, message: "Store acceptance is required before driver assignment." });
      }
    } catch (error) {
      console.error("Checkout inventory selection failed:", error.message);
      return res.status(error.status || 500).json({ success: false, message: error.status ? error.message : "Unable to verify store inventory." });
    }
  }

  // Calculate total price
  let itemsSubtotal = 0;
  let inferredStoreId = null;
  for (const orderItem of req.body.orderItems) {
    const product = await Product.findById(orderItem.product);
    if (!product) {
      return res
        .status(400)
        .send(`Product not found for order item: ${orderItem.product}`);
    }

    // Block purchases of listings still pending/denied admin review, and orders that
    // exceed what the store actually has on hand (keeps stock accurate for dispatch).
    if (product.approvalStatus && product.approvalStatus !== "approved") {
      return res
        .status(400)
        .send(`Product "${product.name}" is not available for purchase yet.`);
    }
    if (!inventoryManaged && (product.countInStock || 0) < (orderItem.quantity || 0)) {
      return res
        .status(400)
        .send(`Product "${product.name}" does not have enough stock available.`);
    }

    const quoted = inventoryManaged ? inventoryLines.find((line) => line.product === String(product._id)) : null;
    if (inventoryManaged && !req.body.storefrontId &&
        Math.round(product.price * 100) !== Math.round(quoted.price * 100)) {
      return res.status(409).json({ success: false, message: `The price of "${product.name}" changed. Refresh your cart.` });
    }
    itemsSubtotal += (quoted ? quoted.price : product.price) * orderItem.quantity;

    if (!inferredStoreId && product.store) {
      inferredStoreId = product.store;
    }
  }

  const pickupStore = inventoryManaged ? inventoryStores[0] : await resolvePickupStore(Store, {
    customerLocation: req.body.customerLocation,
    preferredStoreId: validatedStore?._id || inferredStoreId,
  });
  const resolvedStoreId = pickupStore?._id || null;

  // Prefer an authoritative, server-computed distance over whatever the client sent, so the
  // delivery fee can't be manipulated by submitting a fake deliveryDistanceKm. The assigned
  // store's own address is the origin when known (multi-store apps), falling back to the
  // single admin-configured hub address (e.g. web storefront with one warehouse).
  const originStore = resolvedStoreId
    ? await Store.findById(resolvedStoreId).select("address")
    : null;
  const originAddress = originStore?.address || deliverySetting?.deliveryOrigin?.address || "";
  const destinationAddress = [req.body.shippingAddress1, req.body.city, req.body.country]
    .filter(Boolean)
    .join(", ");
  if (isGoogleDistanceApiConfigured() && originAddress && destinationAddress) {
    const googleDistanceKm = await getDrivingDistanceKm(originAddress, destinationAddress);
    if (googleDistanceKm !== null) {
      req.body.deliveryDistanceKm = googleDistanceKm;
    }
  }

  const deliveryPlanResult = resolveDeliveryPlan(req.body, {
    deliveryConfig: deliverySetting?.deliveryConfig,
    databaseName: req.dbName,
  });
  if (!deliveryPlanResult.ok) {
    return res.status(400).json({
      success: false,
      message: deliveryPlanResult.error,
    });
  }
  const deliveryPlan = deliveryPlanResult.value;

  const totalPrice = Number(itemsSubtotal) + Number(deliveryPlan.deliveryFee || 0);

  const incomingPaymentMeta =
    req.body.paymentMeta && typeof req.body.paymentMeta === "object"
      ? req.body.paymentMeta
      : {};

  const paymentMethod =
    req.body.paymentMethod || incomingPaymentMeta.paymentMethod || "";
  const methodName =
    req.body.methodName || incomingPaymentMeta.methodName || "";
  const cardType =
    req.body.cardType || incomingPaymentMeta.cardType || "";
  const bankName =
    req.body.bankName ||
    incomingPaymentMeta.bankName ||
    incomingPaymentMeta.bank ||
    "";
  const senderName =
    req.body.senderName ||
    incomingPaymentMeta.senderName ||
    incomingPaymentMeta.sender ||
    "";
  const transferReference =
    req.body.transferReference ||
    incomingPaymentMeta.transferReference ||
    incomingPaymentMeta.reference ||
    "";

  // Create a new Order document with the resolved OrderItem IDs
  const order = new Order({
    orderItems: [],
    shippingAddress1: req.body.shippingAddress1,
    shippingAddress2: req.body.shippingAddress2,
    city: req.body.city,
    zip: req.body.zip,
    country: req.body.country,
    phone: req.body.phone,
    customerEmail,
    status: inventoryManaged ? "1" : req.body.status,
    inventoryManaged,
    storefrontId: inventoryManaged ? req.body.storefrontId || null : null,
    paymentMethod,
    methodName,
    cardType,
    paymentMeta: {
      bankName,
      senderName,
      transferReference,
      submittedAt: incomingPaymentMeta.submittedAt || null,
      provider:
        incomingPaymentMeta.provider || req.body.paymentProvider || paymentMethod || "",
      paymentStatus: incomingPaymentMeta.paymentStatus || "",
      transactionId: incomingPaymentMeta.transactionId || "",
    },
    bankName,
    senderName,
    transferReference,
    paymentNote: req.body.paymentNote || "",
    paymentProvider:
      req.body.paymentProvider || incomingPaymentMeta.provider || paymentMethod || "",
    deliveryMode: deliveryPlan.deliveryMode,
    deliveryFee: deliveryPlan.deliveryFee,
    deliveryDistanceKm: deliveryPlan.deliveryDistanceKm,
    scheduledFor: deliveryPlan.scheduledFor,
    deliveryWindowStart: deliveryPlan.deliveryWindowStart,
    deliveryWindowEnd: deliveryPlan.deliveryWindowEnd,
    dispatchStatus: deliveryPlan.dispatchStatus,
    dispatchPriority: deliveryPlan.dispatchPriority,
    deliveryStatus: requestedDeliveryStatus || "Pending",
    itemsSubtotal,
    totalPrice: totalPrice,
    user: orderUserId,
    customer: orderUserId,
    customerLocation: getCoordinates(req.body.customerLocation)
      ? { type: "Point", coordinates: getCoordinates(req.body.customerLocation) }
      : undefined,
    store: resolvedStoreId,
    driver: validatedDriver?._id || null,
  });

  // Save the Order document
  let ord;
  if (inventoryManaged) {
    try {
      ord = await Order.db.transaction(async (session) => {
        await reserve(req.dbModels, resolvedStoreId, inventoryLines, session);
        const savedItems = await OrderItem.create(inventoryLines.map((line) => ({
          product: line.product, quantity: line.quantity, unitPrice: line.price,
        })), { session, ordered: true });
        order.orderItems = savedItems.map((item) => item._id);
        assignStore(order, pickupStore, inventoryLines);
        await order.save({ session });
        return order;
      });
    } catch (error) {
      console.error("Checkout inventory reservation failed:", error.message);
      return res.status(error.status || 500).json({ success: false, message: error.status ? error.message : "Unable to reserve inventory. No order was created." });
    }
  } else if (!resolvedStoreId) {
    order.orderItems = await Promise.all(req.body.orderItems.map(async (item) =>
      (await new OrderItem({ quantity: item.quantity, product: item.product }).save())._id));
    ord = await order.save();
  } else {
    try {
      ord = await Order.db.transaction(async (session) => {
        const locked = await Store.updateOne({ _id: resolvedStoreId, isSuspended: { $ne: true } },
          { $inc: { inventoryVersion: 1 } }, { session });
        if (locked.modifiedCount !== 1) throw Object.assign(new Error("The assigned store is suspended or unavailable."), { status: 409 });
        order.orderItems = [];
        for (const item of req.body.orderItems) {
          const savedItem = await new OrderItem({ quantity: item.quantity, product: item.product }).save({ session });
          order.orderItems.push(savedItem._id);
        }
        return order.save({ session });
      });
    } catch (error) {
      console.error("Checkout store verification failed:", error.message);
      return res.status(error.status || 500).json({ success: false, message: error.status ? error.message : "Unable to verify the assigned store." });
    }
  }

  // Handle the case where the order could not be created
  if (!ord) {
    return res.status(404).send("the order cannot be created!");
  }
  if (!pickupStore) {
    console.warn(`[Routing] Order ${ord._id} is pending an eligible pickup store.`);
  }

  if (shouldAutoDispatchOrder(ord)) {
    const io = req.app.get("io");
    if (io) {
      setImmediate(async () => {
        try {
          await assignDriverToOrder(String(ord._id), io, { dbName: req.dbName });
        } catch (dispatchError) {
          console.error("[Dispatch] Driver assignment failed:", dispatchError?.message || dispatchError);
        }
      });
    }
  }

  // Respond immediately so the customer app is never blocked by slow
  // push/SMTP providers (awaiting these made the "Place Order" button look dead).
  res.status(201).json({
    success: true,
    message: pickupStore ? "Order created" : "Order created; waiting for an eligible pickup store.",
    assignmentPending: !pickupStore,
    order: ord,
  });

  // Push + email notifications run after the response (fire-and-forget).
  setImmediate(async () => {
    try {
      if ((inventoryManaged || pickupStore?.isCompanyOwned) && pickupStore?.owner) {
        await sendPushToUser({
          User,
          userId: pickupStore.owner,
          title: "New company store order",
          body: inventoryManaged ? `Order #${ord._id} needs a response within 5 minutes.` : `Order #${ord._id} is assigned to your store.`,
          data: { type: "store_order_assigned", orderId: String(ord._id) },
        });
      }
      await sendPushToUser({
        User,
        userId: ord.user,
        title: "Purchase successful",
        body: `Your order #${ord._id} was placed successfully.`,
        data: {
          type: "order_placed",
          orderId: String(ord._id),
        },
      });

      if (ord.dispatchStatus === "scheduled") {
        const scheduleLabel = ord.scheduledFor
          ? ` for ${new Date(ord.scheduledFor).toLocaleString()}`
          : ord.deliveryWindowStart && ord.deliveryWindowEnd
          ? ` between ${new Date(ord.deliveryWindowStart).toLocaleString()} and ${new Date(ord.deliveryWindowEnd).toLocaleString()}`
          : "";
        await sendPushToUser({
          User,
          userId: ord.user,
          title: "Delivery scheduled",
          body: `Your order #${ord._id} delivery has been scheduled${scheduleLabel}.`,
          data: {
            type: "delivery_scheduled",
            orderId: String(ord._id),
          },
        });
      }

      // Populate order user; fallback query if population is missing/incomplete.
      await ord.populate("user", "name email");
      let orderUser = ord.user;

      if (!orderUser || !orderUser.email) {
        orderUser = await User.findById(ord.user).select("name email");
      }

      const recipientEmail =
        orderUser?.email ||
        req.body.customerEmail ||
        req.body.email ||
        null;

      if (!recipientEmail) {
        console.warn("[Order:Created] Email skipped: missing user email", {
          orderId: String(ord._id),
          userId: String(ord.user),
        });
        return;
      }

      const recipientName = orderUser?.name || "Customer";
      const paymentDetailsText = buildPaymentDetailsEmailLines(ord);
      const deliveryDetailsText = buildDeliveryDetailsEmailLines(ord);

      // Send email notification
      const mailOptions = {
        to: recipientEmail,
        subject: "New Order Placed", // Subject line
        text: `A new order has been placed with total price: $${ord.totalPrice}.
              Dear ${recipientName},\n\nThank you for your order #${ord._id}.
              \n\n${paymentDetailsText}
              \n\n${deliveryDetailsText}
               \n\n if you have any questions, contact us at ${"girmahalie2026@gmail.com"}
              and/or call us at +251954141473 
              \n\n we will get back to you as soon as possible!  
              \n\nWe appreciate your business! \n\nBest regards,\nE-Shopping Team
             `, // plain text body
        //html: '<b>Hello world?</b>' // html body
      };
      const emailResult = await sendMailSafe(mailOptions, "order_created");

      if (emailResult.ok) {
        console.log("[Order:Created] Email sent to:", recipientEmail);
      } else if (emailResult.skipped) {
        console.warn("[Order:Created] Email skipped:", emailResult.reason);
      } else {
        console.error("[Order:Created] Email failed:", emailResult.error?.message);
      }
    } catch (err) {
      console.error("[Order:Created] Post-response notification error:", err?.message || err);
    }
  });
});

/**
 * @swagger
 * /api/v1/orders/{id}:
 *   put:
 *     summary: Update order (status and payment information)
 *     tags: [Orders]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Order ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               status:
 *                 type: string
 *                 enum: [Pending, Processing, Shipped, Delivered, Cancelled]
 *               paymentMethod:
 *                 type: string
 *               methodName:
 *                 type: string
 *               cardType:
 *                 type: string
 *               bankName:
 *                 type: string
 *               transferReference:
 *                 type: string
 *               senderName:
 *                 type: string
 *               paymentNote:
 *                 type: string
 *               paymentProvider:
 *                 type: string
 *               paymentStatus:
 *                 type: string
 *               deliveryMode:
 *                 type: string
 *                 enum: [EXPRESS, STANDARD, SAME_DAY, NEXT_DAY, SCHEDULED]
 *               deliveryDistanceKm:
 *                 type: number
 *               deliveryFee:
 *                 type: number
 *               scheduledFor:
 *                 type: string
 *                 format: date-time
 *               dispatchStatus:
 *                 type: string
 *               dispatchPriority:
 *                 type: number
 *     responses:
 *       200:
 *         description: Order updated successfully
 *       400:
 *         description: Order cannot be updated
 */
//updating order status
router.put("/:id", async (req, res) => {
  const { Order, User } = req.dbModels;

  const existingOrder = await Order.findById(req.params.id);
  if (!existingOrder) {
    return res.status(400).send("the order cannot be updated!");
  }
  if (existingOrder.checkoutGroup && !req.auth?.isAdmin) {
    try {
      const assignedDriver = existingOrder.driver && req.auth?.userId
        ? await req.dbModels.Driver.findOne({ _id: existingOrder.driver, user: req.auth.userId }) : null;
      if (!assignedDriver) {
        return res.status(403).json({ success: false, message: "Only Admin or the assigned driver can update a grouped delivery. Customers must use checkout cancellation." });
      }
    } catch (error) {
      console.error("Grouped delivery permission check failed:", error.message);
      return res.status(500).json({ success: false, message: "Unable to verify delivery permissions. Please retry." });
    }
  }

  // Build update object with allowed fields
  const updateFields = {};
  if (req.body.status !== undefined) updateFields.status = req.body.status;
  if (req.body.customer !== undefined) updateFields.customer = req.body.customer;

  if (req.body.deliveryStatus !== undefined) {
    if (!ALLOWED_DELIVERY_STATUSES.includes(String(req.body.deliveryStatus))) {
      return res.status(400).json({
        success: false,
        message: `deliveryStatus must be one of: ${ALLOWED_DELIVERY_STATUSES.join(", ")}`,
      });
    }
    updateFields.deliveryStatus = req.body.deliveryStatus;

    // Keep the admin-facing order status in sync with the driver-reported delivery status,
    // so a completed delivery shows up as "Delivered" in the admin order list automatically.
    if (updateFields.deliveryStatus === "Delivered" && req.body.status === undefined) {
      updateFields.status = "3";
    }

    // Record when the delivery actually completed (once), to drive the driver dashboard's
    // "completed today" list which rolls off 24 hours after this timestamp.
    if (updateFields.deliveryStatus === "Delivered" && existingOrder.deliveryStatus !== "Delivered") {
      updateFields.deliveredAt = new Date();
    }
  }

  if (req.body.store !== undefined) {
    if (req.body.store === null || req.body.store === "") {
      updateFields.store = null;
    } else {
      if (!mongoose.isValidObjectId(req.body.store)) {
        return res.status(400).json({
          success: false,
          message: "Invalid store id.",
        });
      }

      const storeRecord = await req.dbModels.Store.findById(req.body.store).select("_id");
      if (!storeRecord) {
        return res.status(400).json({
          success: false,
          message: "Store not found.",
        });
      }

      updateFields.store = storeRecord._id;
    }
  }

  if (req.body.driver !== undefined) {
    if (req.body.driver === null || req.body.driver === "") {
      updateFields.driver = null;
    } else {
      if (!mongoose.isValidObjectId(req.body.driver)) {
        return res.status(400).json({
          success: false,
          message: "Invalid driver id.",
        });
      }

      const driverRecord = await req.dbModels.Driver.findById(req.body.driver).select("_id isCompanyOwned");
      if (!driverRecord) {
        return res.status(400).json({
          success: false,
          message: "Driver not found.",
        });
      }

      updateFields.driver = driverRecord._id;
      if (driverRecord.isCompanyOwned && String(existingOrder.driver || "") !== String(driverRecord._id)) {
        return res.status(409).json({ success: false, message: "Company drivers must claim product deliveries through dispatch, not manual driver edits." });
      }
    }
  }

  // Include payment-related fields if provided
  if (req.body.paymentMethod !== undefined) updateFields.paymentMethod = req.body.paymentMethod;
  if (req.body.methodName !== undefined) updateFields.methodName = req.body.methodName;
  if (req.body.cardType !== undefined) updateFields.cardType = req.body.cardType;
  if (req.body.bankName !== undefined) updateFields.bankName = req.body.bankName;
  if (req.body.transferReference !== undefined) updateFields.transferReference = req.body.transferReference;
  if (req.body.senderName !== undefined) updateFields.senderName = req.body.senderName;
  if (req.body.paymentNote !== undefined) updateFields.paymentNote = req.body.paymentNote;
  if (req.body.paymentProvider !== undefined) updateFields.paymentProvider = req.body.paymentProvider;
  if (req.body.paymentStatus !== undefined) updateFields.paymentStatus = req.body.paymentStatus;

  const hasDeliveryUpdate = hasDeliveryPlanChange(req.body, existingOrder);

  if (hasDeliveryUpdate) {
    const patchSetting = await req.dbModels.SiteSetting.findOne({ key: "delivery-config" })
      .select("deliveryConfig")
      .lean();
    const deliveryPlanResult = resolveDeliveryPlan(req.body, {
      currentOrder: existingOrder, databaseName: req.dbName, deliveryConfig: patchSetting?.deliveryConfig,
    });
    if (!deliveryPlanResult.ok) {
      return res.status(400).json({
        success: false,
        message: deliveryPlanResult.error,
      });
    }

    const deliveryPlan = deliveryPlanResult.value;
    updateFields.deliveryMode = deliveryPlan.deliveryMode;
    updateFields.deliveryFee = deliveryPlan.deliveryFee;
    updateFields.deliveryDistanceKm = deliveryPlan.deliveryDistanceKm;
    updateFields.scheduledFor = deliveryPlan.scheduledFor;
    updateFields.deliveryWindowStart = deliveryPlan.deliveryWindowStart;
    updateFields.deliveryWindowEnd = deliveryPlan.deliveryWindowEnd;
    updateFields.dispatchStatus = deliveryPlan.dispatchStatus;
    updateFields.dispatchPriority = deliveryPlan.dispatchPriority;

    const persistedSubtotal = Number(existingOrder.itemsSubtotal || existingOrder.totalPrice || 0);
    updateFields.totalPrice = persistedSubtotal + Number(deliveryPlan.deliveryFee || 0);
  }

  const allowedDispatchStatuses = [
    "pending_assignment",
    "scheduled",
    "driver_assigned",
    "pickup_in_progress",
    "on_the_way",
    "delivered",
    "assignment_failed",
  ];
  if (req.body.dispatchStatus !== undefined) {
    if (!allowedDispatchStatuses.includes(String(req.body.dispatchStatus))) {
      return res.status(400).json({
        success: false,
        message: `dispatchStatus must be one of: ${allowedDispatchStatuses.join(", ")}`,
      });
    }
    updateFields.dispatchStatus = req.body.dispatchStatus;
  }

  if (req.body.dispatchPriority !== undefined) {
    const dispatchPriority = Number(req.body.dispatchPriority);
    if (!Number.isFinite(dispatchPriority) || dispatchPriority < 0) {
      return res.status(400).json({
        success: false,
        message: "dispatchPriority must be a non-negative number.",
      });
    }
    updateFields.dispatchPriority = dispatchPriority;
  }

  let order;
  if (existingOrder.driver && !["Driver Assigned", "Picked Up"].includes(existingOrder.deliveryStatus) &&
      ["Driver Assigned", "Picked Up"].includes(updateFields.deliveryStatus)) {
    const companyDriver = await req.dbModels.Driver.findOne({ _id: existingOrder.driver, isCompanyOwned: true }).select("_id");
    if (companyDriver) {
      return res.status(409).json({ success: false, message: "Do not reopen a company driver's completed/released delivery. New assignments must go through dispatch." });
    }
  }
  if (existingOrder.inventoryManaged) {
    try {
      order = await updateManagedOrder(req.dbModels, req.params.id, updateFields);
    } catch (error) {
      console.error("Order inventory update failed:", error.message);
      return res.status(error.status || 500).json({ success: false, message: error.status ? error.message : "Unable to update order inventory." });
    }
  } else {
    order = await Order.findByIdAndUpdate(
    req.params.id,
    updateFields,
    {
      new: true,
    }
    );
  }
  if (!order) {
    return res.status(400).send("the category cannot be updated!");
  }

  order = await Order.findById(order._id)
    .populate("user", "name email phone")
    .populate("customer", "name email phone")
    .populate("store", "name address location")
    .populate("driver", "name isAvailable vehicleType location")
    .populate({
      path: "orderItems",
      populate: {
        path: "product",
        select: "name image price",
      },
    });

  if (!order) {
    return res.status(404).send("order not found after update");
  }

  // A delivered/reverted order frees a slot in the driver's queue; re-open dispatch to them if under capacity.
  if (
    updateFields.deliveryStatus !== undefined &&
    updateFields.deliveryStatus !== existingOrder.deliveryStatus &&
    (order.driver?._id || existingOrder.driver)
  ) {
    const { Driver } = req.dbModels;
    await syncDriverAvailability(Driver, Order, order.driver?._id || existingOrder.driver);
  }

  // Notify customers watching the live tracking screen about delivery progress.
  const ioInstance = req.app.get("io");
  if (ioInstance && updateFields.deliveryStatus !== undefined) {
    ioInstance.to(`order:${order._id}`).emit("order_status_updated", {
      orderId: String(order._id),
      deliveryStatus: order.deliveryStatus,
      dispatchStatus: order.dispatchStatus,
      driverId: order.driver?._id ? String(order.driver._id) : null,
    });
  }

  if (order.user) {
    const statusText = resolveStatusLabel(order.status);
    const orderUserId = typeof order.user === "object" ? order.user?._id : order.user;
    await sendPushToUser({
      User,
      userId: orderUserId,
      title: "Order status update",
      body: `Your order #${order._id} is now ${statusText}.`,
      data: {
        type: "order_status_changed",
        orderId: String(order._id),
        status: statusText,
      },
    });

    const deliveryStartedStatuses = ["Driver Assigned", "Picked Up"];
    if (
      updateFields.deliveryStatus !== undefined &&
      deliveryStartedStatuses.includes(updateFields.deliveryStatus) &&
      existingOrder.deliveryStatus !== updateFields.deliveryStatus
    ) {
      await sendPushToUser({
        User,
        userId: orderUserId,
        title: "Delivery started",
        body: `Your order #${order._id} is out for delivery.`,
        data: {
          type: "delivery_started",
          orderId: String(order._id),
        },
      });
    }

    const orderUser =
      typeof order.user === "object" && order.user?.email
        ? order.user
        : await User.findById(orderUserId).select("name email phone");

    const recipientEmail = orderUser?.email || order.customerEmail || null;
    if (recipientEmail) {
      const itemLines = buildOrderItemsEmailLines(order.orderItems);
      const deliveryDetailsText = buildDeliveryDetailsEmailLines(order);
      const statusEmailResult = await sendMailSafe(
        {
          to: recipientEmail,
          subject: `Order #${order._id} status updated to ${statusText}`,
          text: `Hello ${orderUser?.name || "Customer"},\n\nYour order #${order._id} status has been updated to: ${statusText}.\n\nOrder Date: ${new Date(order.dateOrdered || Date.now()).toLocaleString()}\n\nOrder Summary\nUser: ${orderUser?.name || "Customer"}\nEmail: ${recipientEmail || "N/A"}\nPhone: ${order.phone || orderUser?.phone || "N/A"}\nAddress 1: ${order.shippingAddress1 || "N/A"}\nAddress 2: ${order.shippingAddress2 || "N/A"}\nCity: ${order.city || "N/A"}\nZip: ${order.zip || "N/A"}\nCountry: ${order.country || "N/A"}\n\nItems\n${itemLines}\n\n${deliveryDetailsText}\n\nTotal Subtotal: ${Number(order.itemsSubtotal || 0)}\nTotal Price: ${Number(order.totalPrice || 0)}\n\nThank you for shopping with us.`,
        },
        "order_status_changed"
      );

      if (statusEmailResult.ok) {
        console.log("[Order:StatusChanged] Email sent to:", recipientEmail);
      } else if (statusEmailResult.skipped) {
        console.warn("[Order:StatusChanged] Email skipped:", statusEmailResult.reason);
      } else {
        console.error("[Order:StatusChanged] Email failed:", statusEmailResult.error?.message);
      }
    }
  }

  res.send(order);
});

/**
 * @swagger
 * /api/v1/orders/{id}:
 *   delete:
 *     summary: Delete an order (admin only)
 *     description: Deletes an order and its related order items. Grouped deliveries can be deleted only after cancellation and after their refund is complete or not required. Requires an admin token (403 otherwise). Optionally notify customer by email using query or body flag.
 *     tags: [Orders]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Order ID
 *       - in: query
 *         name: notifyCustomer
 *         required: false
 *         schema:
 *           type: boolean
 *         description: Send cancellation email to customer when true
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               notifyCustomer:
 *                 type: boolean
 *                 description: Send cancellation email to customer when true
 *               customerEmail:
 *                 type: string
 *                 format: email
 *                 description: Optional fallback recipient email if order/user email is unavailable
 *               customerName:
 *                 type: string
 *                 description: Optional customer name used in email greeting
 *     responses:
 *       200:
 *         description: Order deleted successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: the order is deleted!
 *                 notification:
 *                   type: object
 *                   properties:
 *                     attempted:
 *                       type: boolean
 *                     delivered:
 *                       type: boolean
 *                     skipped:
 *                       type: boolean
 *                     reason:
 *                       type: string
 *                       nullable: true
 *       404:
 *         description: Order not found
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: false
 *                 message:
 *                   type: string
 *                   example: order not found!
 *       409:
 *         description: Grouped delivery has not been cancelled or its refund is not complete
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: false
 *                 message:
 *                   type: string
 *       400:
 *         description: Delete operation failed
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: false
 *                 error:
 *                   type: string
 */
//deleting order
router.delete("/:id", requireAdmin, async (req, res) => {
  const { Order, OrderItem, User } = req.dbModels;

  try {
    const existing = await Order.findById(req.params.id);
    const order = existing?.inventoryManaged || existing?.checkoutGroup
      ? await updateManagedOrder(req.dbModels, req.params.id, {}, { deleting: true })
      : await Order.findByIdAndDelete(req.params.id).exec();

    if (!order) {
      return res
        .status(404)
        .json({ success: false, message: "order not found!" });
    }

    await Promise.all(
      (order.orderItems || []).map((orderItemId) =>
        OrderItem.findByIdAndDelete(orderItemId)
      )
    );

    const skipNotify =
      isTruthy(req.query.skipNotifyCustomer) || isTruthy(req.body?.skipNotifyCustomer);
    const explicitNotifyProvided =
      req.query.notifyCustomer !== undefined || req.body?.notifyCustomer !== undefined;
    const explicitNotifyValue =
      isTruthy(req.query.notifyCustomer) || isTruthy(req.body?.notifyCustomer);
    // A completed delivery isn't a "cancellation" - only send the cancelled/refund email for
    // orders that hadn't finished delivering yet (e.g. still Processing), unless an admin
    // explicitly forces it via notifyCustomer=true.
    const isAlreadyDelivered = String(order.status) === "3" ||
      order.deliveryStatus === "Delivered" || order.fulfillmentStatus === "completed";
    const isAlreadyCancelledGrouped = Boolean(order.checkoutGroup && order.fulfillmentStatus === "cancelled");
    const shouldNotify =
      !skipNotify &&
      !isAlreadyCancelledGrouped &&
      (explicitNotifyProvided ? explicitNotifyValue : !isAlreadyDelivered);

    const notification = {
      attempted: shouldNotify,
      delivered: false,
      skipped: !shouldNotify && (isAlreadyDelivered || isAlreadyCancelledGrouped) && !skipNotify,
      reason: !shouldNotify && !skipNotify
        ? isAlreadyCancelledGrouped ? "already_cancelled" : isAlreadyDelivered ? "already_delivered" : null
        : null,
    };

    if (shouldNotify) {
      const deletedOrderUserId =
        typeof order.user === "object" ? order.user?._id : order.user;
      const orderUser = deletedOrderUserId
        ? await User.findById(deletedOrderUserId).select("name email")
        : null;

      const fallbackEmail = isValidEmail(req.body?.customerEmail)
        ? String(req.body.customerEmail).trim()
        : null;

      const recipientEmail =
        (isValidEmail(orderUser?.email) && String(orderUser.email).trim()) ||
        (isValidEmail(order.customerEmail) && String(order.customerEmail).trim()) ||
        fallbackEmail ||
        null;

      const recipientName =
        orderUser?.name || req.body?.customerName || "Customer";

      if (!recipientEmail) {
        notification.skipped = true;
        notification.reason = "missing_recipient_email";
      } else {
        const emailResult = await sendMailSafe(
          {
            to: recipientEmail,
            subject: `Order #${order._id} cancellation notice`,
            text: `Hello ${recipientName},\n\nYour order #${order._id} has been cancelled and deleted by our admin team.
            \n\nRefunds, if applicable, will be processed automatically.
            \n\nOrder Date: ${new Date(order.dateOrdered || Date.now()).toLocaleString()}\nTotal Amount: ${Number(order.totalPrice || 0)}
            \n\nIf you have any questions, contact us at ${"girmahalie2026@gmail.com"}.\n\nBest regards,\nE-Shopping Team`,
          },
          "order_deleted"
        );

        if (emailResult.ok) {
          notification.delivered = true;
        } else if (emailResult.skipped) {
          notification.skipped = true;
          notification.reason = emailResult.reason || "email_skipped";
        } else {
          notification.reason = emailResult.error?.message || "email_failed";
        }
      }
    }

    return res.status(200).json({
      success: true,
      message: "the order is deleted!",
      notification,
    });
  } catch (err) {
    return res.status(err?.status || 400).json(err?.status
      ? { success: false, message: err?.message || String(err) }
      : { success: false, error: err?.message || String(err) });
  }
});

/**
 * @swagger
 * /api/v1/orders/get/totalsales:
 *   get:
 *     summary: Get total sales amount
 *     tags: [Orders]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Total sales retrieved
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 totalsales:
 *                   type: number
 *       400:
 *         description: Failed to generate sales report
 */
//sum of the totral sales
router.get("/get/totalsales", async (req, res) => {
  const { Order } = req.dbModels;
  const totalSales = await Order.aggregate([
    { $group: { _id: null, totalsales: { $sum: "$totalPrice" } } },
  ]);

  if (!totalSales) {
    return res.status(400).send("the order sales cannot be generated!");
  }

  res.send({ totalsales: totalSales.pop().totalsales });
});

/**
 * @swagger
 * /api/v1/orders/get/count:
 *   get:
 *     summary: Get total order count
 *     tags: [Orders]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Order count retrieved
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 orderCount:
 *                   type: number
 *       500:
 *         description: Failed to retrieve count
 */
//count of the orders
router.get(`/get/count`, async (req, res) => {
  const { Order } = req.dbModels;
  const orderCount = await Order.countDocuments({}); //counting all orders

  if (!orderCount) {
    return res.status(500).json({ success: false });
  }

  res.send({
    orderCount: orderCount,
  });
});

/**
 * @swagger
 * /api/v1/orders/get/userorders/{userid}:
 *   get:
 *     summary: Get order history for a specific user
 *     tags: [Orders]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: userid
 *         required: true
 *         schema:
 *           type: string
 *         description: User ID
 *     responses:
 *       200:
 *         description: User order history retrieved
 *       500:
 *         description: Failed to retrieve orders
 */
//User orders history
router.get(`/get/userorders/:userid`, async (req, res) => {
  if (!req.auth?.isAdmin && String(req.auth?.userId || "") !== String(req.params.userid)) {
    return res.status(403).json({ success: false, message: "You can only view your own orders." });
  }
  const { Order } = req.dbModels;
  const userOrderList = await Order.find({
    $or: [{ user: req.params.userid }, { customer: req.params.userid }],
  })
    .populate("user", "name email phone")
    .populate("customer", "name email phone")
    .populate("store", "name address location")
    .populate("driver", "name isAvailable vehicleType location")
    .populate({
      path: "orderItems",
      populate: {
        path: "product",
        select: "name image price",
      },
    })
    .sort({ dateOrdered: -1 }); // sort in descending order

  if (!userOrderList) {
    return res.status(500).json({ success: false });
  }

  res.send(userOrderList); //sending back the user order list to the frontend
});

// Setup Twilio client
//const twilioClient = twilio(process.env.TWILIO_SID, process.env.TWILIO_AUTH_TOKEN);

// router.post("/", async (req, res) => {
//    try {
//     // ...create order logic...
//     const order = await Order.create(req.body);

//     let message = {
//       from: process.env.EMAIL_USER,
//       to: order.user.user, // make sure you populate user email
//       subject: "Thank you for your purchase!",
//       text: `Dear ${order.user.name},\n\nThank you for your order #${order._id}.
//       \n\nWe appreciate your business! \n\nBest regards,\nE-Shopping Team
//       \n\n if you have any questions, contact us at ${process.env.FROM_EMAIL}
//       and/or call us at ${process.env.FROM_PHONE_NUMBER}
//       \n\n we will get back to you as soon as possible!`,
//     }

//     try {
//       // Send email
//       const info = await transporter.sendMail(message)
//       //getting response value in json format
//       res.status(200).json({
//         success: true,
//         message: "Email sent successfully",
//         info,
//         order: order,
//         messageID: info.messageId
//        });
//       console.log("Email sent successfully");
//     } catch (error) {
//       console.error("Error sending email:", error);
//       res.status(500).json({ success: false, message: "Error sending email", error });
//     }

//     // Send SMS
//     // await twilioClient.messages.create({
//     //   body: `Thank you for your order #${order._id}, ${order.user.name}!`,
//     //   from: process.env.TWILIO_PHONE_NUMBER,
//     //   to: order.user.phone, // must be in E.164 format, e.g. "+15555555555"
//     // });

//     res.status(201).json(order);
//   } catch (err) {
//     res.status(500).json({ error: err.message });
//   }

// });

module.exports = router;
