/**
 * PUBLIC PARTNERS PAGE data (owner 2026-11-18, docs/plans/founding-partners.md "Slice P"). SERVER-ONLY.
 *
 * ONE source: the same Store collection the store app and admin use (no second list of companies).
 * What the public may see, per store:
 *   invited  → "pending"     (we invited them, no answer yet)
 *   pending  → "processing"  (they signed up; in review)
 *   approved → "approved"    (live for families)
 *   declined → "declined"    (they said no: NAME ONLY, never their logo)
 *   rejected / suspended → NOT LISTED (our own decisions are not published)
 * Logos come only from the store's own upload (Store.logo, store app) = their permission.
 *
 * OUR OWN ELF SHOP (owner 2026-12-26: "we should have our gift shop available on the stores page just in case we
 * don't have others", then "no need to rebuild, just link to it"): Spirit of Santa's house store (Store.kind
 * "platform", @repo/stores/house-store) is the FIRST tile, always, so the page is never empty. It is read by its OWN
 * small query (`housePartner`), NOT by loosening partnerStoreFilter: the partner query below is unchanged, so the
 * order of the partner tiles, the pending / declined rules and the donor star work exactly as before, and the house
 * store stays out of every other place that filter guards (sign-in, payouts, emails, admin queue, engagement).
 * Its tile is marked `house: true`, always "approved" (shown only while the house store IS approved), never a donor.
 *
 * Christmas Magic donor (North Star): `christmasMagicDonorStoreIds` is the ONE place that decides it, from store-linked
 * gifts (≥ the admin threshold for ONE Christmas: this season, or next Christmas once a December gift is pooled for it). The star NEVER changes the order (hard rule): sorting ignores it.
 */
import "server-only";
import { connectDb, Payment, PlatformSettings, Store, toObjectId, trusted, User } from "@repo/db";
import { getSeasonYear } from "@repo/lib/season";
import { LISTED_STORE_STATUSES, orderPartners, publicPartnerStatus, type PartnerStatus } from "@repo/lib/partners";
import { PLATFORM_STORE_KIND } from "@repo/lib/store";
import { partnerStoreFilter } from "./house-store.ts";

export type { PartnerStatus };
const MAX_PARTNERS = 500;

export type Partner = {
  slug: string;
  name: string;
  status: PartnerStatus;
  logoUrl?: string;
  donor: boolean;
  /** true ONLY for Spirit of Santa's own Elf Shop (the first tile). Pages use it to show our own label, not "Approved". */
  house?: true;
};

/**
 * THE North Star rule (founding partners slice 3; one source of truth): stores whose store-linked Christmas Magic
 * gifts THIS season (badge resets Jan 1, owner) total at least the admin's threshold (Settings; none = no badges).
 * Counts only money that really arrived and stayed: succeeded, in the pool / shared / kept, never refunded, never
 * disputed. Recognition only: it never changes order, ranking or anything else (hard rule).
 */
/**
 * Which store gifts COUNT (badge and admin totals): arrived and stayed, for the given pool years (Payment.seasonYear =
 * the Christmas a gift is shared for). Aggregate stage (not sanitized).
 */
function countedStoreGifts(years: number[], storeId?: string) {
  return {
    purpose: "donation",
    status: "succeeded",
    seasonYear: { $in: years },
    storeId: storeId ? toObjectId(storeId) : { $exists: true, $ne: null },
    fulfilment: { $in: ["held", "credited", "retained"] },
    refundedCents: 0,
    "dispute.stripeDisputeId": { $exists: false },
  };
}

/**
 * Badge years at `now`: this season, plus NEXT Christmas (owner 2026-12-12: /donate and store gift links are open all
 * year, and from the Dec 1 share-out on a gift is pooled for next Christmas). Next year's pool can only hold gifts made
 * after this season's freeze, so looking at it all year needs no season read: it is simply empty until December.
 */
const badgeYears = (now: Date) => [getSeasonYear(now), getSeasonYear(now) + 1];

/** One store's counted Christmas Magic gifts for one Christmas (admin store page; default = this season). */
export async function storeSeasonGiftCents(storeId: string, now = new Date(), seasonYear = getSeasonYear(now)): Promise<number> {
  await connectDb();
  const [row] = await Payment.aggregate<{ cents: number }>([{ $match: countedStoreGifts([seasonYear], storeId) }, { $group: { _id: null, cents: { $sum: "$amountCents" } } }]);
  return row?.cents ?? 0;
}

export async function christmasMagicDonorStoreIds(now = new Date()): Promise<Set<string>> {
  await connectDb();
  const settings = await PlatformSettings.findOne({ key: "platform" }).select("donorBadgeCents").lean();
  const threshold = settings?.donorBadgeCents;
  if (typeof threshold !== "number" || threshold < 1) return new Set();
  // Summed PER CHRISTMAS (store, pool year), never across the two: the threshold is "gifts for one Christmas", so a
  // store that gave half this season and half for next Christmas doesn't reach it by adding them up. The badge for
  // this season still ends Jan 1 (owner); a December gift for next Christmas shows the star right away and keeps it.
  const rows = await Payment.aggregate<{ _id: { s: unknown } }>([
    { $match: countedStoreGifts(badgeYears(now)) },
    { $group: { _id: { s: "$storeId", y: "$seasonYear" }, cents: { $sum: "$amountCents" } } },
    { $match: { cents: { $gte: threshold } } },
  ]);
  return new Set(rows.map((r) => String(r._id.s)));
}

type Raw = { _id: unknown; slug: string; name: string; status: string; ownerUserId?: unknown; logo?: { url?: string } | null };
const FIELDS = "slug name status ownerUserId logo.url";

/**
 * Safety (review 2026-11-18): anyone can self-sign-up a store with ANY name. Such a "pending" store is listed only
 * once its owner has CONFIRMED their email (unconfirmed sign-ups are purged after 48 h and never shown). Logos show
 * only for APPROVED stores, so nothing an admin hasn't reviewed puts a picture on this children's site.
 */
async function publicRows(rows: Raw[]): Promise<Raw[]> {
  const owners = rows.filter((s) => s.status === "pending" && s.ownerUserId).map((s) => s.ownerUserId);
  const active = owners.length
    ? new Set((await User.find({ _id: trusted({ $in: owners }), status: "active" }).select("_id").lean()).map((u) => String(u._id)))
    : new Set<string>();
  return rows.filter((s) => s.status !== "pending" || (s.ownerUserId != null && active.has(String(s.ownerUserId))));
}

function toPartner(s: Raw, donors: Set<string>): Partner {
  const status = publicPartnerStatus(s.status) ?? "pending"; // the query only returns listed statuses
  return {
    slug: s.slug,
    name: s.name,
    status,
    // Logo only once approved (reviewed by an admin); a company that declined never shows one (owner 2026-11-18).
    ...(s.status === "approved" && s.logo?.url ? { logoUrl: s.logo.url } : {}),
    donor: status !== "declined" && donors.has(String(s._id)),
  };
}

/**
 * Spirit of Santa's own Elf Shop as a tile, or null when the house store does not exist (before the seed ran) or is
 * not approved (cannot happen through the apps; fail closed). `slug` (optional) = only if it is THIS slug.
 * A fixed filter (kind + status are our own constants; the slug is a string the caller already shape-checked), so
 * nothing from a URL can turn into a database operator. Never a donor: the house store receives no store-linked gifts,
 * and a star on our own shop would be Spirit of Santa thanking itself.
 */
async function housePartner(slug?: string): Promise<Partner | null> {
  const s = await Store.findOne({ kind: PLATFORM_STORE_KIND, status: "approved", ...(slug === undefined ? {} : { slug }) })
    .select("slug name logo.url")
    .lean<Pick<Raw, "slug" | "name" | "logo">>();
  if (!s) return null;
  return { slug: s.slug, name: s.name, status: "approved", ...(s.logo?.url ? { logoUrl: s.logo.url } : {}), donor: false, house: true };
}

/**
 * Our own Elf Shop FIRST (when it exists), then every listed company: approved first, then processing, pending,
 * declined; A→Z inside each. Never by donor.
 */
export async function listPartners(): Promise<Partner[]> {
  await connectDb();
  const [rows, donors, house] = await Promise.all([
    // The PARTNER query never returns the house store (Snap a Gift S1): its tile comes from housePartner() below.
    Store.find({ status: trusted({ $in: [...LISTED_STORE_STATUSES] }), ...partnerStoreFilter() })
      .select(FIELDS)
      .sort({ name: 1 })
      .limit(MAX_PARTNERS)
      .lean<Raw[]>(),
    christmasMagicDonorStoreIds(),
    housePartner(),
  ]);
  // One ordering rule for the partners (@repo/lib/partners, unit-tested: the donor star never changes it). Our own
  // shop is put in front AFTER that sort, so it can never change the partners' order either.
  const partners = orderPartners((await publicRows(rows)).map((s) => toPartner(s, donors)));
  return house ? [house, ...partners] : partners;
}

/** One listed company (or our own Elf Shop) by its slug (the tile's link), or null (unknown, rejected, suspended). */
export async function partnerBySlug(rawSlug: string): Promise<Partner | null> {
  if (!/^[a-z0-9-]{3,60}$/.test(rawSlug)) return null;
  await connectDb();
  const [s, donors] = await Promise.all([
    Store.findOne({ slug: rawSlug, status: trusted({ $in: [...LISTED_STORE_STATUSES] }), ...partnerStoreFilter() }).select(FIELDS).lean<Raw>(),
    christmasMagicDonorStoreIds(),
  ]);
  const [shown] = s ? await publicRows([s]) : [];
  if (shown) return toPartner(shown, donors);
  // Not a partner: is it our own Elf Shop's tile? (One more small read, only for a slug no partner has.)
  return housePartner(rawSlug);
}
