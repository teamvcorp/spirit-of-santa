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
import { connectDb, Item, ShopCandidate, Store, toObjectId, trusted, WishListItem } from "@repo/db";
import { ageGradesFor, checkedBarcode, isRetailerId, isRetailerProductUrl, type FavoriteFlagReason, type FavoriteSource, type RetailerId } from "@repo/lib/photo-gifts";
import { offersOfItem, softPrice, type OfferIgnoredReason, type OfferVerdict } from "@repo/lib/soft-price";
import { escapeRegex } from "@repo/lib/regex";
import { getHouseStoreId } from "@repo/stores/house-store";
import { getSeasonState } from "@repo/stores/season";
import { catalogYear, toCard, type GiftCard, type GiftQuery } from "./catalog.ts";
import { publicWishedBy, wishedByCounts } from "./wished-by.ts";

/** Elf Shop gifts on one page of the gift browser (same as GIFTS_PER_PAGE). */
export const FAVORITES_PER_PAGE = 24;

export type FavoriteCard = GiftCard & { favorite: FavoriteSource; retailer: RetailerId | null };

/** `items` is empty past the last page (`pages`, 0 = nothing found): the CALLER decides what to show then. */
export type FavoritesPage = { items: FavoriteCard[]; total: number; pages: number };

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
export async function kidsFavoritesPage(query: Pick<GiftQuery, "q" | "age" | "retailer" | "sort" | "page">, now = new Date()): Promise<FavoritesPage> {
  await connectDb();
  const [season, houseId] = await Promise.all([getSeasonState(now), getHouseStoreId()]);
  if (!houseId) return { items: [], total: 0, pages: 0 };
  const year = catalogYear(season);
  // $text must be in the FIRST $match. Values only (giftQuerySchema): never operators from the URL.
  const match: Record<string, unknown> = {
    storeId: toObjectId(houseId),
    seasonYear: year,
    status: "active",
    priceCents: { $gt: 0 },
    privateForKidId: null,
    "favorite.source": { $exists: true },
    // Soft prices rule 8: no price-age filter any more. The price is validated when a gift is funded, not when it is browsed.
  };
  if (query.q) match.$text = { $search: query.q };
  if (query.age) match.ageGrade = { $in: ageGradesFor(query.age) };
  if (query.retailer) match.retailer = query.retailer;
  // The house store must still be approved (its seed sets it; an admin can't change it, but fail closed anyway).
  const store = await Store.findOne({ _id: houseId, status: "approved" }).select("name").lean<{ name: string }>();
  if (!store) return { items: [], total: 0, pages: 0 };
  const skip = (query.page - 1) * FAVORITES_PER_PAGE;
  const card = { name: 1, nameEs: 1, category: 1, "photo.url": 1, priceCents: 1, inventory: 1, retailer: 1, productKey: 1, "favorite.source": 1 } as const;
  const sorts = { price_asc: { priceCents: 1, name: 1, _id: 1 }, price_desc: { priceCents: -1, name: 1, _id: 1 }, name: { name: 1, _id: 1 }, store: { name: 1, _id: 1 } } as const;
  let rows: Omit<RawFavorite, "store">[];
  let total: number;
  if (query.sort !== "most_wished") {
    // The database sorts and cuts: only this page's gifts are read, however many thousand toys the shop holds.
    const [found] = await Item.aggregate<{ rows: Omit<RawFavorite, "store">[]; n: { n: number }[] }>([
      { $match: match },
      { $facet: { rows: [{ $sort: sorts[query.sort] }, { $skip: skip }, { $limit: FAVORITES_PER_PAGE }, { $project: card }], n: [{ $count: "n" }] } },
    ]).collation({ locale: "en", strength: 2 });
    rows = found?.rows ?? [];
    total = found?.n[0]?.n ?? 0;
  } else {
    // "Most wished" needs every gift's total before it can cut: a tiny row per gift, then the page's cards.
    // The ORDER uses the same public total as the card (below the minimum = 0), so even the sort can't tell a family
    // that "1 or 2 children" want something (privacy rule: totals only, and only from PHOTO_GIFT_FAVORITE_MIN_COUNT up).
    const all = await Item.aggregate<{ _id: unknown; name: string; priceCents: number; productKey?: string }>([{ $match: match }, { $project: { name: 1, priceCents: 1, productKey: 1 } }]);
    const every = await wishedByCounts(all.flatMap((r) => (r.productKey ? [r.productKey] : [])), year);
    const shown = (r: { productKey?: string }) => (r.productKey ? (publicWishedBy(every.get(r.productKey) ?? 0) ?? 0) : 0);
    all.sort((x, y) => shown(y) - shown(x) || x.priceCents - y.priceCents || x.name.localeCompare(y.name));
    total = all.length;
    const ids = all.slice(skip, skip + FAVORITES_PER_PAGE).map((r) => r._id);
    const found = await Item.aggregate<Omit<RawFavorite, "store">>([{ $match: { _id: { $in: ids } } }, { $project: card }]);
    const byId = new Map(found.map((r) => [String(r._id), r]));
    rows = ids.flatMap((id) => byId.get(String(id)) ?? []);
  }
  const counts = await wishedByCounts(rows.flatMap((r) => (r.productKey ? [r.productKey] : [])), year);
  const items = rows.map((r) => {
    const wishedBy = publicWishedBy(r.productKey ? (counts.get(r.productKey) ?? 0) : 0);
    return { ...toCard({ ...r, store: { name: store.name } }), favorite: r.favorite.source, retailer: isRetailerId(r.retailer) ? r.retailer : null, ...(wishedBy ? { wishedBy } : {}) };
  });
  return { items, total, pages: Math.ceil(total / FAVORITES_PER_PAGE) };
}

/** The first page's cards only. */
export const kidsFavorites = async (query: Omit<Parameters<typeof kidsFavoritesPage>[0], "page">, now = new Date()): Promise<FavoriteCard[]> => (await kidsFavoritesPage({ ...query, page: 1 }, now)).items;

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
  flagReason: FavoriteFlagReason | null;
  lastSeenCents: number | null;
  ageGrade: string | null;
  photoUrl: string | null;
  /** The uploaded toy list names a picture for this product (one click on /shop uses it). */
  listPicture: boolean;
  kids: number;
  /** The barcode number an admin bound to this item, or null (ADMIN page only; docs/plans/upc-match.md). */
  upc: string | null;
  /** Soft prices: every retailer offer of the item (an old one-link item shows its one link as one offer). */
  offers: ShopOffer[];
  /** The last price an admin confirmed (the 20% automatic limit is measured from it). */
  confirmedCents: number;
  /** price_jump: the price the check found; the admin accepts it or keeps the old one. */
  pendingCents: number | null;
  /** A child has enough Christmas Magic and waits for this item's price check (rule 7). */
  waitingCheck: boolean;
  /** How many children hold ALL the Magic for a gift of this item and wait for its price (check or admin review). */
  childrenWaiting: number;
  /** How many children have a gift of this item that came to need a little more (the price went up). */
  childrenCollecting: number;
};

/**
 * Per Elf Shop item: the children whose gift of it is still "active" (soft prices: waiting for the price, or
 * collecting after a rise). Counts only; the small partial index on active Elf Shop gifts serves it.
 */
export async function softRowCounts(year: number): Promise<Map<string, { waiting: number; collecting: number }>> {
  const rows = await WishListItem.find({ soft: true, status: "active", seasonYear: year })
    .limit(20_000)
    .select("itemId costCentipoints fundedCentipoints")
    .lean<{ itemId: unknown; costCentipoints: number; fundedCentipoints: number }[]>();
  const out = new Map<string, { waiting: number; collecting: number }>();
  for (const r of rows) {
    const c = out.get(String(r.itemId)) ?? { waiting: 0, collecting: 0 };
    if (r.fundedCentipoints >= r.costCentipoints) c.waiting += 1;
    else c.collecting += 1;
    out.set(String(r.itemId), c);
  }
  return out;
}

/** A child's PRIVATE photo-gift item that needs the admin: its price check flagged it, or a child waits on it. */
export type PrivateWaitingRow = { id: string; name: string; priceCents: number; confirmedCents: number; pendingCents: number | null; flagReason: FavoriteFlagReason | null; childrenWaiting: number; childrenCollecting: number };

/**
 * Admin /shop: one-child photo gifts with an ACTIVE gift row (waiting for its price or collecting) or a price flag
 * that a child is affected by. Never a child's or family's name: the item's product name, prices and counts only.
 */
export async function adminPrivateWaiting(now = new Date()): Promise<PrivateWaitingRow[]> {
  await connectDb();
  const [{ year }, houseId] = await Promise.all([getSeasonState(now), getHouseStoreId()]);
  if (!houseId) return [];
  const counts = await softRowCounts(year);
  if (counts.size === 0) return [];
  const items = await Item.find({ _id: trusted({ $in: [...counts.keys()] }), storeId: houseId, privateForKidId: trusted({ $ne: null }) })
    .limit(500)
    .select("name priceCents soft")
    .lean<{ _id: unknown; name: string; priceCents?: number; soft?: { confirmedCents?: number; pendingCents?: number; flagReason?: FavoriteFlagReason } }[]>();
  return items
    .map((i) => ({
      id: String(i._id),
      name: i.name,
      priceCents: i.priceCents ?? 0,
      confirmedCents: i.soft?.confirmedCents ?? i.priceCents ?? 0,
      pendingCents: i.soft?.pendingCents ?? null,
      flagReason: i.soft?.flagReason ?? null,
      childrenWaiting: counts.get(String(i._id))?.waiting ?? 0,
      childrenCollecting: counts.get(String(i._id))?.collecting ?? 0,
    }))
    .sort((a, b) => Number(!!b.flagReason) - Number(!!a.flagReason) || b.childrenWaiting - a.childrenWaiting);
}

/** One offer on the admin's item form. `ignored` = why it does not count toward the price right now (null = it counts). */
export type ShopOffer = {
  key: string;
  retailer: RetailerId;
  /** Re-checked against the allowlist: hand-made data never renders as a link. */
  url: string | null;
  listPriceCents: number | null;
  taxShipCents: number;
  lastSeenCents: number | null;
  checkedAt: Date | null;
  verdict: OfferVerdict;
  ignored: OfferIgnoredReason | null;
  /** This offer is the highest validated one: it sets the price. */
  setsPrice: boolean;
};

/**
 * Admin /shop: PUBLIC house items of this season, with fresh totals. Order = what needs the admin first: flagged (hidden
 * by a price check), then shared, then unshared. `ids` = only these items (one page of adminShopPage).
 */
export async function adminShopItems(now = new Date(), ids?: string[]): Promise<ShopRow[]> {
  await connectDb();
  const [{ year }, houseId] = await Promise.all([getSeasonState(now), getHouseStoreId()]);
  if (!houseId) return [];
  const items = await Item.find({ ...(ids ? { _id: trusted({ $in: ids }) } : {}), storeId: houseId, seasonYear: year, privateForKidId: null, "favorite.source": trusted({ $type: "string" }) })
    .sort({ createdAt: -1 })
    .limit(1000)
    .select("name nameEs priceCents retailer productUrl productKey upc status favorite ageGrade photo.url offers soft")
    .lean<
      {
        _id: unknown;
        name: string;
        nameEs?: string;
        priceCents?: number;
        retailer?: string;
        productUrl?: string;
        productKey?: string;
        upc?: string;
        status: string;
        ageGrade?: string;
        photo?: { url?: string } | null;
        favorite: { source: FavoriteSource; checkedAt?: Date; listPriceCents?: number; taxShipCents?: number; flagReason?: FavoriteFlagReason; lastSeenCents?: number };
        offers?: { retailer: string; url: string; key: string; listPriceCents?: number; taxShipCents?: number; checkedAt?: Date; verdict: string; lastSeenCents?: number }[];
        soft?: { confirmedCents?: number; pendingCents?: number; flagReason?: FavoriteFlagReason; priorityAt?: Date; checkedAt?: Date };
      }[]
    >();
  const keys = items.flatMap((i) => (i.productKey ? [i.productKey] : []));
  const [counts, active, withPicture] = await Promise.all([wishedByCounts(keys, year, { fresh: true }), softRowCounts(year), ShopCandidate.find({ _id: trusted({ $in: keys }), imageUrl: trusted({ $type: "string" }) }).select("_id").lean()]);
  const listed = new Set(withPicture.map((c) => c._id));
  const rank: Record<ShareState, number> = { flagged: 0, shared: 2, unshared: 3, none: 4 };
  // A flagged item a child is waiting on comes before every other one ("a child is waiting").
  const order = (r: ShopRow) => (r.share === "flagged" && r.childrenWaiting > 0 ? -1 : rank[r.share]);
  return items
    .map((i): ShopRow => {
      const retailer = isRetailerId(i.retailer) ? i.retailer : null;
      const share = shareStateOf(i.status, true);
      // The same pure rule as the price itself decides which offers count (no buffer needed to rank them).
      const offers = offersOfItem(i);
      const ranked = softPrice(offers, { buffer: { bps: 0, minCents: 0 }, now });
      const why = new Map(ranked.ignored.map((x) => [x.index, x.reason]));
      const checkedAt = i.soft?.checkedAt ?? i.favorite.checkedAt;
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
        checkedAt: checkedAt ? new Date(checkedAt) : null,
        flagReason: i.soft?.flagReason ?? i.favorite.flagReason ?? null,
        offers: offers.map((o, index) => ({
          key: o.key,
          retailer: o.retailer,
          url: isRetailerProductUrl(o.url, o.retailer) ? o.url : null,
          listPriceCents: o.listPriceCents,
          taxShipCents: o.taxShipCents,
          lastSeenCents: o.lastSeenCents ?? null,
          checkedAt: o.checkedAt ? new Date(o.checkedAt) : null,
          verdict: o.verdict,
          ignored: why.get(index) ?? null,
          setsPrice: ranked.ok && ranked.winner === index,
        })),
        confirmedCents: i.soft?.confirmedCents ?? i.priceCents ?? 0,
        pendingCents: i.soft?.pendingCents ?? null,
        waitingCheck: !!i.soft?.priorityAt,
        childrenWaiting: active.get(String(i._id))?.waiting ?? 0,
        childrenCollecting: active.get(String(i._id))?.collecting ?? 0,
        lastSeenCents: i.favorite.lastSeenCents ?? null,
        ageGrade: i.ageGrade ?? null,
        photoUrl: i.photo?.url ?? null,
        listPicture: !!i.productKey && listed.has(i.productKey),
        kids: i.productKey ? (counts.get(i.productKey) ?? 0) : 0,
        // Re-checked on the way out: hand-made data that is not a real barcode never reaches the page (or its form).
        upc: checkedBarcode(i.upc),
      };
    })
    .sort((a, b) => order(a) - order(b));
}

export const SHOP_ROWS_PER_PAGE = 25;
export type ShopPage = { rows: ShopRow[]; page: number; pages: number; /** matching the search and filter */ total: number; /** everything in the shop */ all: number; /** shared gifts that have no picture */ noPicture: number };

/**
 * One page of the admin's shop list, for a shop of thousands: a tiny row per item decides the order and the counts, then
 * only the page's own items are read in full. `noPicture` = only shared gifts without a picture (owner 2026-12-26).
 */
export async function adminShopPage(f: { q: string; page: number; noPicture: boolean }, now = new Date()): Promise<ShopPage> {
  await connectDb();
  const [{ year }, houseId] = await Promise.all([getSeasonState(now), getHouseStoreId()]);
  if (!houseId) return { rows: [], page: 1, pages: 1, total: 0, all: 0, noPicture: 0 };
  const base = { storeId: houseId, seasonYear: year, privateForKidId: null, "favorite.source": trusted({ $type: "string" as const }) };
  const bare = { status: "active" as const, "photo.url": trusted({ $exists: false }) };
  const text = f.q ? trusted({ $regex: escapeRegex(f.q), $options: "i" }) : null;
  const [light, all, noPicture, waiting] = await Promise.all([
    Item.find({ ...base, ...(f.noPicture ? bare : {}), ...(text ? { $or: [{ name: text }, { nameEs: text }] } : {}) })
      .sort({ createdAt: -1, _id: 1 })
      .select("status")
      .lean<{ _id: unknown; status: string }[]>(),
    Item.countDocuments(base),
    Item.countDocuments({ ...base, ...bare }),
    softRowCounts(year),
  ]);
  const rank: Record<ShareState, number> = { flagged: 1, shared: 2, unshared: 3, none: 4 };
  const order = (i: { _id: unknown; status: string }) => (i.status === "hidden" && (waiting.get(String(i._id))?.waiting ?? 0) > 0 ? 0 : rank[shareStateOf(i.status, true)]);
  light.sort((x, y) => order(x) - order(y));
  const pages = Math.max(1, Math.ceil(light.length / SHOP_ROWS_PER_PAGE));
  const page = Math.min(Math.max(1, f.page), pages);
  const ids = light.slice((page - 1) * SHOP_ROWS_PER_PAGE, page * SHOP_ROWS_PER_PAGE).map((i) => String(i._id));
  const byId = new Map((await adminShopItems(now, ids)).map((r) => [r.id, r]));
  return { rows: ids.flatMap((id) => byId.get(id) ?? []), page, pages, total: light.length, all, noPicture };
}
