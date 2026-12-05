const mongoose = require("mongoose");

const storeSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true,
  },
  address: {
    type: String,
    required: true,
    trim: true,
  },
  owner: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    default: null,
  },
  approvalStatus: {
    type: String,
    enum: ["pending", "approved", "denied"],
    default: "pending",
  },
  approvedAt: Date,
  approvedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
  },
  phone: { type: String, default: "" },
  email: { type: String, default: "" },
  category: { type: String, default: "" },
  city: { type: String, default: "" },
  country: { type: String, default: "" },
  description: { type: String, default: "" },
  logo: { type: String, default: "" },
  parentStore: { type: mongoose.Schema.Types.ObjectId, ref: "Store", default: null },
  inventoryVersion: { type: Number, default: 0 },
  bankAccount: { type: String, default: "" },
  openHour: { type: String, default: "" },
  closeHour: { type: String, default: "" },
  isVerified: { type: Boolean, default: false },
  isOpen: { type: Boolean, default: true },
  isSuspended: { type: Boolean, default: false },
  suspensionReason: { type: String, default: "", select: false },
  suspendedAt: { type: Date, default: null },
  suspendedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  // true for company-run fulfillment locations created directly by an admin (not a partner-owned store).
  isCompanyOwned: { type: Boolean, default: false },
  financeFees: { type: mongoose.Schema.Types.Mixed, default: {} },
  walletBalance: { type: Number, default: 0 },
  depositPolicy: { type: mongoose.Schema.Types.Mixed, default: { enabled: false, lowBalance: 50, minimumBalance: 0 } },
  depositBlocked: { type: Boolean, default: false },
  depositNotice: { type: String, default: "" },
  payoutsEnabled: { type: Boolean, default: false },
  financeVersion: { type: Number, default: 0 },
  location: {
    type: {
      type: String,
      enum: ["Point"],
      default: "Point",
    },
    coordinates: {
      type: [Number],
      default: [0, 0],
      validate: {
        validator: function (value) {
          return Array.isArray(value) && value.length === 2;
        },
        message: "location.coordinates must be [longitude, latitude]",
      },
    },
  },
});

storeSchema.index({ location: "2dsphere" });

storeSchema.virtual("id").get(function () {
  return this._id.toHexString();
});

storeSchema.set("toJSON", {
  virtuals: true,
});

exports.Store = mongoose.model("Store", storeSchema);
exports.storeSchema = storeSchema;