/**
 * Item = a product a store lists for one season.
 * Limits enforced by the server action, not here (they need a count/date check):
 *   STORE_ITEM_LIMIT (50) per store per season; edits only while the store item window is open
 *   (getSeasonState() in @repo/stores/season: it includes the admin's open/closed switch).
 */
// Default import: mongoose is CommonJS, so named runtime imports fail under plain Node ESM.
import mongoose, { type InferSchemaType, type Model } from "mongoose";
const { Schema, model, models } = mongoose;
import {
  centsField,
  imageSchema,
  objectId,
  seasonYearField,
} from "./_shared.ts";
import { isRetailerId, isRetailerProductUrl, PRODUCT_URL_MAX, RETAILER_IDS } from "@repo/lib/photo-gifts";

/**
 * draft    = created by a rep, waiting for the owner to set a price (not shown to families).
 * active   = priced and listed (families see it once the store is approved).
 * archived = removed from the list; kept for history and doesn't count toward the 50.
 */
/** hidden = an ADMIN took it off the family site (owner 2026-11-07: "hide item"); only an admin can show it again. */
export const ITEM_STATUSES = ["draft", "active", "archived", "hidden"] as const;

const itemSchema = new Schema(
  {
    storeId: objectId("Store"),
    seasonYear: seasonYearField,
    name: { type: String, required: true, trim: true, maxlength: 120 },
    description: { type: String, trim: true, maxlength: 1000 },
    category: { type: String, trim: true, maxlength: 60 },
    photo: imageSchema,

    /** Retail price. Its point cost is the same number in centipoints. */
    priceCents: {
      ...centsField(false),
      min: 1,
      // A price is required unless the item is a rep's draft awaiting the owner's price.
      required: [
        function (this: { status?: string }) {
          return this.status !== "draft";
        },
        "priceCents is required unless the item is a draft",
      ],
    },
    /** What Spirit of Santa pays the store (after the agreed discount). Must be <= price. */
    payoutCents: {
      ...centsField(false),
      validate: {
        validator(this: { priceCents?: number }, v: number | null | undefined) {
          // `this` is the document on save(); for update validators set via the service.
          return v == null || this.priceCents == null || v <= this.priceCents;
        },
        message: "payoutCents cannot exceed priceCents",
      },
    },
    inventory: { type: Number, default: 0, min: 0 },
    /** Why an admin hid this item (shown to the store), when, and by whom (status "hidden"). */
    hiddenReason: { type: String, trim: true, maxlength: 500 },
    hiddenAt: { type: Date },
    hiddenByAdminId: objectId("User", false),
    /** Replacement link (owner 2026-11-07): a hidden item may get ONE replacement, added even outside Jan 1 – Mar 31. */
    replacedByItemId: objectId("Item", false),
    replacesItemId: objectId("Item", false),
    /** Set on the Jan 1 copy of last season's item (@repo/stores/catalog-rollover): the source item. Unique = idempotent copy. */
    copiedFromItemId: objectId("Item", false),

    /**
     * SNAP A GIFT (S1, docs/plans/photo-gifts.md). Only ever set on items of the HOUSE store (kind "platform"); the
     * admin path that creates them (S5) is the one writer.
     * privateForKidId = this item was made for ONE child's photo gift. It is visible ONLY on that child's own gift
     *   pages (giftDetail with forKidId); it never shows in browse, search, categories or any other child's pages
     *   (privateItemVisibleTo in @repo/lib/store). Unset = an ordinary listing.
     * photoRequestId = the PhotoGiftRequest it came from (S4/S5).
     * nameEs = optional Spanish display name (partner items are typed once, by the store, in its own language; the
     *   house store's names are typed by our admins, who can give both).
     */
    privateForKidId: objectId("Kid", false),
    photoRequestId: objectId("PhotoGiftRequest", false),
    nameEs: { type: String, trim: true, maxlength: 120 },
    /**
     * S3 (buying online): where Spirit of Santa buys a HOUSE-store item. Admin-only (shown on /fulfilment "To buy
     * online", never to families). `retailer` = one of the owner's allowlisted first-party retailers; `productUrl` must be
     * https on THAT retailer's own host (@repo/lib/photo-gifts productUrlRetailer), so a stored link can never point
     * to a look-alike site or run script when an admin clicks it. The page re-checks before rendering (hand-made data).
     */
    retailer: { type: String, enum: RETAILER_IDS },
    productUrl: {
      type: String,
      trim: true,
      maxlength: PRODUCT_URL_MAX,
      validate: {
        validator(this: { retailer?: string }, v: string | null | undefined) {
          if (v == null || v === "") return true;
          return isRetailerProductUrl(v, isRetailerId(this.retailer) ? this.retailer : undefined);
        },
        message: "productUrl must be an https link on the retailer's own site",
      },
    },
    status: {
      type: String,
      enum: ITEM_STATUSES,
      default: "active",
      required: true,
    },

    /**
     * Engagement counters for store dashboards (slice 5, user decisions 2026-11-05).
     * views = item page opened by a family, counted at most once per visitor per day
     *         (recordItemView in packages/stores/src/engagement.ts).
     * Wish-list numbers are NOT counters: they're computed from WishListItem records,
     * so they can never drift out of sync.
     */
    stats: {
      views: { type: Number, default: 0, min: 0 },
    },
  },
  { timestamps: true, versionKey: false },
);

itemSchema.index({ storeId: 1, seasonYear: 1, status: 1 });
itemSchema.index({ seasonYear: 1, status: 1 }); // admin dashboard season totals
// One copy per source item, ever (a retried or concurrent Jan 1 run can't duplicate). Partial: most items aren't copies.
itemSchema.index({ copiedFromItemId: 1 }, { unique: true, partialFilterExpression: { copiedFromItemId: { $exists: true } } });
itemSchema.index({ "photo.pathname": 1 }, { partialFilterExpression: { "photo.pathname": { $exists: true } } }); // shared-photo check
itemSchema.index({ name: "text", description: "text" }); // national item search (Phase 6)
// A child's private photo-gift items (erase/export, S7). Partial: almost no item is private.
itemSchema.index({ privateForKidId: 1 }, { partialFilterExpression: { privateForKidId: { $exists: true } } });

export type ItemDoc = InferSchemaType<typeof itemSchema>;
export const Item = (models.Item ??
  model("Item", itemSchema)) as Model<ItemDoc>;
