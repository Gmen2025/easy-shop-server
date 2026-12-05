const mongoose = require("mongoose");

const accountAuditSchema = new mongoose.Schema({
  kind: { type: String, enum: ["store", "driver"], required: true, immutable: true },
  account: { type: mongoose.Schema.Types.ObjectId, required: true, immutable: true },
  actor: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, immutable: true },
  action: { type: String, required: true, immutable: true },
  reason: { type: String, default: "", immutable: true },
  before: { type: mongoose.Schema.Types.Mixed, required: true, immutable: true },
  after: { type: mongoose.Schema.Types.Mixed, required: true, immutable: true },
  createdAt: { type: Date, default: Date.now, immutable: true },
}, { minimize: false });

accountAuditSchema.index({ kind: 1, account: 1, createdAt: -1, _id: -1 });
exports.accountAuditSchema = accountAuditSchema;
