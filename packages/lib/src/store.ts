/**
 * Store rules shared by the store app, admin app and server. CLIENT-SAFE (the UI shows
 * wholesale estimates and category lists), but the SERVER recomputes and enforces all of it.
 */

/**
 * Store categories. Fixed keys (translated in messages as StoreCategories.<key>) so search
 * and filtering stay consistent across languages. "other" covers everything else.
 */
export const STORE_CATEGORIES = [
  "toys",
  "books",
  "games",
  "sports",
  "arts_crafts",
  "clothing",
  "music",
  "electronics",
  "outdoors",
  "other",
] as const;
export type StoreCategory = (typeof STORE_CATEGORIES)[number];

export function isStoreCategory(v: unknown): v is StoreCategory {
  return typeof v === "string" && (STORE_CATEGORIES as readonly string[]).includes(v);
}

/**
 * What kind of store a Store record is (Snap a Gift S1, docs/plans/photo-gifts.md):
 *  - "partner"  = a real business that signed up or was invited (every store before 2026-12-05).
 *  - "platform" = Spirit of Santa's OWN "house store" (the Elf Shop): items Spirit of Santa buys online itself
 *    (photo gifts). At most ONE exists (unique partial index). It must never look like a partner: no partners page,
 *    no store emails, no payouts, no admin store queue (`partnerStoreFilter()` in @repo/stores/house-store).
 * Old records have no `kind` field at all, so queries test "kind is NOT platform" (never "kind is partner").
 */
export const STORE_KINDS = ["partner", "platform"] as const;
export type StoreKind = (typeof STORE_KINDS)[number];
export const PLATFORM_STORE_KIND = "platform" satisfies StoreKind;

/** True only for the house store. Missing/unknown kind = an ordinary partner store (old records). */
export function isPlatformStore(kind: unknown): boolean {
  return kind === PLATFORM_STORE_KIND;
}

/** The house store's fixed name + slug (scripts/seed-house-store.ts creates it once). A proper name: not translated. */
export const HOUSE_STORE_NAME = "Spirit of Santa Elf Shop";
export const HOUSE_STORE_SLUG = "spirit-of-santa-elf-shop";

/**
 * May this child see this item? A PRIVATE item (Item.privateForKidId, made for one child's photo gift) is visible
 * ONLY on that child's own gift pages; every other item is visible to everyone. Ids compared as strings, so an
 * ObjectId and its hex string match. A missing kid id never matches a private item (fail closed).
 */
export function privateItemVisibleTo(privateForKidId: unknown, kidId: string | null | undefined): boolean {
  if (privateForKidId == null) return true;
  return !!kidId && String(privateForKidId) === kidId;
}

/**
 * Store statuses whose owner/reps may change the profile, photos, reps and items.
 * "rejected"/"suspended" stores are read-only; "invited" stores have no owner yet.
 * ONE list for every gate (service layer and dashboard UI) so they can't drift apart.
 */
export const EDITABLE_STORE_STATUSES = ["pending", "approved"] as const;

export function isStoreEditable(status: string): boolean {
  return (EDITABLE_STORE_STATUSES as readonly string[]).includes(status);
}

/**
 * Version of the store discount + guarantee agreement text (StoreAgreement messages).
 * Bump this whenever the wording changes; each store records the version it accepted.
 */
// History: 2026-11-05 (first) · 2026-11-07 (year-round: gifts held to December, ship by Dec 10, discount at receipt, Q1 catalogue).
export const STORE_AGREEMENT_VERSION = "2026-11-07";

/**
 * Discounts are integer BASIS POINTS (1 bp = 0.01%): 2000 = 20%, 1750 = 17.5%.
 * Integers avoid float rounding surprises in money maths (same reason prices are cents).
 * Agreed per store by an admin at approval (user decision 2026-11-05).
 */
export const MAX_DISCOUNT_BPS = 9000; // 90%: a typo guard, not a business target

/**
 * What Spirit of Santa owes the store for one item = retail minus the store's discount.
 * The store bills us this; we keep the difference (platform margin).
 * Rounded to the nearest cent (half up); both parties see the same number on screen.
 */
export function wholesaleCents(priceCents: number, discountBps: number): number {
  if (!Number.isSafeInteger(priceCents) || priceCents < 0) throw new RangeError("priceCents");
  if (!Number.isSafeInteger(discountBps) || discountBps < 0 || discountBps > MAX_DISCOUNT_BPS) {
    throw new RangeError("discountBps");
  }
  return Math.round((priceCents * (10_000 - discountBps)) / 10_000);
}

/** "20%" / "17.5%" for display. */
export function formatDiscount(discountBps: number): string {
  return `${(discountBps / 100).toString()}%`;
}
