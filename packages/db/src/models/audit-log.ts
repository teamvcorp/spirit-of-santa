/**
 * AuditLog = append-only record of privileged actions (admin approves/rejects/suspends a
 * store, changes a discount, sends an invite; later: point adjustments, refunds review...).
 *
 * Why: these actions change money and access. An audit trail answers "who did this, when,
 * and what changed?" for support, disputes and security reviews, and deters misuse.
 * Like the ledger, it's append-only through Mongoose (updates/deletes throw). For real
 * immutability the Atlas app user should only have find/insert on this collection (same
 * TODO as transactions in docs/CODEMAP.md).
 *
 * Never store secrets, passwords, tokens or full personal data in `details`: ids, statuses
 * and the specific fields that changed are enough.
 */
// Default import: mongoose is CommonJS, so named runtime imports fail under plain Node ESM.
import mongoose, { type InferSchemaType, type Model } from "mongoose";
const { Schema, model, models } = mongoose;
import { objectId } from "./_shared.ts";

export const AUDIT_ACTIONS = [
  "wish.ship",
  "wish.receive",
  "wish.deliver",
  "wish.substitute",
  "wish.order_online",
  "photo_gift.optin",
  "photo_gift.optout",
  "photo_gift.max_price",
  "photo_gift.submit",
  // The barcode match (docs/plans/upc-match.md Part B; @repo/families/snap-match): a child's snapped barcode matched an
  // Elf Shop item and that toy went on the wish list as an ordinary Kids' favorite (no request row). Target = the kid.
  // Details = ids, enums and booleans only (outcome, itemId, wishListItemId, seasonYear, mode, barcode,
  // waitingForPrice), NEVER the barcode number or the AI's words.
  "photo_gift.match",
  "photo_gift.ai_reject",
  "photo_gift.find",
  "photo_gift.approve",
  "photo_gift.reject",
  "photo_gift.add",
  "photo_gift.expire",
  "photo_gift.parent_confirm",
  "photo_gift.purge", // S7 clean-up job (system): an old request deleted / a seller picture nobody uses deleted
  "shop.add",
  "shop.find",
  "shop.share",
  "shop.reprice",
  "shop.recheck",
  "shop.edit", // an admin changed an Elf Shop item's name or age (which fields, never the words)
  "shop.picture", // an admin added / changed an Elf Shop item's picture (never the link)
  "shop.offer", // soft prices: an admin added / removed a retailer offer (cents + retailer, never the link)
  "shop.barcode", // an admin set / cleared an Elf Shop item's barcode, or the Jan 1 copy carried one onto an already-listed item (op + via + request id; NEVER the number itself)
  "shop.review", // soft prices: an admin accepted / kept the price of an item flagged beyond the automatic limit
  "shop.list_import", // an admin uploaded a toy list into "Toys to check" (counts only)
  "shop.carry_over", // Jan 1 (system): last season's public Elf Shop items copied into the new season (counts only)
  "payout.record",
  "family.notify_prefs",
  "family.address_update",
  "family.address_delete",
  "family.address_view",
  "store.approve",
  "store.reject",
  "store.suspend",
  "store.reinstate",
  "store.discount",
  "store.invite",
  "store.invite_accepted",
  "store.invite_resent",
  "store.invite_cancelled",
  "store.invite_declined",
  "store.profile_update",
  "store.photo_add",
  "store.photo_remove",
  "store.logo_set",
  "store.logo_remove",
  "store.fee_set",
  "store.fee_cleared",
  "store.fee_paid",
  "store.fee_waived",
  "rep.invite",
  "rep.accept",
  "rep.remove",
  "item.create",
  "item.update",
  "item.price",
  "item.archive",
  "item.restore",
  "item.hide",
  "item.unhide",
  "user.mfa_enable",
  "user.mfa_reset",
  "user.mfa_recovery_used",
  "user.mfa_locked",
  "user.suspend",
  "user.reinstate",
  "user.unlock",
  "user.sign_out_all",
  "season.dates",
  "season.store_window",
  "season.force_freeze",
  "season.reset_run",
  "season.reset_attention_cleared",
  "deed_type.create",
  "deed_type.update",
  "deed_type.activate",
  "deed_type.deactivate",
  "deed_type.reorder",
  "deed_type.seed",
  "kid.add",
  "kid.update",
  "kid.delete",
  "family.delete",
  "family.delete_requested",
  "family.delete_finalized",
  "ledger.backfill_spend",
  "family.pin_set",
  "family.alias",
  "family.gift_wrap", // the parent switched gift wrapping on / off for the family (on/off + counts only)
  "family.alias_review",
  "kid.vote",
  "kid.donation_link_reset",
  /** Deed helpers H4: the parent switched "strangers may ask this child for a good deed" on or off (details: { on }). */
  "kid.public_asks",
  "kid.register_promo",
  "deed.create",
  "deed.text_review",
  // Good-deed helpers + public requests (docs/plans/deed-helpers.md). Ids + statuses only: never `where` or contacts.
  "deed_offer.create",
  "deed_offer.confirm_email",
  "deed_offer.decide",
  "deed_offer.done",
  "deed_offer.expire",
  /** H2: an open offer closed because its helper was switched off (by the parent, or the helper stepped down). */
  "deed_offer.cancel",
  "helper.invite",
  "helper.accept",
  "helper.off",
  /** H2: switched back on (new personal link, or a new invite if they never accepted). */
  "helper.on",
  /** H2: the parent changed which children a helper may post for. */
  "helper.kids",
  /** H5 privacy: a helper switched off for FAMILY_HELPER_PURGE_DAYS was deleted by the daily job (details: days only). */
  "helper.purge",
  /**
   * Good-deed reminders (owner 2026-12-21): a parent turned reminders on for a phone / changed its children
   * (details: kids count, kind, moved = the browser was saved by another family before) or removed it. Never the
   * endpoint or keys.
   */
  "push_device.add",
  "push_device.remove",
  // "Request from Santa" (docs/plans/browser-extension.md). Ids and statuses only: never the link, title or code.
  "page_request.submit",
  "page_request.approve",
  "page_request.decline",
  "page_request.expire",
  // A parent linked / unlinked a browser (the add-on). details: kids count, by. Never the code or a key.
  "extension.link",
  "extension.unlink",
  "settings.update",
  "donations.split",
  /**
   * An admin decided on a community gift held for a check (admin /donations; @repo/payments/donation-review):
   * details = { choice, from: { fulfilment, seasonYear, designation }, to: {...}, moved, receipt }. Ids/states only.
   */
  "donation.review",
  /**
   * An admin pressed "Retry failed receipts" (admin /donations; @repo/payments/receipts retryFailedReceipts). A bulk
   * action: target = the admin's own user id; details = { requeued, lookups } (counts only, never donor data).
   */
  "donation.receipts_retry",
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

const auditLogSchema = new Schema(
  {
    /** Who did it. Absent = the system (e.g. the daily job deleting addresses no gift needs). */
    actorUserId: objectId("User", false),
    action: { type: String, enum: AUDIT_ACTIONS, required: true },
    targetType: { type: String, enum: ["store", "user", "item", "season", "deed_type", "kid", "family", "deed", "settings", "donation_split", "wish_list_item", "photo_gift_request", "deed_offer", "family_helper", "payment", "push_device", "page_request", "extension_device"], required: true },
    targetId: { type: Schema.Types.ObjectId, required: true },
    /** Small JSON of what changed, e.g. { from: "pending", to: "approved", discountBps: 2000 }. */
    details: { type: Schema.Types.Mixed },
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
);

auditLogSchema.index({ targetType: 1, targetId: 1, createdAt: -1 });
auditLogSchema.index({ actorUserId: 1, createdAt: -1 });
auditLogSchema.index({ createdAt: -1 }); // admin dashboard "recent activity"

const appendOnly = () => {
  throw new Error("Audit log entries are append-only");
};
auditLogSchema.pre("save", function () {
  if (!this.isNew) appendOnly();
});
for (const op of [
  "updateOne",
  "updateMany",
  "findOneAndUpdate",
  "findOneAndReplace",
  "replaceOne",
  "deleteOne",
  "deleteMany",
  "findOneAndDelete",
] as const) {
  auditLogSchema.pre(op, appendOnly);
}
auditLogSchema.pre("bulkWrite", appendOnly);

export type AuditLogDoc = InferSchemaType<typeof auditLogSchema>;
export const AuditLog = (models.AuditLog ?? model("AuditLog", auditLogSchema)) as Model<AuditLogDoc>;
