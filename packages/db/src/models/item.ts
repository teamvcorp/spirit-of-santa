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
import {
  FAVORITE_FLAG_REASONS,
  FAVORITE_SOURCES,
  isRetailerId,
  isRetailerProductUrl,
  PHOTO_AI_AGE_GRADES,
  PHOTO_AI_UPC_RE,
  PRODUCT_URL_MAX,
  RETAILER_IDS,
} from "@repo/lib/photo-gifts";
import { OFFER_VERDICTS } from "@repo/lib/soft-price";
import { SOFT_PRICE_MAX_OFFERS } from "@repo/lib/limits";

/**
 * S6: the admin-checked listing behind a PUBLIC house item (Kids' favorite / Elf Shop). Every figure is admin-typed
 * (the AI never prices); the daily re-check only moves `checkedAt` / `failCount` / the flag, NEVER the price.
 */
const favoriteSchema = new Schema(
  {
    source: { type: String, enum: FAVORITE_SOURCES, required: true },
    /** Last time an admin or the daily re-check confirmed the price still covers the retailer's (the add gate needs it fresh). */
    checkedAt: { type: Date, required: true },
    /** Admin-typed retailer price and tax/shipping the stored priceCents was computed from (buffer on top). */
    listPriceCents: { ...centsField(false), min: 1 },
    taxShipCents: centsField(false),
    bufferBps: { type: Number, min: 0, max: 10_000 },
    /** Failed re-check fetches in a row (FAVORITE_RECHECK_MAX_FAILS hide it). */
    failCount: { type: Number, default: 0, min: 0 },
    /** Set when the daily re-check hid it (status "hidden"): why, and when. Cleared by the admin's re-price. */
    flagReason: { type: String, enum: FAVORITE_FLAG_REASONS },
    flaggedAt: Date,
    /** The retail price the last re-check read (admin information only). */
    lastSeenCents: centsField(false),
    addedBy: objectId("User", false),
  },
  { _id: false },
);

/**
 * SOFT PRICES (owner 2026-12-25, docs/plans/soft-prices.md): ONE retailer offer of a house item. An Elf Shop item
 * holds up to SOFT_PRICE_MAX_OFFERS of them (the same product at several retailers); our price is the HIGHEST
 * validated one + the admin's buffer (@repo/lib/soft-price softPrice, the only place that computes it).
 * `key` = productKey(url): one offer per retailer product. taxShipCents is admin-typed and never changed by a page
 * read; listPriceCents is the retailer's own price at the last VALIDATED read; lastSeenCents is whatever the last read
 * saw (also when it did not validate: admin information only).
 */
const offerSchema = new Schema(
  {
    retailer: { type: String, enum: RETAILER_IDS, required: true },
    url: {
      type: String,
      required: true,
      trim: true,
      maxlength: PRODUCT_URL_MAX,
      validate: {
        validator(this: { retailer?: string }, v: string) {
          return isRetailerProductUrl(v, isRetailerId(this.retailer) ? this.retailer : undefined);
        },
        message: "offer url must be an https link on the retailer's own site",
      },
    },
    key: { type: String, required: true, maxlength: 600 },
    listPriceCents: { ...centsField(false), min: 1 },
    taxShipCents: { ...centsField(false), default: 0 },
    checkedAt: Date,
    verdict: { type: String, enum: OFFER_VERDICTS, required: true },
    lastSeenCents: centsField(false),
    addedBy: objectId("User", false),
  },
  { _id: false },
);

/**
 * SOFT PRICES: the price state of a house item (public listing OR a child's private photo gift).
 *  confirmedCents / confirmedAt  the last price a HUMAN admin confirmed. The 20% automatic-move limit is measured
 *                                from it, so repeated automatic steps can never walk the price away.
 *  checkedAt     last time EVERY offer was read and the price decided (rule 7 "funding freshness" reads this).
 *  priorityAt    a child has enough Christmas Magic and waits for a check: this item is checked first (rule 7).
 *  flagReason / flaggedAt / pendingCents  hidden for the admin's review; pendingCents = the price the check wanted
 *                                (price_jump). The stored priceCents is NOT changed until an admin accepts.
 *  failCount     checks in a row where no page could be read.
 *  checkingAt    a check is running right now (a short claim so two runs never pay for the same pages twice).
 *  partialAt     the last check ended in "try again" because a page did not load, and the offers that DID load were
 *                saved with exactly this read date: the next run uses them instead of paying for those pages again
 *                (review 2, L7). Cleared by every check that reaches a decision. No index.
 *  triedAt       the last finished check, also when it ended in "try again" (the weekly check waits for another day).
 * Old items have none of this: they are read as one offer from retailer / productUrl / favorite.* (see
 * @repo/families/soft-price itemOffers), no data migration.
 */
const softSchema = new Schema(
  {
    confirmedCents: { ...centsField(false), min: 1 },
    confirmedAt: Date,
    checkedAt: Date,
    priorityAt: Date,
    pendingCents: { ...centsField(false), min: 1 },
    flagReason: { type: String, enum: FAVORITE_FLAG_REASONS },
    flaggedAt: Date,
    failCount: { type: Number, default: 0, min: 0 },
    checkingAt: Date,
    partialAt: Date,
    triedAt: Date,
  },
  { _id: false },
);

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
    /**
     * S6 Kids' favorites / Elf Shop (house store only).
     * productKey = the product's identity (@repo/lib/photo-gifts productKey: retailer + canonical link path), set on
     *   EVERY house item (private copies too), so "Wished by N kids" and the admin's "Most wished" count one toy once
     *   per child however many private copies exist.
     * ageGrade = age band for the gift browser's age filter (the AI's age grade at approval, or the admin's choice on
     *   "Add to shop"). Partner items have none (yet), so an age filter only keeps items that say their age.
     * favorite = set ONLY on a PUBLIC house item (no privateForKidId): the one listing every family can add. Its
     *   presence is what makes an item a Kids' favorite (status "active" = shown; "hidden" = flagged by the daily
     *   re-check, waiting for the admin to re-price; "archived" = the admin un-shared it). Wish rows already made from
     *   it are never touched by any of these.
     */
    productKey: { type: String, maxlength: 600 },
    /**
     * Barcode on Elf Shop items (owner 2026-12-25, docs/plans/upc-match.md): the product's barcode number (UPC-A 12
     * digits or EAN-13 13 digits; the same number at every retailer). Rules:
     *  - PUBLIC house items only (never a child's private copy, never a partner item);
     *  - written ONLY by an explicit admin act: the approve form's tick, "Add to shop", or Set on /shop
     *    (@repo/families/elf-shop). Never by the AI, a child's snap or the barcode database;
     *  - the stored value always came out of `checkedBarcode` (digits only, check digit right); `match` is the last guard;
     *  - one number on at most ONE public item per season, enforced in code (elf-shop.ts barcodeHolder), not by an index;
     *  - it carries no child, family or request id: nothing here says who first photographed it.
     */
    upc: { type: String, match: PHOTO_AI_UPC_RE },
    ageGrade: { type: String, enum: PHOTO_AI_AGE_GRADES },
    favorite: { type: favoriteSchema, default: undefined },
    /** Soft prices (house items only): the retailer offers and the price state. See offerSchema / softSchema above. */
    offers: {
      type: [offerSchema],
      default: undefined,
      validate: { validator: (v: unknown[] | undefined) => v == null || v.length <= SOFT_PRICE_MAX_OFFERS, message: "too many offers" },
    },
    soft: { type: softSchema, default: undefined },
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
// S6: ONE public listing per product per season (reuse on a second approval; "Add to shop" refuses a duplicate).
// Partial on `favorite.source`: only public house items carry it, so private copies may share the key.
itemSchema.index({ seasonYear: 1, productKey: 1 }, { unique: true, name: "favorite_product_1", partialFilterExpression: { "favorite.source": { $exists: true } } });
// S6: house items by product (counts, Most wished). Partial: partner items have no key.
itemSchema.index({ productKey: 1, seasonYear: 1 }, { partialFilterExpression: { productKey: { $exists: true } } });

// Barcode (`upc`): NO index on purpose (docs/plans/upc-match.md). Every lookup filters storeId + seasonYear first, so
// it rides { storeId, seasonYear, status } above and scans only that season's house items (hundreds at most). If the
// shop ever grows to many thousands, a NON-unique partial { seasonYear, upc } index is the next step (and then the
// owner runs `npm run db:sync-indexes` on production).

// Soft prices: items a child is waiting on for a price check (rule 7 priority queue). Partial: only the few items
// that have the field (it is $unset when the check is done), so the index stays tiny however many items exist.
// Production: the owner runs `npm run db:sync-indexes` once (the job also works without it, just slower).
itemSchema.index({ "soft.priorityAt": 1 }, { partialFilterExpression: { "soft.priorityAt": { $exists: true } } });

export type ItemDoc = InferSchemaType<typeof itemSchema>;
export const Item = (models.Item ??
  model("Item", itemSchema)) as Model<ItemDoc>;
