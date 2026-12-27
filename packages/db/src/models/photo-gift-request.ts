/**
 * PhotoGiftRequest = one "Snap a Gift" request: a present a child asked for by BARCODE or by a LINK the parent approved
 * (docs/plans/snap-simple.md), and Spirit of Santa's elves (admins) now look for it. Rows from before 2026-12-26 came
 * from a photo an AI named, which is why the product words still live in `ai`. Written ONLY by @repo/families/photo-gifts (S4)
 * and the admin queue (S5).
 *
 * PRIVACY (COPPA, owner 2026-12-05):
 *  - The PHOTO IS NEVER STORED (not here, not in Blob, not in logs). Only the AI's answer, after OUR Zod check, is kept:
 *    enums + a length-capped brand / product name / visible model numbers. No raw AI response, no image hash, no EXIF.
 *  - A request whose photo showed a person or personal text is never created at all (the snap is refused).
 *  - Closed requests (rejected / expired / cancelled) carry `purgeAt` = closedAt + PHOTO_GIFT_RETENTION_DAYS: the TTL
 *    index deletes them. S7: an ADDED request gets purgeAt = the day its gift was sent to the family (or left the list)
 *    + PHOTO_GIFT_RETENTION_DAYS, set by the daily clean-up (@repo/families/photo-gift-cleanup), which also deletes
 *    rows past their purgeAt itself (backup for the TTL index). Erasing a child deletes its requests at once.
 *  - The child NEVER sees `ai.*` text: child tiles use fixed copy. Only the parent and the admin see it.
 *
 * `listing` is filled by the admin in S5 (retailer, link, admin-confirmed prices). The AI never sets a price.
 * S5 life cycle (@repo/families/photo-gift-admin; every change a compare-and-set on the old status + an audit row):
 * Approve, exact match → ready_needs_magic → auto-add → added. Approve, close match → pending_parent → parent's Yes →
 * ready_needs_magic → add. Reject / parent's No / over the parent's max → rejected. Waited too long, or the season
 * froze → expired. ready_needs_magic is retried by the daily job until backed Christmas Magic covers it.
 */
// Default import: mongoose is CommonJS, so named runtime imports fail under plain Node ESM.
import mongoose, { type InferSchemaType, type Model } from "mongoose";
const { Schema, model, models } = mongoose;
import {
  PHOTO_AI_AGE_GRADES,
  PHOTO_AI_BLOCKED,
  PHOTO_AI_BRAND_MAX,
  PHOTO_AI_CATEGORIES,
  PHOTO_AI_CONFIDENCE,
  PHOTO_AI_IDENTIFIER_RE,
  PHOTO_AI_IDENTIFIERS_MAX,
  PHOTO_AI_NAME_MAX,
  PHOTO_AI_UPC_RE,
  PHOTO_GIFT_STATUSES,
  RETAILER_IDS,
  isRetailerProductUrl,
} from "@repo/lib/photo-gifts";
import { cleanPageUrl } from "@repo/lib/page-requests";
import { centsField, objectId, seasonYearField } from "./_shared.ts";

export { PHOTO_GIFT_STATUSES };

/** The AI's answer we keep (all checked again by our own Zod mirror before it gets here). */
const aiSchema = new Schema(
  {
    category: { type: String, enum: PHOTO_AI_CATEGORIES, required: true },
    /** The product was photographed on a screen (TV, tablet, phone): admin context only. */
    screenPhoto: { type: Boolean, required: true },
    brand: { type: String, trim: true, maxlength: PHOTO_AI_BRAND_MAX, default: "" },
    productName: { type: String, trim: true, maxlength: PHOTO_AI_NAME_MAX, required: true },
    visibleIdentifiers: {
      type: [{ type: String, match: PHOTO_AI_IDENTIFIER_RE }],
      default: [],
      validate: { validator: (v: unknown[]) => v.length <= PHOTO_AI_IDENTIFIERS_MAX, message: "too many identifiers" },
    },
    /** The AI's "may not be allowed as a present" note (2026-12-26). Admin warning only: the admin decides. */
    flag: { type: String, enum: PHOTO_AI_BLOCKED.filter((b) => b !== "none") },
    /** Barcode first (2026-12-25): the checked UPC-A / EAN-13 number read from the picture, if any. No index. */
    upc: { type: String, match: PHOTO_AI_UPC_RE },
    /**
     * What the barcode database (UPCitemdb) says this number is. THIRD-PARTY text, cleaned and cut by lookupUpc;
     * an admin-only hint. upcCheckedAt = we asked (found or not), so the same number is not asked twice.
     */
    upcTitle: { type: String, trim: true, maxlength: PHOTO_AI_NAME_MAX },
    upcBrand: { type: String, trim: true, maxlength: PHOTO_AI_BRAND_MAX },
    upcCheckedAt: Date,
    ageGrade: { type: String, enum: PHOTO_AI_AGE_GRADES, required: true },
    confidence: { type: String, enum: PHOTO_AI_CONFIDENCE, required: true },
    /** Which model answered (a refusal fallback may have run). Letters, digits, dots and dashes only. */
    model: { type: String, maxlength: 60, match: /^[a-z0-9.-]+$/ },
  },
  { _id: false },
);

/** S5 placeholder: what the admin confirmed. Every price is admin-entered and computed on the SERVER. */
const listingSchema = new Schema(
  {
    retailer: { type: String, enum: RETAILER_IDS },
    /** Admin-only (select: false); re-checked against the allowlist on save. */
    url: { type: String, maxlength: 500, select: false, validate: { validator: (v: unknown) => v == null || isRetailerProductUrl(v), message: "not an allowed retailer link" } },
    listPriceCents: centsField(false),
    taxShipCents: centsField(false),
    bufferBps: { type: Number, min: 0, max: 10_000 },
    priceCents: { ...centsField(false), min: 1 },
    exactMatch: Boolean,
    /** S5: the admin's "Share as a Kids' favorite" tick (default on). Only STORED here; S6 builds the listing. */
    shareFavorite: Boolean,
    displayName: { type: String, trim: true, maxlength: 120 },
    displayNameEs: { type: String, trim: true, maxlength: 120 },
    imagePathname: { type: String, maxlength: 200 },
    capturedAt: Date,
    reviewedBy: objectId("User", false),
    /**
     * S5 review (plan §7): the day ("YYYY-MM-DD", season zone) the approving admin checked CPSC recalls. The other two
     * attestations (age-suitable, not a blocked category) are required to approve at all, so they are not stored.
     */
    recallCheckedOn: { type: String, match: /^\d{4}-\d{2}-\d{2}$/ },
  },
  { _id: false },
);

/**
 * The saved store search (owner 2026-12-26: the admin only confirms the store). Filled by @repo/families/photo-gift-admin
 * (by itself right after the snap, or "Search again"). The candidates are AI SUGGESTIONS from the web, each checked
 * against the retailer allowlist; nothing here is a price until an admin confirms it. Holds product facts only.
 */
export const PHOTO_SEARCH_OUTCOMES = ["ok", "limit", "busy", "refused"] as const;
const searchSchema = new Schema(
  {
    /** A search is running since (a claim, so two pages never pay for the same search). Cleared when it ends. */
    startedAt: Date,
    /** When the last search ended, and how. */
    at: Date,
    outcome: { type: String, enum: PHOTO_SEARCH_OUTCOMES },
    candidates: {
      type: [
        new Schema(
          {
            retailer: { type: String, enum: RETAILER_IDS, required: true },
            url: { type: String, maxlength: 500, required: true, validate: { validator: (v: unknown) => isRetailerProductUrl(v), message: "not an allowed retailer link" } },
            title: { type: String, maxlength: 120, required: true },
            priceCents: { ...centsField(false), default: null },
            imageUrl: { type: String, maxlength: 1000, default: null },
            inStock: { type: Boolean, default: null },
          },
          { _id: false },
        ),
      ],
      default: undefined,
      validate: { validator: (v: unknown[] | undefined) => !v || v.length <= 5, message: "too many candidates" },
    },
  },
  { _id: false },
);

const photoGiftRequestSchema = new Schema(
  {
    familyId: objectId("Family"),
    kidId: objectId("Kid"),
    seasonYear: seasonYearField,
    status: { type: String, enum: PHOTO_GIFT_STATUSES, default: "pending_admin", required: true },
    ai: { type: aiSchema, required: true },
    /**
     * The page the child found the present on, when it came as a link and the parent approved (snap-simple.md). A HINT for
     * the admin: any shop, so never opened by our server and never a price we use. What we buy is in `listing`.
     */
    page: {
      type: new Schema(
        {
          url: { type: String, required: true, maxlength: 500, validate: { validator: (v: unknown) => cleanPageUrl(v)?.url === v, message: "link is not in its cleaned form" } },
          host: { type: String, required: true, maxlength: 253 },
          /** Our own stores only: finds the same toy behind another link. */
          productKey: { type: String, maxlength: 520 },
          priceCents: { ...centsField(false), min: 1 },
        },
        { _id: false },
      ),
      default: undefined,
    },
    listing: { type: listingSchema, default: undefined },
    /** Admin-only (select: false): never read by the family app's pages. */
    search: { type: searchSchema, default: undefined, select: false },
    /** S5: fixed reason enum when the elves can't get it (the child sees nothing; the parent gets a short note). */
    rejectReason: { type: String, maxlength: 40, match: /^[a-z_]+$/ },
    itemId: objectId("Item", false),
    wishListItemId: objectId("WishListItem", false),
    /** When it left the open statuses. */
    closedAt: Date,
    /**
     * TTL: closed requests (rejected / expired / cancelled) = closedAt + PHOTO_GIFT_RETENTION_DAYS; S7: added requests =
     * gift sent (or released) + PHOTO_GIFT_RETENTION_DAYS. Unset = kept (still open, or its gift still on its way).
     */
    purgeAt: Date,
  },
  { timestamps: true, versionKey: false },
);

photoGiftRequestSchema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 }); // privacy: closed requests deleted on time
photoGiftRequestSchema.index({ kidId: 1, seasonYear: 1, status: 1 }); // open-request slots per child
photoGiftRequestSchema.index({ familyId: 1, status: 1, createdAt: -1 }); // parent notes
photoGiftRequestSchema.index({ status: 1, createdAt: 1 }); // admin queue (S5), oldest first
photoGiftRequestSchema.index({ status: 1, closedAt: 1 }); // S5: the parents' daily email ("we couldn't get this one")

export type PhotoGiftRequestDoc = InferSchemaType<typeof photoGiftRequestSchema>;
export const PhotoGiftRequest = (models.PhotoGiftRequest ?? model("PhotoGiftRequest", photoGiftRequestSchema)) as Model<PhotoGiftRequestDoc>;
