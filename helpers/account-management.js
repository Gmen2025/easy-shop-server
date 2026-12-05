const finance = require("./finance");

function snapshot(account) {
  return {
    approvalStatus: account.approvalStatus || "pending",
    isSuspended: Boolean(account.isSuspended),
    isCompanyOwned: Boolean(account.isCompanyOwned),
    payoutsEnabled: Boolean(account.payoutsEnabled),
  };
}

async function change(models, kind, accountId, actor, action, body = {}) {
  if (!["store", "driver"].includes(kind)) throw finance.fail("Invalid account type.");
  if (!actor) throw finance.fail("Admin identity required.", 401);
  if (!["approve", "deny", "recover", "suspend", "reinstate", "settings"].includes(action)) {
    throw finance.fail("Invalid account action.");
  }
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (action === "deny" && (!reason || reason.length > 2000)) {
    throw finance.fail("A rejection reason of up to 2000 characters is required.");
  }
  if (action === "suspend" && (!reason || reason.length > 2000)) {
    throw finance.fail("A suspension reason of up to 2000 characters is required.");
  }
  if (action === "settings") {
    if (typeof body.isCompanyOwned !== "boolean" || typeof body.payoutsEnabled !== "boolean") {
      throw finance.fail("Ownership and payout access must be boolean values.");
    }
    finance.validateFees(body.financeFees, kind);
  }
  const Model = kind === "store" ? models.Store : models.Driver;
  return Model.db.transaction(async (session) => {
    const account = await Model.findById(accountId).session(session);
    if (!account) throw finance.fail("Account not found.", 404);
    const before = snapshot(account);
    if (action === "settings") {
      account.isCompanyOwned = body.isCompanyOwned;
      account.payoutsEnabled = body.payoutsEnabled;
      account.financeFees = body.financeFees;
    } else if (["approve", "deny", "recover"].includes(action)) {
      account.approvalStatus = action === "approve" ? "approved" : action === "deny" ? "denied" : "pending";
      account.approvedAt = action === "approve" ? new Date() : null;
      account.approvedBy = action === "approve" ? actor : null;
      if (kind === "store") {
        account.isVerified = action === "approve";
        if (account.owner) await models.User.updateOne({ _id: account.owner }, {
          $set: { isStoreOwner: true, storeOwnerApprovalStatus: account.approvalStatus },
        }, { session });
      } else {
        account.isAvailable = action === "approve" && !account.isSuspended && !account.depositBlocked;
      }
    } else if (action === "suspend") {
      account.isSuspended = true;
      account.suspensionReason = reason;
      account.suspendedAt = new Date();
      account.suspendedBy = actor;
      if (kind === "driver") { account.autoSuspended = false; account.isAvailable = false; }
    } else {
      account.isSuspended = false;
      account.suspensionReason = "";
      account.suspendedAt = null;
      account.suspendedBy = null;
      if (kind === "driver") {
        account.autoSuspended = false;
        account.lowBalanceNotifiedAt = null;
        account.isAvailable = account.approvalStatus === "approved" && !account.depositBlocked;
      }
    }
    account.financeVersion = (account.financeVersion || 0) + 1;
    await account.save({ session });
    const after = snapshot(account);
    await models.AccountAudit.create([{ kind, account: account._id, actor, action,
      reason: ["deny", "suspend"].includes(action) ? reason : "", before, after }], { session });
    return account;
  });
}

module.exports = { change, snapshot };
