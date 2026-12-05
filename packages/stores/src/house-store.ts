/**
 * THE HOUSE STORE (Snap a Gift S1, docs/plans/photo-gifts.md). SERVER-ONLY.
 *
 * Spirit of Santa's own store, "Spirit of Santa Elf Shop" (Store.kind "platform"): photo gifts that Spirit of Santa
 * buys online itself live here as ordinary Items, so the wish-list engine, locking, fulfilment and the child's pages
 * work unchanged. But it is NOT a partner, so it must never appear where partner stores are listed or paid:
 *   partners page + North Star, gift browser/search/categories, store gift links, Jan 1 catalogue copy, store emails
 *   (digests), payouts + season money, admin store queue/detail/counts, engagement (view) stats.
 *
 * Teaching note: "single source". Every such query uses ONE of the helpers below instead of writing its own
 * `{ kind: ... }` test, so a future rule change (say, a second kind) is one edit, and a grep for partnerStoreFilter
 * lists every place the house store is kept out (docs/CODEMAP.md "Snap a Gift" lists them, and the ones left alone).
 *
 * Why "kind is NOT platform" rather than "kind is partner": stores made before this field existed have NO `kind` in
 * the database (Mongoose defaults only apply to documents it saves), and they are all partners.
 */
import "server-only";
import type { Types } from "mongoose";
import { connectDb, Store, trusted, type DbSession } from "@repo/db";
import { HOUSE_STORE_NAME, HOUSE_STORE_SLUG, PLATFORM_STORE_KIND } from "@repo/lib/store";

/**
 * Filter fragment for STORE queries: "a partner store" (not the house store). Spread it into any Store filter:
 *   Store.find({ status: "approved", ...partnerStoreFilter() })
 * Also fine inside an aggregation $match / $lookup pipeline on the stores collection (trusted() only adds a hidden
 * marker for Mongoose's sanitizeFilter; the database never sees it). Fresh object each call: callers may mutate it.
 */
export function partnerStoreFilter(): { kind: { $ne: typeof PLATFORM_STORE_KIND } } {
  return { kind: trusted({ $ne: PLATFORM_STORE_KIND }) };
}

/** Ids of the house store(s): at most one by the unique index, but a list keeps the callers simple. */
export async function platformStoreIds(session?: DbSession): Promise<Types.ObjectId[]> {
  await connectDb();
  const q = Store.find({ kind: PLATFORM_STORE_KIND }).select("_id").limit(5);
  const rows = await (session ? q.session(session) : q).lean<{ _id: Types.ObjectId }[]>();
  return rows.map((r) => r._id);
}

/**
 * Filter fragment for queries on records that only carry a `storeId` (WishListItem, Item) where joining the store
 * would be wasteful: "not the house store's". Works in find() (trusted) and in aggregate $match (real ObjectIds,
 * because aggregation does not cast). `$nin: []` (no house store yet) matches everything.
 */
export async function partnerStoreIdFilter(session?: DbSession): Promise<{ storeId: { $nin: Types.ObjectId[] } }> {
  return { storeId: trusted({ $nin: await platformStoreIds(session) }) };
}

/** The house store's id, or null before the seed script ran (callers then treat photo gifts as unavailable). */
export async function getHouseStoreId(session?: DbSession): Promise<string | null> {
  const [id] = await platformStoreIds(session);
  return id ? String(id) : null;
}

export type EnsureHouseStoreResult = { status: "created" | "exists"; storeId: string };

/** Mongoose's default name for storeSchema.index({ kind: 1 }) (the "at most one house store" guard). */
const KIND_INDEX = "kind_1";

/**
 * Create the house store if it is missing; otherwise change NOTHING (safe to run on production, any number of times).
 * Refuses to run without the unique index: without it two runs at once could create two house stores
 * (prod has autoIndex off: run `npm run db:sync-indexes` first).
 * Status "approved" so the existing engine/catalog store checks accept its items where we WANT them (a child's own
 * private gift); everything partner-facing excludes it by kind, not by status.
 */
export async function ensureHouseStore(): Promise<EnsureHouseStoreResult> {
  await connectDb();
  if (!(await Store.collection.indexExists(KIND_INDEX).catch(() => false))) {
    throw new Error(`Store index ${KIND_INDEX} missing: run npm run db:sync-indexes first`);
  }
  const existing = await getHouseStoreId();
  if (existing) return { status: "exists", storeId: existing };
  try {
    const store = await Store.create({
      kind: PLATFORM_STORE_KIND,
      name: HOUSE_STORE_NAME,
      slug: HOUSE_STORE_SLUG,
      category: "other",
      status: "approved",
      description: "Spirit of Santa's own shop: presents the elves buy for children's photo gifts.",
    });
    return { status: "created", storeId: String(store._id) };
  } catch (err) {
    if ((err as { code?: number }).code !== 11000) throw err;
    // Lost a race with another run (unique kind index): that run's store is the one. Or the slug belongs to a
    // partner store: never touch theirs; say so.
    const raced = await getHouseStoreId();
    if (raced) return { status: "exists", storeId: raced };
    throw new Error(`the slug "${HOUSE_STORE_SLUG}" is already used by another store; house store not created`);
  }
}
