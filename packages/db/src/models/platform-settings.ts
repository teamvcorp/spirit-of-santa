/**
 * PlatformSettings = ONE document (key "platform") of admin-set business settings (Phase 5 slice 2).
 * Read/write only through @repo/payments/settings (admin-only writes, audited "settings.update").
 *
 *  - donationFeeBps: Spirit of Santa's share of community-donation pools, taken off the top at the
 *    Dec 1 split (user decision 2026-11-06). Basis points: 1000 = 10%. NO default on purpose:
 *    the split refuses to run until an admin has chosen it.
 *  - charity: the 501(c)(3) named on tax receipts (The Von Der Becke Academy Corp; Edynsgate is only a project of it). receiptsEnabled stays OFF until the
 *    admin confirms donations are received on the charity's behalf (a receipt is only valid then).
 *  - receiptsFromDay: receipts cover gifts made ON/AFTER this calendar day (Central Time): the day
 *    the charity arrangement took effect. Earlier gifts never get a receipt (review 2026-11-06).
 */
// Default import: mongoose is CommonJS, so named runtime imports fail under plain Node ESM.
import mongoose, { type InferSchemaType, type Model } from "mongoose";
const { Schema, model, models } = mongoose;
import { objectId } from "./_shared.ts";

const isSafeInt = { validator: (v: unknown) => v == null || Number.isSafeInteger(v), message: "{PATH} must be an integer" };

const platformSettingsSchema = new Schema(
  {
    key: { type: String, required: true, unique: true, enum: ["platform"] },
    donationFeeBps: { type: Number, min: 0, max: 3000, validate: isSafeInt },
    charity: {
      legalName: { type: String, trim: true, maxlength: 120 },
      /** US Employer Identification Number, "12-3456789". */
      ein: { type: String, match: /^\d{2}-\d{7}$/ },
      address: { type: String, trim: true, maxlength: 200 },
    },
    receiptsEnabled: { type: Boolean, default: false },
    /** Where stores ship funded gifts (Phase 6 slice 3). Shown in store emails + the Orders page. */
    shippingAddress: { type: String, trim: true, maxlength: 300 },
    receiptsFromDay: { type: String, match: /^\d{4}-\d{2}-\d{2}$/ },
    /**
     * CHRISTMAS MAGIC DONOR badge (founding partners slice 3): a store shows the North Star for a season once its
     * store-linked gifts that season reach this many cents. Admin-set (owner's figure: $50,000); missing = no badge.
     */
    donorBadgeCents: { type: Number, min: 1, validate: isSafeInt },
    /**
     * Snap a Gift KILL SWITCH (S4): off by default. Off = no snap link, no snap page, every snap action refused, no
     * parent opt-in shown. Turn on only after the lawyer signs off (docs/plans/photo-gifts.md). Admin Settings.
     */
    photoGiftsEnabled: { type: Boolean, default: false },
    /**
     * "Request from Santa" (browser extension + pasted links) KILL SWITCH: off by default, separate from Snap a Gift.
     * Owner 2026-12-26: stays off until the lawyer has answered (docs/legal/coppa-notes.md).
     */
    pageRequestsEnabled: { type: Boolean, default: false },
    /**
     * ADDRESS KEY CHECK (owner 2026-12-15): the family site's one-way code for its ADDRESS_ENCRYPTION_KEY
     * (sealKeyFingerprint), written by its daily job. Admin Settings compares it with its own code: different codes =
     * the two projects hold different keys and admin can't read the addresses families saved. Never the key itself.
     * System-written (not an admin setting), so it isn't in the settings form or its audit.
     */
    addressKeyCheck: {
      family: { type: String, match: /^[0-9a-f]{8}$/ },
      at: { type: Date },
    },
    /**
     * ELF SHOP PRICE BUFFER (soft prices, owner 2026-12-25 "we don't have enough margin to pay around"): added on top
     * of the highest validated retailer offer by the ONE pricing function (@repo/lib/soft-price). A percentage (basis
     * points) with a floor in cents. Missing = the defaults in @repo/lib/limits. Bounds are enforced by the settings
     * service (Zod) and again here.
     */
    priceBuffer: {
      bps: { type: Number, min: 0, max: 10_000, validate: isSafeInt },
      minCents: { type: Number, min: 0, max: 100_000, validate: isSafeInt },
    },
    /**
     * GIFT WRAPPING FEE (owner 2026-12-25), in cents per wrapped gift. Missing = the default in @repo/lib/limits
     * (GIFT_WRAP_DEFAULT_CENTS); 0 = wrapping is not offered (the parent's switch is hidden). Read ONLY through
     * @repo/lib/gift-cost giftWrapSetting (bounds). Changing it affects gifts that are not yet fully funded only.
     */
    giftWrapCents: { type: Number, min: 0, max: 100_000, validate: isSafeInt },
    /** MONTHLY ORDER (docs/plans/monthly-order.md): the last period whose order list was emailed. Written by the daily job. */
    orderReminder: {
      period: { type: String, match: /^\d{4}-(\d{2}|final)$/ },
      at: { type: Date },
    },
    updatedByUserId: objectId("User", false),
  },
  { timestamps: true, versionKey: false },
);

export type PlatformSettingsDoc = InferSchemaType<typeof platformSettingsSchema>;
export const PlatformSettings = (models.PlatformSettings ?? model("PlatformSettings", platformSettingsSchema)) as Model<PlatformSettingsDoc>;
