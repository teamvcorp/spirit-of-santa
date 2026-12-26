/**
 * Jan 1 catalogue carry-over (year-round slice 7, owner 2026-11-07: "copy them over"). SERVER-ONLY.
 *
 * Stores may add and change items only Jan 1 – Mar 31. So the new season doesn't start with an EMPTY catalogue
 * (kids could browse nothing until stores re-entered everything), the daily money job copies every ACTIVE, priced
 * item of last season into the new season for each approved / pending store: name, description, category, photo,
 * price and the stock left. Stores then review and adjust them in their window. Drafts and archived items are not
 * copied; neither is payoutCents (set when Spirit of Santa RECEIVES a gift, from the store's discount then: owedForGift).
 *
 * Rules (review 2026-11-07):
 *  - Only in the calendar Q1 window, and never while an admin has CLOSED the store window (stores couldn't fix
 *    or archive the copies then).
 *  - PER STORE, in one transaction that takes the SAME store lock as createItem/restoreItem (itemLockSeq): a store
 *    that already entered its own items this season is SKIPPED (a late run never duplicates them or pushes the
 *    store past STORE_ITEM_LIMIT); a concurrent add waits for the copy and then counts it.
 *  - Store.catalogCopiedYear marks each store done, so a store approved or reinstated later in Q1 is still copied
 *    on a later run, and finished stores cost nothing on later runs.
 *  - Idempotent twice over: the store marker, and each copy is an UPSERT keyed by `copiedFromItemId` (unique
 *    index). It REFUSES to run without that index (prod has autoIndex off: run db:sync-indexes after deploy).
 *  - Time budget: stores left over continue on the next daily run (`remaining`), so the money job's later steps
 *    always get their turn (it also runs LAST in the money job).
 *  - Copies share the photo blob with last season's item: items.ts deletes a blob only when no item uses it.
 *
 * The ELF SHOP (house store) has its OWN copy further down: `copyElfShopCatalog` (owner 2026-12-22: Elf Shop items
 * stay year to year). Different rules (no store window, public items only), same idea.
 */
import "server-only";
import { AuditLog, connectDb, Item, Store, trusted, withTransaction } from "@repo/db";
import { STORE_ITEM_LIMIT } from "@repo/lib/limits";
import { checkedBarcode } from "@repo/lib/photo-gifts";
import { getSeasonYear, isStoreItemWindowOpen } from "@repo/lib/season";
import { PLATFORM_STORE_KIND } from "@repo/lib/store";
import { carryOverFields, ELF_SHOP_CARRY_STATUSES, upsertsDespiteDuplicates, type CarrySource } from "./elf-shop-carry.ts";
import { getSeasonState } from "./season.ts";
import { partnerStoreFilter } from "./house-store.ts";

/** Mongoose's default name for itemSchema.index({ copiedFromItemId: 1 }). */
const COPY_INDEX = "copiedFromItemId_1";
const TIME_BUDGET_MS = 60_000;
const STORE_PAGE = 2000;

export type CatalogRolloverResult =
  | { status: "notQ1" | "windowClosed"; year: number }
  | { status: "done"; year: number; stores: number; copied: number; skippedOwnItems: number; remaining: number };

type SourceItem = {
  _id: unknown;
  name: string;
  description?: string;
  category?: string;
  photo?: { url?: string; pathname?: string } | null;
  priceCents: number;
  inventory?: number;
};

export async function copyLastSeasonCatalog(now = new Date(), opts: { timeBudgetMs?: number } = {}): Promise<CatalogRolloverResult> {
  await connectDb();
  const s = await getSeasonState(now);
  const year = s.year;
  // The CALENDAR window: copying is a season-start job. An admin "closed" switch still wins (see the header).
  if (!isStoreItemWindowOpen(now)) return { status: "notQ1", year };
  if (s.storeWindowMode === "closed") return { status: "windowClosed", year };
  if (!(await Item.collection.indexExists(COPY_INDEX))) throw new Error(`Item index ${COPY_INDEX} missing: run db:sync-indexes before the Jan 1 copy`);

  // Partner stores only (Snap a Gift S1). The house store's PUBLIC Elf Shop items are carried over by
  // copyElfShopCatalog below; its PRIVATE items (one child's photo gift, bought for ONE Christmas) never are.
  const stores = await Store.find({ status: trusted({ $in: ["approved", "pending"] }), catalogCopiedYear: trusted({ $ne: year }), ...partnerStoreFilter() })
    .select("_id")
    .sort({ _id: 1 })
    .limit(STORE_PAGE)
    .lean<{ _id: unknown }[]>();
  const started = Date.now();
  const out = { status: "done" as const, year, stores: 0, copied: 0, skippedOwnItems: 0, remaining: 0 };
  for (let i = 0; i < stores.length; i++) {
    if (Date.now() - started > (opts.timeBudgetMs ?? TIME_BUDGET_MS)) {
      out.remaining = stores.length - i; // next daily run continues
      break;
    }
    const storeId = String(stores[i]!._id);
    // Counted only AFTER the commit (a retried transaction callback must not count twice).
    const r = await withTransaction(async (session) => {
      // The store's item lock (same as createItem/restoreItem): a concurrent add waits, then counts the copies.
      await Store.updateOne({ _id: storeId }, { $inc: { itemLockSeq: 1 } }, { session });
      const own = await Item.countDocuments({ storeId, seasonYear: year, status: trusted({ $ne: "archived" }), copiedFromItemId: trusted({ $exists: false }) }).session(session);
      let inserted = 0;
      if (own === 0) {
        const src = await Item.find({ storeId, seasonYear: year - 1, status: "active", priceCents: trusted({ $gte: 1 }) })
          .sort({ _id: 1 })
          .limit(STORE_ITEM_LIMIT)
          .select("name description category photo priceCents inventory")
          .session(session)
          .lean<SourceItem[]>();
        if (src.length > 0) {
          const ops = src.map((it) => ({
            updateOne: {
              filter: { copiedFromItemId: it._id }, // keyed by the source item: never two copies of one item
              update: {
                $setOnInsert: {
                  storeId,
                  seasonYear: year,
                  name: it.name,
                  ...(it.description ? { description: it.description } : {}),
                  ...(it.category ? { category: it.category } : {}),
                  ...(it.photo?.url ? { photo: { url: it.photo.url, pathname: it.photo.pathname } } : {}),
                  priceCents: it.priceCents,
                  inventory: Math.max(0, it.inventory ?? 0),
                  status: "active",
                  stats: { views: 0 },
                },
              },
              upsert: true,
            },
          }));
          inserted = (await Item.bulkWrite(ops as Parameters<typeof Item.bulkWrite>[0], { session, ordered: false })).upsertedCount;
        }
      }
      await Store.updateOne({ _id: storeId }, { $set: { catalogCopiedYear: year } }, { session });
      return { inserted, skipped: own > 0 };
    });
    out.stores += 1;
    out.copied += r.inserted;
    if (r.skipped) out.skippedOwnItems += 1;
  }
  if (stores.length === STORE_PAGE && out.remaining === 0) out.remaining = 1; // more stores than one page: next run
  return out;
}

// ── The Elf Shop (house store) ───────────────────────────────────────────────────────────────────────────────────

/** Mongoose's name for the "one public listing per product per season" unique index (models/item.ts). */
const FAVORITE_INDEX = "favorite_product_1";
/** Items read and written per round (one small find + one bulkWrite each). */
const ELF_SHOP_BATCH = 200;

export type ElfShopRolloverResult =
  | { status: "notQ1" | "noHouseStore" | "alreadyDone"; year: number }
  /**
   * copied / skipped = THIS run's counters (skipped = already copied earlier, or the product is already listed this
   * season). finished = every source item was looked at (false: the time budget ran out; run again).
   * marked = the house store now says "this year is done" (never for a limited `itemIds` run).
   * barcodes = barcode numbers this run put on an item that was ALREADY listed in the new season (see "BARCODE
   * BACKFILL" on copyElfShopCatalog); a barcode that arrived inside a copy is not counted here.
   */
  | { status: "done"; year: number; copied: number; skipped: number; barcodes: number; finished: boolean; marked: boolean };

/** Last season's PUBLIC Elf Shop items that carry over. `privateForKidId: null` = "missing or null": never a child's private gift. */
const carrySourceFilter = (houseId: string, year: number) => ({
  storeId: houseId,
  seasonYear: year - 1,
  status: trusted({ $in: [...ELF_SHOP_CARRY_STATUSES] }),
  privateForKidId: null,
  "favorite.source": trusted({ $exists: true }),
  productKey: trusted({ $type: "string" as const }),
  priceCents: trusted({ $gte: 1 }),
});
const houseStore = () => Store.findOne({ kind: PLATFORM_STORE_KIND }).select("_id catalogCopiedYear").lean<{ _id: unknown; catalogCopiedYear?: number }>();

/**
 * For the admin /shop page: how many of last season's Elf Shop items still wait to be copied into this season (0 once
 * the house store is marked done for the year, or when there is nothing to copy). > 0 shows the admin's "Copy last
 * season's Elf Shop items now" button (the automatic copy only runs Jan 1 – Mar 31: a missed window must not strand
 * the shop).
 */
export async function elfShopCarryPending(now = new Date()): Promise<{ year: number; pending: number }> {
  await connectDb();
  const year = getSeasonYear(now);
  const house = await houseStore();
  if (!house || house.catalogCopiedYear === year) return { year, pending: 0 };
  return { year, pending: await Item.countDocuments(carrySourceFilter(String(house._id), year)) };
}

/**
 * Jan 1: the ELF SHOP's public items stay year to year (owner 2026-12-22: "they should persist year to year unless I
 * delete"; docs/plans/elf-shop-persist.md). Copies last season's PUBLIC house items (admin "Add to shop" + shared
 * Kids' favorites) into the new season. What is copied, and what never is, is the pure rule `carryOverFields`
 * (./elf-shop-carry.ts): shared and flagged-hidden items yes (hidden stays hidden); un-shared (archived) items and
 * PRIVATE one-child photo gifts never.
 *
 * Separate from the partner copy above on purpose:
 *  - it ignores the admin's STORE window switch (that switch is about partner stores editing their lists);
 *  - no STORE_ITEM_LIMIT and no "store already entered its own items" skip: an admin may add to the shop on Jan 1
 *    before this runs, and the rest of last season must still arrive.
 * The AUTOMATIC run (money cron) keeps the calendar Q1 window: a season-start job (it also means deploying this
 * mid-season copies nothing by itself). `manual` = the admin pressed "Copy last season's Elf Shop items now" on /shop
 * (the CALLER checked the admin role): same function, no window, the audit row names the admin. So a missed Q1 can
 * always be repaired by a person.
 *
 * Idempotent three ways (safe to run every day, twice at once, or after a crash half-way):
 *  1. Store.catalogCopiedYear on the house store = "this year is done": later runs stop after one small read. It is
 *     set only after EVERY batch succeeded. This is also what keeps a copy that was removed from the database by hand
 *     from being re-made by the next daily run.
 *  2. Each copy is an UPSERT keyed by `copiedFromItemId` (unique index): one source item can never have two copies,
 *     whatever its copy's status is now. So an item the admin un-shared ("deleted") in the NEW season after the copy
 *     does not come back: its archived copy still holds the key. And next year it is archived = not a source.
 *  3. The unique index favorite_product_1 {seasonYear, productKey}: a product already listed in the new season (added
 *     by hand on Jan 1, or shared from a photo approval) is skipped, never listed twice. A same-moment race loses on
 *     the index (error 11000), which is counted as "skipped", not as a failure.
 * It REFUSES to run without those two indexes (prod has autoIndex off: `npm run db:sync-indexes`).
 *
 * No transaction around the batches: a duplicate-key error inside a transaction aborts ALL of it, and here a duplicate
 * is an expected, harmless outcome. Every write is an insert-or-nothing, so a half-finished run is simply continued.
 *
 * NEVER "done" with an item missing (review 2026-12-22): Mongoose's unordered bulkWrite silently SKIPS an op whose
 * values can't be cast (bad hand-made data) unless told to throw. So (a) throwOnValidationError, and (b) after each
 * batch we READ BACK: every item we meant to copy must now have its copy, or its product must be listed. If not, the
 * run throws BEFORE the marker is set: the cron reports it and tomorrow tries again.
 *
 * BARCODE BACKFILL (review 2026-12-26, docs/plans/upc-match.md): a product can already be listed in the new season
 * when the copy gets to it (an admin added it by hand on Jan 1, or a photo approval shared it). Rule 3 then skips the
 * copy, and with it last season's BARCODE would be lost for that product. So for such a skipped source item that has
 * a barcode, the number is put on the new season's listing, but only when ALL of this holds:
 *  - that listing is shared or flagged (not un-shared: the admin's "stop sharing" leaves an item alone),
 *  - it has NO barcode of its own (a number an admin typed is never overwritten),
 *  - it is not itself a copy (a copy got its number when it was made; if an admin removed it since, it stays removed),
 *  - no other public item of the new season holds the number (the one-holder rule, same as barcodeHolder).
 * Each one is its own small transaction (check + write + a `shop.barcode` audit row { op: "set", via: "carry_over" },
 * never the number) and is counted in the run's result and in the year's `shop.carry_over` audit row. Known limit:
 * an admin who removes a backfilled number BETWEEN two partial runs of the same year gets it back on the next run
 * (once the year is marked done, nothing here runs again).
 *
 * Options: `itemIds` (E2E on the shared dev database only) = a LIMITED run: copy only these source items, ignore and
 * never set the whole-store marker, write no audit row (it says nothing about the rest of the shop). `batchSize`
 * (tests) = a smaller page.
 */
export async function copyElfShopCatalog(
  now = new Date(),
  opts: { timeBudgetMs?: number; itemIds?: string[]; batchSize?: number; manual?: { adminId: string } } = {},
): Promise<ElfShopRolloverResult> {
  await connectDb();
  // Only the YEAR and the calendar window matter here (no phase): getSeasonYear is what getSeasonState().year is.
  const year = getSeasonYear(now);
  if (!opts.manual && !isStoreItemWindowOpen(now)) return { status: "notQ1", year };
  const house = await houseStore();
  if (!house) return { status: "noHouseStore", year };
  const limited = !!opts.itemIds;
  if (!limited && house.catalogCopiedYear === year) return { status: "alreadyDone", year };
  for (const name of [COPY_INDEX, FAVORITE_INDEX]) {
    if (!(await Item.collection.indexExists(name))) throw new Error(`Item index ${name} missing: run db:sync-indexes before the Jan 1 copy`);
  }
  const houseId = String(house._id);
  const batch = Math.max(1, Math.floor(opts.batchSize ?? ELF_SHOP_BATCH));
  const out = { status: "done" as const, year, copied: 0, skipped: 0, barcodes: 0, finished: false, marked: false };
  /** A PUBLIC Elf Shop item of the new season (never a child's private gift). */
  const publicNow = { storeId: houseId, seasonYear: year, privateForKidId: null, "favorite.source": trusted({ $exists: true }) };
  /** BARCODE BACKFILL for one skipped source item (see the header). true = a number was written. */
  const backfillBarcode = async (it: CarrySource): Promise<boolean> => {
    // The same check every barcode writer uses: only the one canonical, check-digit-right spelling is ever written.
    const upc = checkedBarcode(it.upc);
    if (!upc || !it.productKey) return false;
    const productKey = it.productKey;
    return withTransaction(async (session) => {
      if (await Item.exists({ ...publicNow, upc }).session(session)) return false; // someone holds it already (maybe this very item)
      const target = await Item.findOneAndUpdate(
        { ...publicNow, productKey, status: trusted({ $in: [...ELF_SHOP_CARRY_STATUSES] }), upc: trusted({ $exists: false }), copiedFromItemId: trusted({ $exists: false }) },
        { $set: { upc } },
        { session, runValidators: true, projection: { _id: 1 } },
      ).lean<{ _id: unknown }>();
      if (!target) return false;
      await AuditLog.create(
        [{ ...(opts.manual ? { actorUserId: opts.manual.adminId } : {}), action: "shop.barcode", targetType: "item", targetId: String(target._id), details: { op: "set", via: "carry_over", replaced: false } }],
        { session },
      );
      return true;
    });
  };
  const started = Date.now();
  /** Which of these source items have a copy / which product keys are listed in the new season, right now. */
  const present = async (src: CarrySource[]) => {
    const copiedRows = await Item.find({ copiedFromItemId: trusted({ $in: src.map((s) => String(s._id)) }) }).select("copiedFromItemId").lean<{ copiedFromItemId: unknown }[]>();
    const listedRows = await Item.find({ storeId: houseId, seasonYear: year, productKey: trusted({ $in: src.flatMap((s) => (s.productKey ? [s.productKey] : [])) }), privateForKidId: null, "favorite.source": trusted({ $exists: true }) })
      .select("productKey")
      .lean<{ productKey: string }[]>();
    const copied = new Set(copiedRows.map((r) => String(r.copiedFromItemId)));
    const listed = new Set(listedRows.map((r) => r.productKey));
    return (it: CarrySource) => copied.has(String(it._id)) || listed.has(it.productKey ?? "");
  };
  let after: string | null = null;
  for (;;) {
    if (Date.now() - started > (opts.timeBudgetMs ?? TIME_BUDGET_MS)) return out; // not finished: the next run continues
    // Last season's PUBLIC shop items, oldest first, one page at a time (`after` = the last id of the page before).
    const idRange: { $gt?: string; $in?: string[] } = { ...(after ? { $gt: after } : {}), ...(opts.itemIds ? { $in: opts.itemIds } : {}) };
    const src: CarrySource[] = await Item.find({ ...carrySourceFilter(houseId, year), ...(Object.keys(idRange).length ? { _id: trusted(idRange) } : {}) })
      .sort({ _id: 1 })
      .limit(batch)
      // An EXPLICIT field list: a field missing here never reaches carryOverFields (that is how a barcode would be lost).
      .select("status name nameEs description category photo priceCents retailer productUrl productKey upc ageGrade privateForKidId favorite offers soft")
      .lean<CarrySource[]>();
    if (src.length === 0) break;
    after = String(src[src.length - 1]!._id);
    // Skip what is already there, so a re-run writes nothing at all (not even an "updated at" date on old copies).
    const there = await present(src);
    const todo = src.filter((it) => !there(it));
    // Already there AND last season's item had a barcode: maybe the new listing still needs it (BARCODE BACKFILL).
    for (const it of src) if (it.upc && there(it) && (await backfillBarcode(it))) out.barcodes += 1;
    const ops = todo.flatMap((it) => {
      const fields = carryOverFields(it, houseId, year);
      return fields ? [{ it, op: { updateOne: { filter: { copiedFromItemId: it._id }, update: { $setOnInsert: fields }, upsert: true } } }] : [];
    });
    out.skipped += src.length - ops.length;
    if (ops.length > 0) {
      let made: number;
      try {
        const res = await Item.bulkWrite(ops.map((o) => o.op) as Parameters<typeof Item.bulkWrite>[0], { ordered: false, throwOnValidationError: true });
        made = res.upsertedCount;
      } catch (e) {
        // Unordered: every other op still ran. Lost only on a unique index (a run at the same moment, or an admin
        // adding the same product right now) = fine. Anything else is a real failure: no marker, the next run retries.
        const n = upsertsDespiteDuplicates(e);
        if (n === null) throw e;
        made = n;
      }
      // Read back (see the header): nothing we meant to copy may be missing when this batch counts as done.
      const nowThere = await present(ops.map((o) => o.it));
      const missing = ops.filter((o) => !nowThere(o.it)).length;
      if (missing > 0) throw new Error(`Elf Shop copy: ${missing} item(s) of season ${year - 1} were not written (bad data?); the year is NOT marked done`);
      out.copied += made;
      out.skipped += ops.length - made;
    }
    if (src.length < batch) break;
  }
  out.finished = true;
  if (limited) return out; // a limited run says nothing about the whole shop: no marker, no audit row
  // Done marker + ONE audit row, together. The audit row carries the WHOLE year's result (`copiesInSeason`: counted in
  // the database, so it is right even when the work was spread over several runs) and, named as such, this last
  // run's own counters. Actor = the admin who pressed the button, or nobody (the daily job).
  const copiesInSeason = await Item.countDocuments({ storeId: houseId, seasonYear: year, copiedFromItemId: trusted({ $exists: true }) });
  out.marked = await withTransaction(async (session) => {
    const r = await Store.updateOne({ _id: houseId, kind: PLATFORM_STORE_KIND, catalogCopiedYear: trusted({ $ne: year }) }, { $set: { catalogCopiedYear: year } }, { session });
    if (r.modifiedCount !== 1) return false; // another run finished at the same moment: it wrote the audit row
    await AuditLog.create(
      [{ ...(opts.manual ? { actorUserId: opts.manual.adminId } : {}), action: "shop.carry_over", targetType: "store", targetId: houseId, details: { year, copiesInSeason, lastRunCopied: out.copied, lastRunSkipped: out.skipped, /* a count, never a number from a box */ lastRunBarcodesBackfilled: out.barcodes, manual: !!opts.manual } }],
      { session },
    );
    return true;
  });
  return out;
}
