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
import { getSeasonYear, isStoreItemWindowOpen } from "@repo/lib/season";
import { PLATFORM_STORE_KIND } from "@repo/lib/store";
import { carryOverFields, ELF_SHOP_CARRY_STATUSES, type CarrySource } from "./elf-shop-carry.ts";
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
  /** copied = new items made by this run; skipped = already copied earlier, or the product is already listed this season. */
  | { status: "done"; year: number; copied: number; skipped: number; finished: boolean };

/** How many upserts an UNORDERED bulkWrite made although some lost on a unique index; null = it failed for another reason. */
function upsertsDespiteDuplicates(e: unknown): number | null {
  const err = e as { code?: number; writeErrors?: unknown; result?: { upsertedCount?: number } };
  const list = ([] as unknown[]).concat(err?.writeErrors ?? []) as { code?: number; err?: { code?: number } }[];
  if (list.length === 0) return err?.code === 11000 ? (err.result?.upsertedCount ?? 0) : null;
  return list.every((w) => (w.code ?? w.err?.code) === 11000) ? (err.result?.upsertedCount ?? 0) : null;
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
 * It keeps the calendar Q1 window: a season-start job (it also means deploying this mid-season copies nothing).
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
 * `itemIds` (E2E on the shared dev database only): copy only these source items.
 */
export async function copyElfShopCatalog(now = new Date(), opts: { timeBudgetMs?: number; itemIds?: string[] } = {}): Promise<ElfShopRolloverResult> {
  await connectDb();
  // Only the YEAR and the calendar window matter here (no phase): getSeasonYear is what getSeasonState().year is.
  const year = getSeasonYear(now);
  if (!isStoreItemWindowOpen(now)) return { status: "notQ1", year };
  const house = await Store.findOne({ kind: PLATFORM_STORE_KIND }).select("_id catalogCopiedYear").lean<{ _id: unknown; catalogCopiedYear?: number }>();
  if (!house) return { status: "noHouseStore", year };
  if (house.catalogCopiedYear === year) return { status: "alreadyDone", year };
  for (const name of [COPY_INDEX, FAVORITE_INDEX]) {
    if (!(await Item.collection.indexExists(name))) throw new Error(`Item index ${name} missing: run db:sync-indexes before the Jan 1 copy`);
  }
  const houseId = String(house._id);
  const out = { status: "done" as const, year, copied: 0, skipped: 0, finished: false };
  const started = Date.now();
  let after: string | null = null;
  for (;;) {
    if (Date.now() - started > (opts.timeBudgetMs ?? TIME_BUDGET_MS)) return out; // not finished: the next daily run continues
    // Last season's PUBLIC shop items, oldest first, one page at a time (`after` = the last id of the page before).
    // `privateForKidId: null` matches "missing or null": a child's private photo gift can never be read here.
    const idRange: { $gt?: string; $in?: string[] } = { ...(after ? { $gt: after } : {}), ...(opts.itemIds ? { $in: opts.itemIds } : {}) };
    const src: CarrySource[] = await Item.find({
      storeId: houseId,
      seasonYear: year - 1,
      status: trusted({ $in: [...ELF_SHOP_CARRY_STATUSES] }),
      privateForKidId: null,
      "favorite.source": trusted({ $exists: true }),
      productKey: trusted({ $type: "string" }),
      priceCents: trusted({ $gte: 1 }),
      ...(Object.keys(idRange).length ? { _id: trusted(idRange) } : {}),
    })
      .sort({ _id: 1 })
      .limit(ELF_SHOP_BATCH)
      .select("status name nameEs description category photo priceCents retailer productUrl productKey ageGrade privateForKidId favorite")
      .lean<CarrySource[]>();
    if (src.length === 0) break;
    after = String(src[src.length - 1]!._id);
    // Skip what is already there, so a re-run writes nothing at all (not even an "updated at" date on old copies).
    const copiedRows = await Item.find({ copiedFromItemId: trusted({ $in: src.map((s) => String(s._id)) }) }).select("copiedFromItemId").lean<{ copiedFromItemId: unknown }[]>();
    const listedRows = await Item.find({ storeId: houseId, seasonYear: year, productKey: trusted({ $in: src.flatMap((s) => (s.productKey ? [s.productKey] : [])) }), privateForKidId: null, "favorite.source": trusted({ $exists: true }) })
      .select("productKey")
      .lean<{ productKey: string }[]>();
    const copied = new Set(copiedRows.map((r) => String(r.copiedFromItemId)));
    const listed = new Set(listedRows.map((r) => r.productKey));
    const ops = src.flatMap((it) => {
      if (copied.has(String(it._id)) || listed.has(it.productKey ?? "")) return [];
      const fields = carryOverFields(it, houseId, year);
      return fields ? [{ updateOne: { filter: { copiedFromItemId: it._id }, update: { $setOnInsert: fields }, upsert: true } }] : [];
    });
    out.skipped += src.length - ops.length;
    if (ops.length > 0) {
      let made: number;
      try {
        made = (await Item.bulkWrite(ops as Parameters<typeof Item.bulkWrite>[0], { ordered: false })).upsertedCount;
      } catch (e) {
        // Unordered: every other op still ran. Lost only on a unique index (a run at the same moment, or an admin
        // adding the same product right now) = fine. Anything else is a real failure: no marker, tomorrow retries.
        const n = upsertsDespiteDuplicates(e);
        if (n === null) throw e;
        made = n;
      }
      out.copied += made;
      out.skipped += ops.length - made;
    }
    if (src.length < ELF_SHOP_BATCH) break;
  }
  // Done marker + ONE audit row (system job: no actor; counts only), together.
  await withTransaction(async (session) => {
    const r = await Store.updateOne({ _id: houseId, kind: PLATFORM_STORE_KIND, catalogCopiedYear: trusted({ $ne: year }) }, { $set: { catalogCopiedYear: year } }, { session });
    if (r.modifiedCount !== 1) return; // another run finished at the same moment: it wrote the audit row
    await AuditLog.create([{ action: "shop.carry_over", targetType: "store", targetId: houseId, details: { year, copied: out.copied, skipped: out.skipped } }], { session });
  });
  out.finished = true;
  return out;
}
