/**
 * WishListItem = one store Item on one kid's Christmas list, plus its funding progress.
 *
 * Lifecycle (SpiritOfSanta.md Phase 6):
 *   active ──(funded == cost)──▶ fully_funded ──(next daily job: magic spent)──▶ locked
 *     │                                                                          │
 *     └──removed (escrow released; ACTIVE only)                       shipped ─▶ delivered
 *   Dec 25 with funded < cost ──▶ unfunded (parent may pay up)
 *
 * Fulfilment (year-round season, owner 2026-11-07): fully funded = SECURED. It locks at the next daily
 * job (can't be removed, magic spent) and the store HOLDS it until the December ship window (the
 * freeze date; @repo/lib/season canShipGift: last season's gifts may always ship) → "shipped" (store → Spirit of Santa) → admin marks it received (receivedAt) →
 * admin sends it to the family → "delivered" + the parent is emailed. The store never sees
 * anything about the child: only the item, a reference code and Spirit of Santa's address.
 */
// Default import: mongoose is CommonJS, so named runtime imports fail under plain Node ESM.
import mongoose, { type InferSchemaType, type Model } from "mongoose";
const { Schema, model, models } = mongoose;
import { centipointsField, centsField, objectId, seasonYearField } from "./_shared.ts";
import { RETAILER_IDS, VENDOR_ORDER_REF_RE } from "@repo/lib/photo-gifts";
import { GIFT_REF_RE } from "@repo/lib/gift-ref";

export const WISH_LIST_STATUSES = [
  "active",
  "fully_funded",
  "locked",
  "removed",
  "unfunded",
  "shipped",
  "delivered",
] as const;

const wishListItemSchema = new Schema(
  {
    kidId: objectId("Kid"),
    familyId: objectId("Family"),
    itemId: objectId("Item"),
    storeId: objectId("Store"),
    seasonYear: seasonYearField,

    /** Point cost snapshot when added (prices can't change after Apr 1 anyway). */
    costCentipoints: { ...centipointsField(), min: 1 },
    fundedCentipoints: {
      ...centipointsField(),
      default: 0,
      validate: {
        validator(this: { costCentipoints?: number }, v: number) {
          return this.costCentipoints == null || v <= this.costCentipoints;
        },
        message: "Cannot fund beyond the item cost",
      },
    },

    /**
     * WHAT THE GIFT NEEDS (owner 2026-12-25, docs/plans/soft-prices.md): costCentipoints = points(priceCents +
     * wrapCents), composed in ONE place (engine.ts allocateForKid) and only while the gift is "active". From fully
     * funded on, nothing here ever changes again (rule 6: a secured gift keeps its price, always).
     *  - priceCents: the PRICE part. A partner-store gift: the store's price when it was added (never changes). An
     *    Elf Shop gift (`soft`): the item's current soft price, followed until the gift is fully funded.
     *    Old rows have none: the price part is then costCentipoints (1 cent = 1 centipoint).
     *  - wrapCents: the gift-wrapping part, 0 or missing = none. `wrap`: is this gift to be WRAPPED (the family's
     *    switch, and the fee is offered)? While the gift is "active" both follow the family's switch and the admin's
     *    fee; when it becomes fully funded they are a SNAPSHOT (the warehouse label and the admin lists read `wrap`;
     *    a later change of the switch or the fee never touches a funded gift). Spirit of Santa's own service fee:
     *    never part of a store payout or of what a retailer may cost (@repo/lib/gift-cost pricePartCents).
     *  - wrapOfCents: engine bookkeeping. The admin's fee in force when this row was last synced, so the daily sweep
     *    finds the unfinished gifts that still carry an older fee without reading every family.
     */
    soft: { type: Boolean },
    priceCents: { type: Number, min: 0, validate: { validator: Number.isInteger, message: "whole cents" } },
    wrapCents: { type: Number, min: 0, validate: { validator: Number.isInteger, message: "whole cents" } },
    wrap: { type: Boolean },
    wrapOfCents: { type: Number, min: 0, validate: { validator: Number.isInteger, message: "whole cents" } },
    /**
     * Rule 7: the gift HAS all its Christmas Magic (funded == cost) but its item's price check is too old (or the item
     * is waiting for an admin's price review), so it WAITS here, still "active", Magic kept in escrow on THIS gift,
     * until a priority price check says the price is right. Cleared when it becomes fully funded.
     */
    priceCheckSince: Date,
    /** The soft price went UP while this gift was collecting: when, and what it needed before (parent summary email). */
    priceUpAt: Date,
    priceUpFromCentipoints: { type: Number, min: 0 },

    status: {
      type: String,
      enum: WISH_LIST_STATUSES,
      default: "active",
      required: true,
    },
    /**
     * Added by a PARENT as a surprise (owner 2026-11-08): the child sees only a wrapped gift; the item's name, photo
     * and store are masked on the SERVER (@repo/wishlists/catalog kidWishList). Old rows: missing = not a surprise.
     */
    surprise: { type: Boolean, default: false },
    fullyFundedAt: Date, // secured from here (can't be removed); the next daily job locks it
    /**
     * Warehouse / store reference "YY-NNNN" (owner 2026-12-15, docs/plans/warehouse-labels.md), e.g. "26-0042"; the
     * retailer note is "SoS-26-0042". Given ONCE, in the same transaction that makes the gift fully funded
     * (engine.ts allocateForKid → @repo/wishlists/gift-ref nextGiftRef: atomic per-Christmas counter), and never
     * changed. Says nothing about the child. Older gifts have none: show `giftRef()` (falls back to the old 6-hex code).
     */
    ref: { type: String, match: GIFT_REF_RE, maxlength: 20 },
    /** One unit of store stock was reserved when it became fully funded (returned if removed). */
    inventoryReserved: { type: Boolean },
    /** Fully funded but the store had no stock left: store/admin must find a substitute. */
    needsSubstitute: { type: Boolean },
    lockedAt: Date,
    removedAt: Date,
    /** Dec 25 close: not fully funded → "unfunded"; its escrowed points went to Spirit of Santa. */
    forfeitedAt: Date,
    forfeitedCentipoints: { type: Number, min: 0 },
    /** The Dec 25 close failed on this gift (data needs a human); skipped until cleared. */
    closeNeedsAttentionAt: Date,
    /**
     * Lock + spend failed on BAD DATA (kid missing, escrow lower than the gift holds, amounts off): the daily job
     * skips the gift until a human fixes the data and clears this field (Phase 8, engine.ts lockFundedItems).
     */
    lockNeedsAttentionAt: Date,

    /** Daily store digest: when the store was told to set it aside / that it's ready to ship. */
    setAsideNotifiedAt: Date,
    readyNotifiedAt: Date,
    /** Admin arranged a substitute with the store (clears needsSubstitute; note is admin-typed). */
    substituteArrangedAt: Date,
    substituteNote: { type: String, trim: true, maxlength: 300 },

    shippedAt: Date, // store → Spirit of Santa (house-store gift: the day an admin bought it online)
    shippedByUserId: objectId("User", false),
    /**
     * Snap a Gift S3: a HOUSE-store gift Spirit of Santa bought itself from an allowlisted retailer ("Mark bought" on
     * /fulfilment → status "shipped" = bought, on its way to our warehouse). Admin-only. The retailer saw only
     * `SoS-<ref>`. actualCostCents feeds the season money "Bought online" line, NEVER a store payout.
     * Unset on every partner-store gift.
     */
    orderedOnline: {
      type: new Schema(
        {
          at: { type: Date, required: true },
          byUserId: objectId("User"),
          vendor: { type: String, enum: RETAILER_IDS, required: true },
          vendorOrderRef: { type: String, required: true, trim: true, maxlength: 40, match: VENDOR_ORDER_REF_RE },
          actualCostCents: { ...centsField(), min: 1 },
        },
        { _id: false },
      ),
      default: undefined,
    },
    /**
     * Snap a Gift S5: the PhotoGiftRequest this gift came from (copied from Item.photoRequestId by the engine's photo
     * add). Lets the request be cleaned up once its gift is sent (S7). Unset on every other gift.
     */
    photoRequestId: objectId("PhotoGiftRequest", false),
    /** Carrier + tracking number as typed by the store (optional). */
    trackingNote: { type: String, trim: true, maxlength: 100 },
    receivedAt: Date, // Spirit of Santa has it
    receivedByUserId: objectId("User", false),
    /**
     * What Spirit of Santa owes the store for this gift (slice 5): wholesaleCents(cost, store discount),
     * FIXED when the gift is received (a later discount change never rewrites an existing debt).
     */
    payoutOwedCents: { type: Number, min: 0 },
    /** The StorePayout that paid it (null = still owed). */
    payoutId: objectId("StorePayout", false),
    /**
     * The family deleted its account (COPPA, Phase 8) after this gift was locked: the store still ships and is
     * paid, but Spirit of Santa KEEPS the gift (no address, nobody to send it to). kidId/familyId then point at
     * deleted records (anonymised).
     */
    familyDeletedAt: Date,
    deliveredAt: Date, // sent on to the family (parent emailed)
    deliveredByUserId: objectId("User", false),
    familyNotifiedAt: Date, // the parent's "on its way" email really went out
    /** Child or family deleted before the email: nobody to tell (never retried). */
    familyNoticeSkippedAt: Date,
  },
  { timestamps: true, versionKey: false },
);

wishListItemSchema.index({ kidId: 1, seasonYear: 1, status: 1 });
wishListItemSchema.index({ status: 1, fullyFundedAt: 1 }); // daily lock cron
wishListItemSchema.index({ storeId: 1, status: 1 }); // store fulfilment queue
wishListItemSchema.index({ status: 1, receivedAt: 1 }); // admin fulfilment queue
wishListItemSchema.index({ storeId: 1, payoutId: 1, receivedAt: 1 }); // payouts owed per store
wishListItemSchema.index({ storeId: 1, seasonYear: 1, itemId: 1 }); // store engagement totals per item
wishListItemSchema.index({ seasonYear: 1, status: 1 }); // admin dashboard season totals
wishListItemSchema.index({ itemId: 1, seasonYear: 1 }); // S6: children per item ("Most wished" sort, Kids' favorites totals)
// Gift refs (2026-12-15): SAFETY NET only. The atomic counter already makes every ref unique; this makes the database
// itself refuse a duplicate (a bug, a hand edit) instead of letting two boxes share a label. Partial = only gifts that
// HAVE a ref (older gifts have none, and many "missing" values must not count as duplicates).
// Production: the owner runs `npm run db:sync-indexes` once (autoIndex is off there).
wishListItemSchema.index({ ref: 1 }, { unique: true, partialFilterExpression: { ref: { $type: "string" } } });
// Soft prices (2026-12-25): the few Elf Shop gifts still collecting or waiting for a price check. PARTIAL on purpose:
// almost every Elf Shop gift is fully funded the moment it is added, so this index stays tiny, and it serves "which
// children wait on this item" (after a price check), the daily safety sweep and the parent summary without ever
// scanning all active gifts. Production: `npm run db:sync-indexes` (the queries work without it, only slower).
wishListItemSchema.index({ itemId: 1 }, { partialFilterExpression: { soft: true, status: "active" } });

export type WishListItemDoc = InferSchemaType<typeof wishListItemSchema>;
export const WishListItem = (models.WishListItem ??
  model("WishListItem", wishListItemSchema)) as Model<WishListItemDoc>;
