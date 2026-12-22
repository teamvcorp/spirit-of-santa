/**
 * S6 Kids' favorites: READ-ONLY listings of PUBLIC house-store items (docs/plans/photo-gifts.md, owner 2026-12-05).
 * SERVER-ONLY. Writes live in @repo/families/elf-shop (admin) and the engine (a kid's add).
 *
 * A Kids' favorite = an Item of the house store with NO privateForKidId and an `Item.favorite` listing (created when the
 * admin approves a child's photo request with "Share as a Kids' favorite", or by the admin's "Add to shop"). Families
 * see it ONLY while it is active, priced, this season's, and the CALLER checked the kill switch (the family page uses
 * photoGiftsSwitchOn from @repo/payments, which depends on this package, so it can't be read here).
 *
 * Never in the partner grid (catalog.ts partnerStoreFilter), /partners, store emails or payouts: those all filter the
 * house store out by store id/kind already (CODEMAP "Snap a Gift" S1).
 *
 * Privacy: a card carries a TOTAL only ("Wished by N kids", N ≥ PHOTO_GIFT_FAVORITE_MIN_COUNT, else nothing). The
 * private copies (one per asking child) are counted, never listed.
 */
import "server-only";
import { connectDb, Item, toObjectId, trusted } from "@repo/db";
import { ageGradesFor, isListingStale, isRetailerId, isRetailerProductUrl, type FavoriteFlagReason, type FavoriteSource, type RetailerId } from "@repo/lib/photo-gifts";
import { PHOTO_GIFT_LISTING_DAYS } from "@repo/lib/limits";
import { DAY_MS } from "@repo/lib/time";
import { getHouseStoreId } from "@repo/stores/house-store";
import { getSeasonState } from "@repo/stores/season";
import { toCard, type GiftCard, type GiftQuery } from "./catalog.ts";
import { publicWishedBy, wishedByCounts } from "./wished-by.ts";

/** Most favorites one section shows (no paging: the section is a showcase; filters narrow it). */
export const FAVORITES_SHOWN = 24;
/** Most public items read for one section (sorting "most wished" needs their totals before cutting to FAVORITES_SHOWN). */
const FAVORITES_READ = 300;

export type FavoriteCard = GiftCard & { favorite: FavoriteSource; retailer: RetailerId | null };

type RawFavorite = {
  _id: unknown;
  name: string;
  nameEs?: string;
  category?: string;
  photo?: { url?: string } | null;
  priceCents: number;
  inventory?: number | null;
  retailer?: string;
  productKey?: string;
  favorite: { source: FavoriteSource };
  store: { name: string };
};

/**
 * The "Kids' favorites" section of the gift browser. Applies the browser's search text, age and retailer filters and
 * its sort (price, name, most wished; "store" = by name). The CALLER decides whether the section shows at all (kill
 * switch on; no category / one-store filter, since favorites have neither).
 */
export async function kidsFavorites(query: Pick<GiftQuery, "q" | "age" | "retailer" | "sort">, now = new Date()): Promise<FavoriteCard[]> {
  await connectDb();
  const [{ year }, houseId] = await Promise.all([getSeasonState(now), getHouseStoreId()]);
  if (!houseId) return [];
  // $text must be in the FIRST $match. Values only (giftQuerySchema): never operators from the URL.
  const match: Record<string, unknown> = {
    storeId: toObjectId(houseId),
    seasonYear: year,
    status: "active",
    priceCents: { $gt: 0 },
    privateForKidId: null,
    "favorite.source": { $exists: true },
    // A price nobody confirmed within PHOTO_GIFT_LISTING_DAYS can't be added (favoriteGate), so it isn't shown either.
    "favorite.checkedAt": { $gte: new Date(now.getTime() - PHOTO_GIFT_LISTING_DAYS * DAY_MS) },
  };
  if (query.q) match.$text = { $search: query.q };
  if (query.age) match.ageGrade = { $in: ageGradesFor(query.age) };
  if (query.retailer) match.retailer = query.retailer;
  const rows = await Item.aggregate<RawFavorite>([
    { $match: match },
    // The house store must still be approved (its seed sets it; an admin can't change it, but fail closed anyway).
    { $lookup: { from: "stores", localField: "storeId", foreignField: "_id", as: "store", pipeline: [{ $match: { status: "approved" } }, { $project: { _id: 0, name: 1 } }] } },
    { $unwind: "$store" },
    { $sort: { _id: 1 } },
    { $limit: FAVORITES_READ },
    { $project: { name: 1, nameEs: 1, category: 1, "photo.url": 1, priceCents: 1, inventory: 1, retailer: 1, productKey: 1, "favorite.source": 1, store: 1 } },
  ]);
  const counts = await wishedByCounts(rows.flatMap((r) => (r.productKey ? [r.productKey] : [])), year);
  const total = (r: RawFavorite) => (r.productKey ? (counts.get(r.productKey) ?? 0) : 0);
  // The ORDER uses the same public total as the card (below the minimum = 0), so even the sort can't tell a family
  // that "1 or 2 children" want something (privacy rule: totals only, and only from PHOTO_GIFT_FAVORITE_MIN_COUNT up).
  const shown = (r: RawFavorite) => publicWishedBy(total(r)) ?? 0;
  const byName = (a: RawFavorite, b: RawFavorite) => a.name.localeCompare(b.name);
  const order: Record<GiftQuery["sort"], (a: RawFavorite, b: RawFavorite) => number> = {
    price_asc: (a, b) => a.priceCents - b.priceCents || byName(a, b),
    price_desc: (a, b) => b.priceCents - a.priceCents || byName(a, b),
    name: byName,
    store: byName,
    most_wished: (a, b) => shown(b) - shown(a) || a.priceCents - b.priceCents || byName(a, b),
  };
  return rows
    .sort(order[query.sort])
    .slice(0, FAVORITES_SHOWN)
    .map((r) => {
      const wishedBy = publicWishedBy(total(r));
      return { ...toCard(r), favorite: r.favorite.source, retailer: isRetailerId(r.retailer) ? r.retailer : null, ...(wishedBy ? { wishedBy } : {}) };
    });
}

// ── Admin: "Most wished" ranking + the shop list (totals only, never names) ──────────────────────────────────────

/** shared = public + active · flagged = hidden by the daily re-check · unshared = the admin took it off · none = no public listing. */
export type ShareState = "shared" | "flagged" | "unshared" | "none";

export type MostWishedRow = {
  productKey: string;
  name: string;
  retailer: RetailerId | null;
  /** The public listing's price, else the newest private copy's (cents). */
  priceCents: number;
  /** Admin-only link, re-checked against the allowlist (hand-made data never renders as a link). */
  productUrl: string | null;
  share: ShareState;
  publicItemId: string | null;
  /** Distinct children (list entries + approved requests). ADMIN page only: the exact number, no names. */
  kids: number;
};

type HouseItem = {
  _id: unknown;
  name: string;
  priceCents?: number;
  retailer?: string;
  productUrl?: string;
  productKey: string;
  status: string;
  privateForKidId?: unknown;
  favorite?: { source?: string } | null;
  createdAt: Date;
};

const MOST_WISHED_LIMIT = 200;

export const shareStateOf = (status: string, isPublic: boolean): ShareState =>
  !isPublic ? "none" : status === "active" ? "shared" : status === "hidden" ? "flagged" : "unshared";

/** Admin "Most wished" (S6): every house product this season, most children first. Fresh totals (no cache). */
export async function mostWished(now = new Date()): Promise<{ year: number; rows: MostWishedRow[] }> {
  await connectDb();
  const [{ year }, houseId] = await Promise.all([getSeasonState(now), getHouseStoreId()]);
  if (!houseId) return { year, rows: [] };
  const items = await Item.find({ storeId: houseId, seasonYear: year, productKey: trusted({ $type: "string" }) })
    .sort({ createdAt: -1 })
    .limit(5000)
    .select("name priceCents retailer productUrl productKey status privateForKidId favorite.source createdAt")
    .lean<HouseItem[]>();
  // One row per product: its public listing if there is one, else the newest private copy (sorted newest first).
  const byKey = new Map<string, HouseItem>();
  for (const it of items) {
    const cur = byKey.get(it.productKey);
    const isPublic = it.privateForKidId == null && !!it.favorite?.source;
    if (!cur || (isPublic && !(cur.privateForKidId == null && cur.favorite?.source))) byKey.set(it.productKey, it);
  }
  const counts = await wishedByCounts([...byKey.keys()], year, { fresh: true });
  const rows = [...byKey.values()].map((it): MostWishedRow => {
    const isPublic = it.privateForKidId == null && !!it.favorite?.source;
    const retailer = isRetailerId(it.retailer) ? it.retailer : null;
    return {
      productKey: it.productKey,
      name: it.name,
      retailer,
      priceCents: it.priceCents ?? 0,
      productUrl: retailer && isRetailerProductUrl(it.productUrl, retailer) ? it.productUrl! : null,
      share: shareStateOf(it.status, isPublic),
      publicItemId: isPublic ? String(it._id) : null,
      kids: counts.get(it.productKey) ?? 0,
    };
  });
  rows.sort((a, b) => b.kids - a.kids || a.name.localeCompare(b.name));
  return { year, rows: rows.slice(0, MOST_WISHED_LIMIT) };
}

export type ShopRow = {
  id: string;
  name: string;
  nameEs: string;
  retailer: RetailerId | null;
  productUrl: string | null;
  priceCents: number;
  listPriceCents: number;
  taxShipCents: number;
  share: ShareState;
  source: FavoriteSource;
  checkedAt: Date | null;
  /**
   * Shared, but families do NOT see it right now: its price check is older than PHOTO_GIFT_LISTING_DAYS
   * (isListingStale, the same rule as kidsFavorites and the add gate). It shows again after the daily re-check reaches
   * it or the admin re-prices it. Typical right after the Jan 1 copy (owner 2026-12-22: items stay year to year).
   */
  priceCheckDue: boolean;
  flagReason: FavoriteFlagReason | null;
  lastSeenCents: number | null;
  ageGrade: string | null;
  photoUrl: string | null;
  kids: number;
};

/**
 * Admin /shop: every PUBLIC house item this season, with fresh totals. Order = what needs the admin first: flagged
 * (hidden by the re-check), then shared ones whose price check is due (families can't see them), then the other shared
 * ones, then unshared.
 */
export async function adminShopItems(now = new Date()): Promise<ShopRow[]> {
  await connectDb();
  const [{ year }, houseId] = await Promise.all([getSeasonState(now), getHouseStoreId()]);
  if (!houseId) return [];
  const items = await Item.find({ storeId: houseId, seasonYear: year, privateForKidId: null, "favorite.source": trusted({ $type: "string" }) })
    .sort({ createdAt: -1 })
    .limit(1000)
    .select("name nameEs priceCents retailer productUrl productKey status favorite ageGrade photo.url")
    .lean<
      {
        _id: unknown;
        name: string;
        nameEs?: string;
        priceCents?: number;
        retailer?: string;
        productUrl?: string;
        productKey?: string;
        status: string;
        ageGrade?: string;
        photo?: { url?: string } | null;
        favorite: { source: FavoriteSource; checkedAt?: Date; listPriceCents?: number; taxShipCents?: number; flagReason?: FavoriteFlagReason; lastSeenCents?: number };
      }[]
    >();
  const counts = await wishedByCounts(items.flatMap((i) => (i.productKey ? [i.productKey] : [])), year, { fresh: true });
  const rank: Record<ShareState, number> = { flagged: 0, shared: 2, unshared: 3, none: 4 };
  const order = (r: ShopRow) => (r.priceCheckDue ? 1 : rank[r.share]);
  return items
    .map((i): ShopRow => {
      const retailer = isRetailerId(i.retailer) ? i.retailer : null;
      const share = shareStateOf(i.status, true);
      return {
        id: String(i._id),
        name: i.name,
        nameEs: i.nameEs ?? "",
        retailer,
        productUrl: retailer && isRetailerProductUrl(i.productUrl, retailer) ? i.productUrl! : null,
        priceCents: i.priceCents ?? 0,
        listPriceCents: i.favorite.listPriceCents ?? 0,
        taxShipCents: i.favorite.taxShipCents ?? 0,
        share,
        source: i.favorite.source,
        checkedAt: i.favorite.checkedAt ? new Date(i.favorite.checkedAt) : null,
        priceCheckDue: share === "shared" && isListingStale(i.favorite.checkedAt, now),
        flagReason: i.favorite.flagReason ?? null,
        lastSeenCents: i.favorite.lastSeenCents ?? null,
        ageGrade: i.ageGrade ?? null,
        photoUrl: i.photo?.url ?? null,
        kids: i.productKey ? (counts.get(i.productKey) ?? 0) : 0,
      };
    })
    .sort((a, b) => order(a) - order(b));
}
