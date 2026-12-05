const test = require("node:test");
const assert = require("node:assert/strict");
const management = require("../helpers/account-management");
const financeRouter = require("../routers/finance");
const mongoose = require("mongoose");
const { accountAuditSchema } = require("../models/account-audit");

function fixture(kind = "store") {
  const saved = { _id: "account", approvalStatus: "pending", isCompanyOwned: false,
    payoutsEnabled: false, isSuspended: false, financeVersion: 0, owner: "owner", user: "owner" };
  const events = [];
  let auditFailure = false;
  const model = {
    db: { async transaction(fn) {
      const original = structuredClone(saved);
      const count = events.length;
      try { return await fn({}); }
      catch (error) { Object.assign(saved, original); events.splice(count); throw error; }
    } },
    findById: () => ({ session: async () => ({ ...saved, async save() {
      Object.assign(saved, Object.fromEntries(Object.entries(this).filter(([, value]) => typeof value !== "function")));
    } }) }),
  };
  const models = {
    Store: model, Driver: model, User: { updateOne: async () => {} },
    AccountAudit: { create: async (entries) => {
      if (auditFailure) throw new Error("audit unavailable");
      events.push(...structuredClone(entries));
    } },
  };
  return { kind, saved, events, models, failAudit() { auditFailure = true; } };
}

test("rejection requires an admin-only reason and records actor and state", async () => {
  const f = fixture();
  await assert.rejects(management.change(f.models, f.kind, "account", "admin", "deny", { reason: "  " }), /reason/);
  assert.equal(f.saved.approvalStatus, "pending");
  await management.change(f.models, f.kind, "account", "admin", "deny", { reason: "  Missing documents  " });
  assert.equal(f.saved.approvalStatus, "denied");
  assert.equal(f.saved.reason, undefined);
  assert.equal(f.events[0].reason, "Missing documents");
  assert.equal(f.events[0].actor, "admin");
  assert.equal(f.events[0].before.approvalStatus, "pending");
  assert.equal(f.events[0].after.approvalStatus, "denied");
});

test("suspension, reactivation and ownership settings produce atomic audit history", async () => {
  const f = fixture();
  await management.change(f.models, f.kind, "account", "admin", "suspend", { reason: "Review" });
  assert.equal(f.saved.isSuspended, true);
  await management.change(f.models, f.kind, "account", "admin", "reinstate");
  assert.equal(f.saved.isSuspended, false);
  await management.change(f.models, f.kind, "account", "admin", "settings",
    { isCompanyOwned: true, payoutsEnabled: true, financeFees: {} });
  assert.equal(f.events[2].before.isCompanyOwned, false);
  assert.equal(f.events[2].after.isCompanyOwned, true);
  assert.equal(f.events[2].after.payoutsEnabled, true);
  f.failAudit();
  await assert.rejects(management.change(f.models, f.kind, "account", "admin", "suspend", { reason: "Another review" }), /audit unavailable/);
  assert.equal(f.saved.isSuspended, false);
  assert.equal(f.events.length, 3);
});

test("driver reactivation does not approve an unapproved or deposit-blocked account", async () => {
  const f = fixture("driver");
  f.saved.isSuspended = true;
  await management.change(f.models, f.kind, "account", "admin", "reinstate");
  assert.equal(f.saved.approvalStatus, "pending");
  assert.equal(f.saved.isAvailable, false);
  f.saved.approvalStatus = "approved";
  f.saved.depositBlocked = true;
  await management.change(f.models, f.kind, "account", "admin", "reinstate");
  assert.equal(f.saved.isAvailable, false);
});

test("account access and audit routes require admin privileges", () => {
  for (const [path, method] of [["/accounts/:kind/:accountId/audit", "get"], ["/accounts/:kind/:accountId/access", "put"]]) {
    const route = financeRouter.stack.find((entry) => entry.route?.path === path && entry.route.methods[method]).route;
    let status;
    const res = { status(value) { status = value; return this; }, json(value) { return value; } };
    route.stack[0].handle({ auth: { userId: "user", isAdmin: false } }, res, () => { throw new Error("Unauthorized access"); });
    assert.equal(status, 403);
  }
});

test("audit records retain an empty initial snapshot", () => {
  const Model = mongoose.model("AccountAuditTest", accountAuditSchema);
  const event = new Model({ kind: "store", account: new mongoose.Types.ObjectId(), actor: new mongoose.Types.ObjectId(),
    action: "create", before: {}, after: { approvalStatus: "approved" } });
  assert.equal(event.validateSync(), undefined);
  assert.deepEqual(event.toObject().before, {});
});
