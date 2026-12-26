/**
 * ShopCandidate = one toy on the admin's private "Toys to check" list (docs/plans/toy-list.md). NOT a gift: families
 * never see this collection. An admin checks a toy and @repo/families/shop-candidates puts it in the Elf Shop through
 * the same door as every other item (addToShop).
 *
 * `_id` = the product key ("walmart:/ip/123"), so the database itself guarantees one row per product: `_id` is always
 * unique, with no extra index to build on production.
 */
// Default import: mongoose is CommonJS, so named runtime imports fail under plain Node ESM.
import mongoose, { type InferSchemaType, type Model } from "mongoose";
const { Schema, model, models } = mongoose;
import { IMAGE_URL_MAX, isRetailerImageUrl, isRetailerProductUrl, PHOTO_AI_AGE_GRADES, PRODUCT_URL_MAX, RETAILER_IDS } from "@repo/lib/photo-gifts";
import { TOY_KEY_MAX, TOY_NAME_MAX, TOY_TEXT_MAX } from "@repo/lib/toy-list";
import { objectId } from "./_shared.ts";

/** new = waiting for an admin; added = in the Elf Shop (itemId); skipped = "Set aside". */
export const SHOP_CANDIDATE_STATUSES = ["new", "added", "skipped"] as const;
export type ShopCandidateStatus = (typeof SHOP_CANDIDATE_STATUSES)[number];

const text = { type: String, default: "", maxlength: TOY_TEXT_MAX };
const cents = { type: Number, min: 1, validate: { validator: (v: unknown) => v == null || Number.isSafeInteger(v), message: "whole cents only" } };

const shopCandidateSchema = new Schema(
  {
    _id: { type: String, required: true, maxlength: TOY_KEY_MAX },
    status: { type: String, enum: SHOP_CANDIDATE_STATUSES, required: true, default: "new" },
    retailer: { type: String, enum: RETAILER_IDS, required: true },
    name: { type: String, required: true, maxlength: TOY_NAME_MAX },
    brand: text,
    ageText: text,
    ageGrade: { type: String, enum: PHOTO_AI_AGE_GRADES, required: true },
    priceCents: cents,
    regularCents: cents,
    availability: text,
    soldBy: text,
    thirdParty: { type: Boolean, default: false },
    // Rendered as a link on an admin page: only ever a store's own website (no "javascript:", no look-alike host).
    productUrl: { type: String, maxlength: PRODUCT_URL_MAX, validate: { validator: (v: unknown) => v == null || isRetailerProductUrl(v), message: "not a store link" } },
    imageUrl: { type: String, maxlength: IMAGE_URL_MAX, validate: { validator: (v: unknown) => v == null || RETAILER_IDS.some((r) => isRetailerImageUrl(v, r)), message: "not a store picture" } },
    outlook: text,
    trend: text,
    notes: text,
    checkedOn: { type: String, default: "", maxlength: 10 },
    /** Order in the file, so the page keeps the owner's order. */
    position: { type: Number, default: 0 },
    itemId: objectId("Item", false),
    /** Who added it or set it aside. */
    decidedBy: objectId("User", false),
    decidedAt: Date,
  },
  { timestamps: true, versionKey: false },
);

export type ShopCandidateDoc = InferSchemaType<typeof shopCandidateSchema>;
export const ShopCandidate = (models.ShopCandidate ?? model("ShopCandidate", shopCandidateSchema)) as Model<ShopCandidateDoc>;
