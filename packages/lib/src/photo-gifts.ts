/**
 * Snap a Gift: shared, PURE rules (docs/plans/photo-gifts.md). CLIENT-SAFE (no secrets, no DB): the admin forms
 * import the retailer list, the server re-checks everything with the same functions.
 *
 * S3 (buying online) uses: the retailer allowlist, the product-link check, the vendor order-number rule, the
 * "absorb a small price rise" rule and the only text a retailer order may carry (`SoS-<ref>`).
 * Later slices add the AI enums (categories, blocked list, verdicts, age grades, reject reasons) here too.
 *
 * Teaching note: why an ALLOWLIST of retailers (and of their web addresses)? Spirit of Santa buys these gifts itself
 * with a business card. Buying only first-party from a few big retailers keeps counterfeits and marketplace scams out,
 * and checking the link's host against the list means a pasted link can never send an admin to a look-alike site or a
 * `javascript:` URL.
 */
import { z } from "zod";
import { PHOTO_GIFT_ABSORB_CENTS } from "./limits.ts";

/** Owner list (2026-12-05): first-party sellers only. `hosts` = the exact web hosts a product link may use. */
export const PHOTO_GIFT_RETAILERS = [
  { id: "amazon", name: "Amazon", hosts: ["www.amazon.com", "amazon.com"] },
  { id: "target", name: "Target", hosts: ["www.target.com", "target.com"] },
  { id: "walmart", name: "Walmart", hosts: ["www.walmart.com", "walmart.com"] },
  { id: "bestbuy", name: "Best Buy", hosts: ["www.bestbuy.com", "bestbuy.com"] },
  { id: "lego", name: "LEGO", hosts: ["www.lego.com", "lego.com"] },
  { id: "barnesnoble", name: "Barnes & Noble", hosts: ["www.barnesandnoble.com", "barnesandnoble.com"] },
] as const;

export const RETAILER_IDS = PHOTO_GIFT_RETAILERS.map((r) => r.id) as [RetailerId, ...RetailerId[]];
export type RetailerId = (typeof PHOTO_GIFT_RETAILERS)[number]["id"];

export function isRetailerId(v: unknown): v is RetailerId {
  return typeof v === "string" && PHOTO_GIFT_RETAILERS.some((r) => r.id === v);
}

/** Display name of a retailer (brand names are not translated). Unknown → "". */
export function retailerName(id: unknown): string {
  return PHOTO_GIFT_RETAILERS.find((r) => r.id === id)?.name ?? "";
}

/** Longest product link we store (real retailer links are far shorter; tracking junk is not needed). */
export const PRODUCT_URL_MAX = 500;

/**
 * The retailer a product link belongs to, or null when the link is not acceptable:
 * https only, no user/password part, no custom port, host EXACTLY on the allowlist (no "amazon.com.evil.io"),
 * at most PRODUCT_URL_MAX characters. `retailer` given → the link must belong to THAT retailer.
 */
export function productUrlRetailer(raw: unknown, retailer?: RetailerId): RetailerId | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > PRODUCT_URL_MAX) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port) return null;
  const host = u.hostname.toLowerCase();
  const found = PHOTO_GIFT_RETAILERS.find((r) => (r.hosts as readonly string[]).includes(host));
  if (!found) return null;
  if (retailer && found.id !== retailer) return null;
  return found.id;
}

/** True when a product link is safe to store and to render as a link (see productUrlRetailer). */
export function isRetailerProductUrl(raw: unknown, retailer?: RetailerId): boolean {
  return productUrlRetailer(raw, retailer) !== null;
}

/**
 * The ONLY reference a retailer order may carry (owner rule): never a child's or family's name. Put it in the
 * order's gift message / PO / "name line 2" so the warehouse can match the package to its sort label.
 */
export function retailerOrderNote(ref: string): string {
  return `SoS-${ref}`;
}

/** Vendor order numbers as retailers print them: letters, digits and dashes, 1 to 40 characters. */
export const VENDOR_ORDER_REF_RE = /^[A-Za-z0-9-]{1,40}$/;

/** Most we ever record for one online purchase ($10,000): a typo guard, like MAX_PRICE_CENTS for items. */
export const MAX_ONLINE_COST_CENTS = 1_000_000;

/** "Mark bought" input, checked on the server (Server Action AND the fulfilment service). */
export const orderOnlineInputSchema = z.object({
  vendor: z.enum(RETAILER_IDS),
  vendorOrderRef: z.string().trim().regex(VENDOR_ORDER_REF_RE),
  actualCostCents: z.number().int().min(1).max(MAX_ONLINE_COST_CENTS),
});
export type OrderOnlineInput = z.infer<typeof orderOnlineInputSchema>;

/**
 * Highest actual cost Spirit of Santa pays for a gift priced `priceCents` (the child's Christmas Magic already spent):
 * the price plus PHOTO_GIFT_ABSORB_CENTS of a later price rise (owner default: $10). Above it the gift needs the
 * substitute flow (a later slice), so "Mark bought" refuses.
 */
export function maxOnlineCostCents(priceCents: number): number {
  return priceCents + PHOTO_GIFT_ABSORB_CENTS;
}

export function withinAbsorbLimit(priceCents: number, actualCostCents: number): boolean {
  return actualCostCents <= maxOnlineCostCents(priceCents);
}
