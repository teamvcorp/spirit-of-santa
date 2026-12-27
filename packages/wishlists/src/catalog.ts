/**
 * Gift browser + a kid's wish list: READ-ONLY queries for the family app (Phase 6 slice 2).
 * SERVER-ONLY. All writes go through engine.ts (addToList/removeFromList).
 *
 * What a family may see: ACTIVE, priced items of APPROVED stores for THIS season. A store that
 * is pending, suspended or rejected disappears from the browser at once (its items too).
 * Nothing here reveals other families: item pages show stock and price, never who listed it.
 *
 * Snap a Gift S1 (2026-12-05): the HOUSE store (Store.kind "platform", @repo/stores/house-store) is approved but is
 * NOT a partner, so browse/search/categories and the ?store= filter leave it out (partnerStoreFilter). A PRIVATE item
 * (Item.privateForKidId) never shows in browse/search for anyone; its gift page opens only for its own child
 * (giftDetail forKidId).
 * S6 Kids' favorites: chosen PUBLIC house items (Item.favorite) are listed by favorites.ts in their own section, and
 * giftDetail opens them only when the caller passes `favoritesOpen` (the page checked the kill switch). The partner
 * grid here still never shows a house item.
 *
 * Security notes (teaching):
 *  - Search text and category come from the URL. They're validated by `giftQuerySchema` (Zod)
 *    and only ever used as plain string VALUES in the pipeline (`$text.$search` and an equality
 *    match), never as keys/operators, so a crafted URL can't inject a Mongo operator.
 *  - Aggregation pipelines are NOT covered by Mongoose's `sanitizeFilter`, which is why the
 *    values are typed strings built here rather than objects copied from input.
 */
import "server-only";
import { z } from "zod";
import { ownFamilyId, type Parent } from "@repo/auth/family-owner";
import { connectDb, Item, Kid, Store, toObjectId, WishListItem } from "@repo/db";
import { normalizeObjectId } from "@repo/lib/ids";
import { itemPriceCentsToCentipoints } from "@repo/lib/points";
import { PHOTO_GIFT_FAVORITE_MIN_COUNT } from "@repo/lib/limits";
import { isPlatformStore, privateItemVisibleTo } from "@repo/lib/store";
import type { SeasonPhase } from "@repo/lib/season";
import { getSeasonState } from "@repo/stores/season";
import { christmasMagicDonorStoreIds } from "@repo/stores/partners";
import { partnerStoreFilter } from "@repo/stores/house-store";
import { ageGradesFor, GIFT_AGE_FILTERS, RETAILER_IDS, type FavoriteSource } from "@repo/lib/photo-gifts";
import { CAP_STATUSES, countsTowardCap, isRemovable, maskSurprise } from "./rules.ts";
import { publicWishedBy, wishedByCounts } from "./wished-by.ts";
import { waitingPhotoRequests } from "./slots.ts";

/** most_wished (S6) = most distinct children with the gift on their list this season (a count only, never who). */
export const GIFT_SORTS = ["price_asc", "price_desc", "name", "store", "most_wished"] as const;
export type GiftSort = (typeof GIFT_SORTS)[number];
export const GIFTS_PER_PAGE = 24;
const MAX_PAGE = 1000;
const MAX_CATEGORIES = 100;

/** URL search params of the gift browser. Bad values fall back to defaults (never an error page). */
export const giftQuerySchema = z.object({
  q: z.string().trim().max(60).catch(""),
  category: z.string().trim().max(60).catch(""),
  sort: z.enum(GIFT_SORTS).catch("price_asc"),
  page: z.coerce.number().int().min(1).max(MAX_PAGE).catch(1),
  /** One store's gifts only (its slug), e.g. from a tile on the public partners page (2026-11-18). "" = all. */
  store: z.string().trim().regex(/^(?:[a-z0-9-]{3,60})?$/).catch(""),
  /**
   * S6 filters. `retailer` = only Kids' favorites bought at that retailer (partner items have no retailer, so the
   * partner grid is empty while it is set). `age` = only gifts that SAY they suit that age band (Item.ageGrade, or
   * "all ages"); items with no age are left out rather than guessed. Enum values only ("" = all).
   */
  retailer: z.enum(["", ...RETAILER_IDS]).catch(""),
  age: z.enum(["", ...GIFT_AGE_FILTERS]).catch(""),
});
export type GiftQuery = z.infer<typeof giftQuerySchema>;

/**
 * Whose gifts the shop SHOWS. The shop can be looked at all year (owner 2026-12-26). Normally that is this season's
 * items (also Dec 1 - 31); on Jan 1, until the overnight job has reset last season and copied its gifts over, the new
 * season has none yet, so last season's stay on view instead of an empty shop. Showing only: every write (engine,
 * barcode match) keeps using the real season and refuses while it isn't open.
 */
export const catalogYear = (s: { year: number; phase: SeasonPhase }) => (s.phase === "resetting" ? s.year - 1 : s.year);

/** First value of a search param (Next gives string | string[] | undefined). */
const one = (v: unknown) => (Array.isArray(v) ? v[0] : v) ?? undefined;
export function parseGiftQuery(params: Record<string, unknown>): GiftQuery {
  return giftQuerySchema.parse({
    q: one(params.q) ?? "",
    category: one(params.category) ?? "",
    sort: one(params.sort),
    page: one(params.page),
    store: one(params.store) ?? "",
    retailer: one(params.retailer) ?? "",
    age: one(params.age) ?? "",
  });
}

export type GiftCard = {
  id: string;
  name: string;
  storeName: string;
  category?: string;
  photoUrl?: string;
  costCentipoints: number;
  soldOut: boolean;
  /** The store holds the Christmas Magic donor badge this season (North Star). Display only: never affects order. */
  storeDonor?: boolean;
  /** House items only: the admin-typed Spanish name (pick with giftName). */
  nameEs?: string;
  /** S6: a Kids' favorite (public house item): where it came from (badge wording). */
  favorite?: FavoriteSource;
  /** S6: "Wished by N kids", ONLY when N ≥ PHOTO_GIFT_FAVORITE_MIN_COUNT (else absent: never a small total). */
  wishedBy?: number;
};
export type GiftDetail = GiftCard & { description?: string };

/** The name to show in this locale (house items may carry a Spanish name; partner items have one name). */
export const giftName = (g: { name: string; nameEs?: string }, locale: string) => (locale === "es" && g.nameEs ? g.nameEs : g.name);

type RawGift = {
  _id: unknown;
  name: string;
  nameEs?: string;
  description?: string;
  category?: string;
  photo?: { url?: string } | null;
  priceCents: number;
  inventory?: number | null;
  storeId?: unknown;
  store: { name: string };
};

export const toCard = (g: RawGift): GiftCard => ({
  id: String(g._id),
  name: g.name,
  ...(g.nameEs ? { nameEs: g.nameEs } : {}),
  storeName: g.store.name,
  category: g.category || undefined,
  photoUrl: g.photo?.url || undefined,
  costCentipoints: itemPriceCentsToCentipoints(g.priceCents),
  soldOut: (g.inventory ?? 0) <= 0,
});

/**
 * Pipeline stages for LISTINGS (browse, search, categories): only items whose store is an APPROVED PARTNER (joined,
 * so the store's name comes along). The house store drops out here (partnerStoreFilter), and so does every private
 * item (PUBLIC_ITEM, also in the first $match: belt and braces). A function, not a constant: partnerStoreFilter()
 * returns a fresh object each time.
 */
const approvedStoreStages = () => [
  {
    $lookup: {
      from: "stores",
      localField: "storeId",
      foreignField: "_id",
      as: "store",
      pipeline: [{ $match: { status: "approved", ...partnerStoreFilter() } }, { $project: { _id: 0, name: 1 } }],
    },
  },
  { $unwind: "$store" }, // no approved partner store → the item drops out
];

/** Never a child's private photo-gift item ($eq null also matches "field missing", i.e. every ordinary item). */
const PUBLIC_ITEM = { privateForKidId: null } as const;

const SORT_STAGES: Record<GiftSort, Record<string, 1 | -1>> = {
  price_asc: { priceCents: 1, _id: 1 },
  price_desc: { priceCents: -1, _id: 1 },
  name: { name: 1, _id: 1 },
  store: { "store.name": 1, name: 1, _id: 1 },
  most_wished: { wishedBy: -1, priceCents: 1, _id: 1 },
};

/**
 * S6 "Most wished" sort: `wishedBy` = DISTINCT children with this item on a wish list this season (any counting
 * status). Uses the WishListItem {itemId, seasonYear} index. Exported for the Kids' favorites query.
 *
 * PRIVACY (S6 review): the ORDER is something every family sees, so it follows the same rules as a shown total:
 *  - a parent's SURPRISE never counts: the kid's browser has no PIN, and a surprise that moved an item up the list
 *    would give it away (surprises are masked on the server everywhere else: kidWishList);
 *  - a total below PHOTO_GIFT_FAVORITE_MIN_COUNT sorts as 0 (= publicWishedBy, the Kids' favorites rule), so the order
 *    can never tell a family that exactly 1 or 2 children want something, or when that changed.
 */
export const wishedByStages = (year: number) => [
  {
    $lookup: {
      from: "wishlistitems",
      localField: "_id",
      foreignField: "itemId",
      as: "wished",
      pipeline: [
        { $match: { seasonYear: year, status: { $in: [...CAP_STATUSES] }, surprise: { $ne: true } } },
        { $group: { _id: "$kidId" } },
        { $count: "n" },
      ],
    },
  },
  { $set: { wishedBy: { $ifNull: [{ $first: "$wished.n" }, 0] } } },
  { $set: { wishedBy: { $cond: [{ $gte: ["$wishedBy", PHOTO_GIFT_FAVORITE_MIN_COUNT] }, "$wishedBy", 0] } } },
  { $unset: "wished" },
];

/** store = the store filter that applied (approved stores only); absent = all stores, or an unknown/hidden slug. */
export type GiftPage = { items: GiftCard[]; total: number; page: number; pages: number; categories: string[]; store?: { slug: string; name: string } };

/** One page of the national gift browser. */
export async function browseGifts(query: GiftQuery, now = new Date()): Promise<GiftPage> {
  await connectDb();
  const year = catalogYear(await getSeasonState(now));
  // Store filter: only an APPROVED store narrows the list. An unknown or not-approved slug is ignored (all gifts),
  // so an old link never shows an empty page or reveals a hidden store.
  // The house store's slug is ignored too (partnerStoreFilter): this PARTNER listing never returns its items. (Since
  // 2026-12-26 the family gift page itself shows the Kids' favorites section alone for that slug: kidsFavorites.)
  const store = query.store ? await Store.findOne({ slug: query.store, status: "approved", ...partnerStoreFilter() }).select("_id slug name").lean() : null;
  const storeId = store ? String(store._id) : null;
  // Independent queries: run together (one round-trip of latency, not two).
  const [first, categories] = await Promise.all([giftPage(query, year, storeId), giftCategories(year)]);
  const pages = Math.max(1, Math.ceil(first.total / GIFTS_PER_PAGE));
  // A page past the end (old or edited link) shows the LAST page instead of "no gifts".
  const result = query.page > pages && first.total > 0 ? await giftPage({ ...query, page: pages }, year, storeId) : first;
  return {
    items: result.items,
    total: result.total,
    page: Math.min(query.page, pages),
    pages,
    categories,
    ...(store ? { store: { slug: store.slug, name: store.name } } : {}),
  };
}

async function giftPage(query: GiftQuery, year: number, storeId: string | null): Promise<{ items: GiftCard[]; total: number }> {
  // $text must be in the FIRST $match (uses the name+description text index from the Item model).
  const match: Record<string, unknown> = { seasonYear: year, status: "active", priceCents: { $gt: 0 }, ...PUBLIC_ITEM };
  if (storeId) match.storeId = toObjectId(storeId); // aggregate doesn't cast ids
  if (query.q) match.$text = { $search: query.q };
  if (query.category) match.category = query.category;
  // S6 filters: enum values only (giftQuerySchema), used as VALUES. Partner items have no retailer: none match.
  if (query.retailer) match.retailer = query.retailer;
  if (query.age) match.ageGrade = { $in: ageGradesFor(query.age) };

  // The North Star set loads alongside the page (independent queries, one round-trip of latency).
  const donorsP = christmasMagicDonorStoreIds().catch(() => new Set<string>()); // a badge problem never breaks the gift page
  const [result] = await Item.aggregate<{ rows: RawGift[]; total: { n: number }[] }>([
    { $match: match },
    ...approvedStoreStages(),
    // "Most wished": distinct children with it on a list this season (a number used for ORDER only; never shown here).
    ...(query.sort === "most_wished" ? wishedByStages(year) : []),
    {
      $facet: {
        rows: [
          { $sort: SORT_STAGES[query.sort] },
          { $skip: (query.page - 1) * GIFTS_PER_PAGE },
          { $limit: GIFTS_PER_PAGE },
          { $project: { name: 1, nameEs: 1, category: 1, "photo.url": 1, priceCents: 1, inventory: 1, store: 1, storeId: 1 } },
        ],
        total: [{ $count: "n" }],
      },
    },
  ]);
  // North Star beside the store name (badge = recognition only: added AFTER sorting, never used to sort).
  const donors = await donorsP;
  const items = (result?.rows ?? []).map((g) => ({ ...toCard(g), ...(donors.has(String(g.storeId)) ? { storeDonor: true } : {}) }));
  return { items, total: result?.total[0]?.n ?? 0 };
}

/** Categories that have at least one visible gift this season (for the filter list). */
async function giftCategories(year: number): Promise<string[]> {
  const rows = await Item.aggregate<{ _id: string }>([
    { $match: { seasonYear: year, status: "active", priceCents: { $gt: 0 }, category: { $nin: [null, ""] }, ...PUBLIC_ITEM } },
    ...approvedStoreStages(),
    { $group: { _id: "$category" } },
    { $sort: { _id: 1 } },
    { $limit: MAX_CATEGORIES },
  ]);
  return rows.map((r) => r._id);
}

/**
 * One gift's page, or null if this viewer may not see it (wrong id, inactive, store not approved, another child's
 * private item, a house-store item that isn't this child's own).
 * `forKidId` = the child whose gift page this is. The CALLER must have checked that the child belongs to the signed-in
 * parent (the gift page 404s otherwise). Without it (e.g. the parent's surprise page) a private item never opens.
 */
export async function giftDetail(
  rawItemId: string,
  now = new Date(),
  { forKidId, favoritesOpen = false }: { forKidId?: string; favoritesOpen?: boolean } = {},
): Promise<GiftDetail | null> {
  const id = normalizeObjectId(rawItemId);
  if (!id) return null;
  const kidId = forKidId ? normalizeObjectId(forKidId) : null;
  await connectDb();
  const year = catalogYear(await getSeasonState(now));
  const [g] = await Item.aggregate<RawGift & { privateForKidId?: unknown; productKey?: string; favorite?: { source?: FavoriteSource; checkedAt?: Date } | null; store: { kind?: string } }>([
    { $match: { _id: toObjectId(id), seasonYear: year, status: "active", priceCents: { $gt: 0 } } },
    // Approved store, ANY kind here (the kind rule below needs to see it): a child's own private gift lives in the
    // house store.
    {
      $lookup: {
        from: "stores",
        localField: "storeId",
        foreignField: "_id",
        as: "store",
        pipeline: [{ $match: { status: "approved" } }, { $project: { _id: 0, name: 1, kind: 1 } }],
      },
    },
    { $unwind: "$store" },
    { $project: { name: 1, nameEs: 1, description: 1, category: 1, "photo.url": 1, priceCents: 1, inventory: 1, store: 1, privateForKidId: 1, productKey: 1, "favorite.source": 1, "favorite.checkedAt": 1 } },
  ]);
  if (!g) return null;
  // Private item: only its own child (fail closed without a kid).
  if (!privateItemVisibleTo(g.privateForKidId, kidId)) return null;
  // House store, PUBLIC item: only a real Kids' favorite listing (Item.favorite), and only when the caller says the
  // Elf Shop is open (S6: the page checks the kill switch, which lives in @repo/payments). Default closed, so the
  // parent's surprise page (and any other caller) shows "not found" for a guessed house item id.
  if (isPlatformStore(g.store.kind) && g.privateForKidId == null) {
    // Soft prices rule 8: no price-age rule here any more (the price is validated when the gift is funded).
    if (!favoritesOpen || !g.favorite?.source) return null;
    const wishedBy = g.productKey ? publicWishedBy((await wishedByCounts([g.productKey], year)).get(g.productKey) ?? 0) : null;
    return { ...toCard(g), description: g.description || undefined, favorite: g.favorite.source, ...(wishedBy ? { wishedBy } : {}) };
  }
  return { ...toCard(g), description: g.description || undefined };
}

export type WishRow = {
  id: string;
  itemId: string;
  name: string;
  storeName: string;
  photoUrl?: string;
  costCentipoints: number;
  fundedCentipoints: number;
  status: string;
  needsSubstitute: boolean;
  /** Parent may remove it now (still collecting magic AND season open). The engine re-checks. */
  removable: boolean;
  /** The gift page still opens (item active, store approved): otherwise show the name without a link. */
  viewable: boolean;
  /** Added by a parent as a surprise (owner 2026-11-08). Unless revealed, name/photo/store/itemId are blank. */
  surprise: boolean;
  /** The gift-wrapping part INSIDE costCentipoints (0 = none), so the page can say "includes N for gift wrapping". */
  wrapCentipoints: number;
  /**
   * Soft prices (Elf Shop gifts only, while still "active"): "checking" = it has all its Christmas Magic and waits
   * for its price check before it is secured (rule 7); "wentUp" = the price rose and it needs a little more.
   */
  priceState?: "checking" | "wentUp";
};

/**
 * `onList` = gifts counting toward the cap; `waiting` = Snap a Gift requests still waiting (each holds a slot too).
 * The list is full when `onList + waiting >= itemCap` (the engine's rule, slots.ts): pages MUST use both.
 */
export type KidWishList = { rows: WishRow[]; seasonOpen: boolean; onList: number; waiting: number };

/**
 * A kid's list for THIS season, in funding order (oldest first = the order new points fill it).
 * Scoped to the parent's own family; another family's kid id returns null.
 *
 * SURPRISE gifts are MASKED by default (maskSurprise: no name, photo, store or item id), because the kid pages
 * have no PIN. Only parent-PIN pages pass `{ reveal: true }`. Masking here, on the server, means a surprise never
 * reaches the child's browser, not even hidden in the page data.
 */
export async function kidWishList(
  parent: Parent,
  rawKidId: string,
  now = new Date(),
  { reveal = false }: { reveal?: boolean } = {},
): Promise<KidWishList | null> {
  const kidId = normalizeObjectId(rawKidId);
  const fid = await ownFamilyId(parent);
  if (!kidId || !fid) return null;
  await connectDb();
  if (!(await Kid.exists({ _id: kidId, familyId: fid, archivedAt: null }))) return null;
  const season = await getSeasonState(now);
  const seasonOpen = season.phase === "open";
  const rows = await WishListItem.aggregate<{
    _id: unknown;
    itemId: unknown;
    costCentipoints: number;
    fundedCentipoints: number;
    status: string;
    needsSubstitute?: boolean;
    surprise?: boolean;
    wrapCents?: number | null;
    soft?: boolean;
    priceCheckSince?: Date | null;
    priceUpAt?: Date | null;
    item?: { name: string; status?: string; photo?: { url?: string } | null };
    store?: { name: string; status?: string };
  }>([
    { $match: { kidId: toObjectId(kidId), seasonYear: season.year, status: { $ne: "removed" } } },
    { $sort: { createdAt: 1, _id: 1 } },
    { $limit: 100 },
    { $lookup: { from: "items", localField: "itemId", foreignField: "_id", as: "item", pipeline: [{ $project: { _id: 0, name: 1, status: 1, "photo.url": 1 } }] } },
    { $lookup: { from: "stores", localField: "storeId", foreignField: "_id", as: "store", pipeline: [{ $project: { _id: 0, name: 1, status: 1 } }] } },
    { $set: { item: { $first: "$item" }, store: { $first: "$store" } } },
  ]);
  const list = rows.map(
    (w): WishRow => ({
      id: String(w._id),
      itemId: String(w.itemId),
      name: w.item?.name ?? "",
      storeName: w.store?.name ?? "",
      photoUrl: w.item?.photo?.url || undefined,
      costCentipoints: w.costCentipoints,
      fundedCentipoints: w.fundedCentipoints,
      status: w.status,
      needsSubstitute: Boolean(w.needsSubstitute),
      removable: seasonOpen && isRemovable(w.status),
      viewable: w.item?.status === "active" && w.store?.status === "approved",
      surprise: Boolean(w.surprise),
      wrapCentipoints: itemPriceCentsToCentipoints(w.wrapCents ?? 0),
      ...(w.soft && w.status === "active"
        ? w.fundedCentipoints >= w.costCentipoints || w.priceCheckSince
          ? { priceState: "checking" as const }
          : w.priceUpAt
            ? { priceState: "wentUp" as const }
            : {}
        : {}),
    }),
  ).map((r) => (reveal ? r : maskSurprise(r)));
  // Same waiting count as the engine's cap check (slots.ts), so the "list is full" hint never disagrees with Add.
  const waiting = await waitingPhotoRequests(kidId, season.year);
  return { rows: list, seasonOpen, onList: list.filter((r) => countsTowardCap(r.status)).length, waiting };
}
