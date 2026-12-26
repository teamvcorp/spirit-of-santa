/**
 * PageRequest = a product a CHILD asked for from a web page (browser extension or "Paste a link"), waiting for the
 * parent (docs/plans/browser-extension.md).
 *
 * Why its own collection and not a status on PhotoGiftRequest? The admin queue, the wish-list slot count and the daily
 * jobs all read PhotoGiftRequest. Keeping unapproved requests out of it means none of them can show, count or act on
 * something a parent hasn't approved, even if a new query forgets a filter.
 *
 * PRIVACY (COPPA): only the cleaned link, title, price, barcode and (approved retailers) picture link are kept, never
 * page contents, history or an IP address. Unanswered requests expire (PAGE_REQUEST_WAITING_DAYS) and every closed one
 * is deleted PAGE_REQUEST_RETENTION_DAYS later (`purgeAt`, TTL index + the daily job).
 * All values must come from cleanPageProduct (@repo/lib/page-requests); the checks here are the second line.
 */
// Default import: mongoose is CommonJS, so named runtime imports fail under plain Node ESM.
import mongoose, { type InferSchemaType, type Model } from "mongoose";
const { Schema, model, models } = mongoose;
import { cleanPageUrl, PAGE_REQUEST_SOURCES, PAGE_REQUEST_STATUSES } from "@repo/lib/page-requests";
import { IMAGE_URL_MAX, isRetailerImageUrl, PHOTO_AI_UPC_RE, PHOTO_GIFT_RETAILERS, PHOTO_GIFT_TITLE_MAX, PRODUCT_URL_MAX } from "@repo/lib/photo-gifts";
import { centsField, objectId, seasonYearField } from "./_shared.ts";

export { PAGE_REQUEST_SOURCES, PAGE_REQUEST_STATUSES };

const pageSchema = new Schema(
  {
    url: { type: String, required: true, maxlength: PRODUCT_URL_MAX, validate: { validator: (v: unknown) => cleanPageUrl(v)?.url === v, message: "link is not in its cleaned form" } },
    host: { type: String, required: true, maxlength: 253 },
    productKey: { type: String, maxlength: PRODUCT_URL_MAX + 20 },
    title: { type: String, trim: true, maxlength: PHOTO_GIFT_TITLE_MAX, default: "" },
    /** What the PAGE said. A hint, never a price we use. */
    priceCents: { ...centsField(false), min: 1 },
    upc: { type: String, match: PHOTO_AI_UPC_RE },
    imageUrl: { type: String, maxlength: IMAGE_URL_MAX, validate: { validator: (v: unknown) => v == null || PHOTO_GIFT_RETAILERS.some((r) => isRetailerImageUrl(v, r.id)), message: "not an allowed picture host" } },
  },
  { _id: false },
);

const pageRequestSchema = new Schema(
  {
    familyId: objectId("Family"),
    kidId: objectId("Kid"),
    seasonYear: seasonYearField,
    source: { type: String, enum: PAGE_REQUEST_SOURCES, required: true },
    /** The linked browser it came from (source "extension" only). */
    deviceId: objectId("ExtensionDevice", false),
    /** One per tap (UUID): with the child it makes a retry return the same request instead of a second one. */
    clientRequestId: { type: String, required: true, match: /^[0-9a-f-]{36}$/i },
    status: { type: String, enum: PAGE_REQUEST_STATUSES, default: "waiting", required: true },
    page: { type: pageSchema, required: true },
    decidedByUserId: objectId("User", false),
    /** The admin-queue request made when the parent approved. */
    photoGiftRequestId: objectId("PhotoGiftRequest", false),
    /** When it left "waiting" (whatever the answer). */
    closedAt: Date,
    /** closedAt + PAGE_REQUEST_RETENTION_DAYS. Unset only while waiting. */
    purgeAt: Date,
  },
  { timestamps: true, versionKey: false },
);

pageRequestSchema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 }); // privacy: closed requests deleted on time
pageRequestSchema.index({ kidId: 1, clientRequestId: 1 }, { unique: true }); // a double tap = one request
pageRequestSchema.index({ familyId: 1, status: 1, createdAt: 1 }); // the parent's queue, oldest first
pageRequestSchema.index({ kidId: 1, status: 1 }); // how many are waiting for this child
pageRequestSchema.index({ status: 1, createdAt: 1 }); // daily expiry

export type PageRequestDoc = InferSchemaType<typeof pageRequestSchema>;
export const PageRequest = (models.PageRequest ?? model("PageRequest", pageRequestSchema)) as Model<PageRequestDoc>;
