/**
 * Elf Shop "add any time + stay year to year" (owner 2026-12-22, docs/plans/elf-shop-persist.md): the PURE rules.
 * No database, no "server-only": unit-tested in packages/stores/test/elf-shop-carry.test.ts.
 *
 *   shopAddSeason(season)            which season an admin's "Add to shop" goes into (and may children add it now?)
 *   carryOverFields(src, id, year)   exactly what the Jan 1 copy writes for ONE public Elf Shop item (or null = not copied)
 *
 * The database side (reading last season, the idempotent upserts, the "done" marker) is `copyElfShopCatalog` in
 * ./catalog-rollover.ts; the add itself is `addToShop` in @repo/families/elf-shop.
 *
 * Teaching note: keeping the DECISIONS in a pure function means the rule "a private one-child photo gift is never
 * copied" or "a hidden item stays hidden" can be proven by a fast test with plain objects, with no database at all.
 */
import { FAVORITE_STOCK } from "@repo/lib/limits";
import { checkedBarcode } from "@repo/lib/photo-gifts";
import type { SeasonPhase } from "@repo/lib/season";

/**
 * Where an admin's "Add to shop" goes: ALWAYS the season the calendar is in right now (`season.year`), whatever the
 * phase. Why not "next year" while the season is frozen or closed?
 *  - Dec 1 – Dec 25 (frozen) and Dec 26 – Dec 31 (closed): `season.year` is still THIS Christmas (N). The admin /shop
 *    page lists year N, so the new item shows up there at once (it can be checked, re-priced, un-shared). On Jan 1 the
 *    copy carries it into N+1 like every other item. Writing it straight into N+1 would hide it from the admin's own
 *    page for weeks and then collide with its own copy.
 *  - Jan 1 while "resetting" (before or after the copy ran): `season.year` is already the NEW year (N+1), so the item
 *    is written straight into the season it will be shown in. If the copy runs later, it sees the product is already
 *    listed (same productKey) and skips it.
 * So there is no moment where an added item can be left behind in an old season.
 *
 * kidsCanAddNow: children can only put things on a wish list while the season is OPEN (the wish-list engine checks that
 * itself; nothing here changes it). The admin page uses it to say "ready for when the season opens".
 */
export function shopAddSeason(season: { year: number; phase: SeasonPhase }): { seasonYear: number; kidsCanAddNow: boolean } {
  return { seasonYear: season.year, kidsCanAddNow: season.phase === "open" };
}

/**
 * Statuses of a PUBLIC Elf Shop item that carry over. "active" = shared; "hidden" = flagged by the daily price check
 * (copied STILL hidden, so it can't reappear for families until an admin re-prices it). NOT "archived": that is the
 * admin's "Stop sharing" = the owner's "unless I delete". NOT "draft" (house items are never drafts).
 */
export const ELF_SHOP_CARRY_STATUSES = ["active", "hidden"] as const;
type CarryStatus = (typeof ELF_SHOP_CARRY_STATUSES)[number];

/** The fields of last season's item the copy reads (ids are ObjectIds in real life: opaque here). */
export type CarrySource = {
  _id: unknown;
  status: string;
  name: string;
  nameEs?: string | null;
  description?: string | null;
  category?: string | null;
  photo?: { url?: string | null; pathname?: string | null } | null;
  priceCents?: number | null;
  retailer?: string | null;
  productUrl?: string | null;
  productKey?: string | null;
  /** Barcode number an admin bound to this item (docs/plans/upc-match.md). Most items have none. */
  upc?: string | null;
  ageGrade?: string | null;
  privateForKidId?: unknown;
  favorite?: {
    source?: string | null;
    checkedAt?: Date | null;
    listPriceCents?: number | null;
    taxShipCents?: number | null;
    bufferBps?: number | null;
    failCount?: number | null;
    flagReason?: string | null;
    flaggedAt?: Date | null;
    lastSeenCents?: number | null;
    addedBy?: unknown;
  } | null;
  /** Soft prices (2026-12-25): the retailer offers and the price state. Old items have neither. */
  offers?: Record<string, unknown>[] | null;
  soft?: { confirmedCents?: number | null; confirmedAt?: Date | null; checkedAt?: Date | null; pendingCents?: number | null; flagReason?: string | null; flaggedAt?: Date | null; failCount?: number | null } | null;
};

export type CarriedItem = {
  storeId: string;
  seasonYear: number;
  name: string;
  nameEs?: string;
  description?: string;
  category?: string;
  photo?: { url: string; pathname?: string };
  priceCents: number;
  inventory: number;
  status: CarryStatus;
  retailer?: string;
  productUrl?: string;
  productKey: string;
  upc?: string;
  ageGrade?: string;
  favorite: {
    source: string;
    checkedAt: Date;
    listPriceCents?: number;
    taxShipCents?: number;
    bufferBps?: number;
    failCount: number;
    flagReason?: string;
    flaggedAt?: Date;
    lastSeenCents?: number;
    addedBy?: unknown;
  };
  offers?: Record<string, unknown>[];
  soft?: { confirmedCents?: number; confirmedAt?: Date; checkedAt?: Date; pendingCents?: number; flagReason?: string; flaggedAt?: Date; failCount: number };
  stats: { views: number };
};

const isCarryStatus = (s: string): s is CarryStatus => (ELF_SHOP_CARRY_STATUSES as readonly string[]).includes(s);

/**
 * What the Jan 1 copy inserts for ONE item of last season, or null when the item must NOT be copied.
 *
 * Never copied (null):
 *  - a PRIVATE item (privateForKidId set): one child's own photo gift. It belongs to that child and that Christmas, and
 *    it falls under the privacy clean-up (photo-gift-cleanup.ts). This is checked here AND in the database filter.
 *  - an item without a `favorite` listing (not an Elf Shop item at all), without a productKey (it could not be told
 *    apart from another product: the unique index {seasonYear, productKey} needs it) or without a price;
 *  - an archived one (the admin stopped sharing it).
 *
 * Copied AS IS (nothing is made "fresher" than it really is):
 *  - price and the admin-typed figures it came from (retail, tax/shipping, buffer);
 *  - names (EN + ES), description, category, age band, retailer, product link + key;
 *  - the BARCODE number, when an admin bound one (docs/plans/upc-match.md). It identifies the product, not a season,
 *    so it must survive Jan 1: without it every binding would have to be typed again each year. NOTE: this function
 *    AND the `.select(...)` in catalog-rollover.ts copyElfShopCatalog are both explicit field lists; a new field
 *    missing from either one is silently dropped by the copy.
 *  - the picture: the SAME Blob file (url + pathname). No file is copied; a file is only ever deleted when no item
 *    points at it (photo-gift-cleanup.ts deleteFileIfUnused looks at every item of every season);
 *  - `favorite.checkedAt` (when a person or the daily check last confirmed the price). SAFETY: it is deliberately NOT
 *    reset to "today". Families only see, and children can only add, an item whose price was confirmed within
 *    PHOTO_GIFT_LISTING_DAYS (favoriteGate / kidsFavorites). A copy with an old check stays out of sight until the daily
 *    re-check re-reads the retailer page (or an admin re-prices it), exactly like an item nobody checked in-season.
 *  - the re-check flag (`flagReason`, `flaggedAt`, `lastSeenCents`, `failCount`) with status "hidden".
 *  - SOFT PRICES (2026-12-25): every retailer offer as it is (verdicts and read dates included) and the price state:
 *    the ADMIN-confirmed price (so the 20% automatic limit keeps its base across the year), the last check date, a
 *    pending "price_jump" review. NOT carried: `priorityAt` (no child of the new season is waiting on it yet) and
 *    `checkingAt` (a claim of a job that ran last year).
 *
 * Fresh for the new season:
 *  - inventory = FAVORITE_STOCK. The Elf Shop has no shelf (Spirit of Santa buys online when a gift is funded); the
 *    number only exists because the wish-list engine reserves one unit per gift. Last season's reservations are not
 *    this season's.
 *  - view stats start at 0.
 */
export function carryOverFields(src: CarrySource, houseId: string, year: number): CarriedItem | null {
  const fav = src.favorite;
  if (src.privateForKidId != null) return null;
  if (!fav?.source || !fav.checkedAt) return null;
  if (!isCarryStatus(src.status)) return null;
  if (!src.productKey || !src.priceCents || src.priceCents < 1) return null;
  // The barcode goes through the SAME check every writer uses, so the copy can only ever write the one canonical
  // spelling (a number saved before the canonical rule as "0" + UPC-A arrives as the UPC-A; junk is dropped).
  const upc = checkedBarcode(src.upc);
  return {
    storeId: houseId,
    seasonYear: year,
    name: src.name,
    ...(src.nameEs ? { nameEs: src.nameEs } : {}),
    ...(src.description ? { description: src.description } : {}),
    ...(src.category ? { category: src.category } : {}),
    ...(src.photo?.url ? { photo: { url: src.photo.url, ...(src.photo.pathname ? { pathname: src.photo.pathname } : {}) } } : {}),
    priceCents: src.priceCents,
    inventory: FAVORITE_STOCK,
    status: src.status,
    ...(src.retailer ? { retailer: src.retailer } : {}),
    ...(src.productUrl ? { productUrl: src.productUrl } : {}),
    productKey: src.productKey,
    ...(upc ? { upc } : {}),
    ...(src.ageGrade ? { ageGrade: src.ageGrade } : {}),
    favorite: {
      source: fav.source,
      checkedAt: fav.checkedAt,
      ...(fav.listPriceCents != null ? { listPriceCents: fav.listPriceCents } : {}),
      ...(fav.taxShipCents != null ? { taxShipCents: fav.taxShipCents } : {}),
      ...(fav.bufferBps != null ? { bufferBps: fav.bufferBps } : {}),
      failCount: fav.failCount ?? 0,
      ...(fav.flagReason ? { flagReason: fav.flagReason } : {}),
      ...(fav.flaggedAt ? { flaggedAt: fav.flaggedAt } : {}),
      ...(fav.lastSeenCents != null ? { lastSeenCents: fav.lastSeenCents } : {}),
      ...(fav.addedBy != null ? { addedBy: fav.addedBy } : {}),
    },
    ...(src.offers && src.offers.length > 0 ? { offers: src.offers.map((o) => ({ ...o })) } : {}),
    ...(src.soft
      ? {
          soft: {
            ...(src.soft.confirmedCents != null ? { confirmedCents: src.soft.confirmedCents } : {}),
            ...(src.soft.confirmedAt ? { confirmedAt: src.soft.confirmedAt } : {}),
            ...(src.soft.checkedAt ? { checkedAt: src.soft.checkedAt } : {}),
            ...(src.soft.pendingCents != null ? { pendingCents: src.soft.pendingCents } : {}),
            ...(src.soft.flagReason ? { flagReason: src.soft.flagReason } : {}),
            ...(src.soft.flaggedAt ? { flaggedAt: src.soft.flaggedAt } : {}),
            failCount: src.soft.failCount ?? 0,
          },
        }
      : {}),
    stats: { views: 0 },
  };
}

/**
 * For the copy's UNORDERED bulk write: how many upserts it made although some ops lost on a unique index (error
 * 11000 = "already there": a run at the same moment, or an admin adding the same product right now), or null when it
 * failed for ANY other reason (the caller then re-throws: the year must not be marked done).
 * The driver reports per-op failures in `writeErrors` (an array, or one object in older versions; the code sits on
 * the entry or on its `err`); a single failure can also arrive as a plain error with `code`.
 */
export function upsertsDespiteDuplicates(e: unknown): number | null {
  const err = e as { code?: number; writeErrors?: unknown; result?: { upsertedCount?: number } } | null | undefined;
  if (!err || typeof err !== "object") return null;
  const list = ([] as unknown[]).concat(err.writeErrors ?? []) as ({ code?: number; err?: { code?: number } } | null)[];
  if (list.length === 0) return err.code === 11000 ? (err.result?.upsertedCount ?? 0) : null;
  return list.every((w) => (w?.code ?? w?.err?.code) === 11000) ? (err.result?.upsertedCount ?? 0) : null;
}
