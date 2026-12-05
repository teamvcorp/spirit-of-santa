/**
 * Snap a Gift: shared, PURE rules (docs/plans/photo-gifts.md). CLIENT-SAFE (no secrets, no DB): the admin forms
 * import the retailer list, the server re-checks everything with the same functions.
 *
 * S3 (buying online) uses: the retailer allowlist, the product-link check, the vendor order-number rule, the
 * "absorb a small price rise" rule and the only text a retailer order may carry (`SoS-<ref>`).
 * S4 (the snap) adds: request statuses, the AI enums (verdicts, categories, blocked list, age grades, confidence),
 * reject reasons, stored-text caps, the opt-in consent version and the snap window (last snap day).
 *
 * Teaching note: why an ALLOWLIST of retailers (and of their web addresses)? Spirit of Santa buys these gifts itself
 * with a business card. Buying only first-party from a few big retailers keeps counterfeits and marketplace scams out,
 * and checking the link's host against the list means a pasted link can never send an admin to a look-alike site or a
 * `javascript:` URL.
 */
import { z } from "zod";
import { OBJECT_ID_RE } from "./ids.ts";
import { PHOTO_GIFT_ABSORB_CENTS, PHOTO_GIFT_BUFFER_BPS, PHOTO_GIFT_LISTING_DAYS, PHOTO_GIFT_RECALL_CHECK_DAYS, PHOTO_GIFT_SNAP_CLOSE_DAYS_BEFORE_FREEZE } from "./limits.ts";
import { calendarDateIn, isoDay, parseIsoDay, startOfDayInZone, type SeasonState } from "./season.ts";
import { DAY_MS } from "./time.ts";

/**
 * Owner list (2026-12-05): first-party sellers only. `hosts` = the exact web hosts a product link may use.
 * `imageHosts` (S5) = the retailer's OWN picture servers (CDNs) a seller picture may be downloaded from, in addition to
 * `hosts`. Our server fetches those pictures, so this list is also the SSRF fence: no other host is ever contacted
 * (see isRetailerImageUrl + @repo/storage/remote-image). Add a host here only after checking it belongs to the retailer.
 */
export const PHOTO_GIFT_RETAILERS = [
  { id: "amazon", name: "Amazon", hosts: ["www.amazon.com", "amazon.com"], imageHosts: ["m.media-amazon.com", "images-na.ssl-images-amazon.com"] },
  { id: "target", name: "Target", hosts: ["www.target.com", "target.com"], imageHosts: ["target.scene7.com"] },
  { id: "walmart", name: "Walmart", hosts: ["www.walmart.com", "walmart.com"], imageHosts: ["i5.walmartimages.com"] },
  { id: "bestbuy", name: "Best Buy", hosts: ["www.bestbuy.com", "bestbuy.com"], imageHosts: ["pisces.bbystatic.com"] },
  { id: "lego", name: "LEGO", hosts: ["www.lego.com", "lego.com"], imageHosts: [] },
  { id: "barnesnoble", name: "Barnes & Noble", hosts: ["www.barnesandnoble.com", "barnesandnoble.com"], imageHosts: ["prodimage.images-bn.com"] },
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

// ── S4: the snap (child photo → AI identify → request) ───────────────────────────────────────────────────────────

/**
 * What a parent agreed to when switching Snap a Gift on for a child (stored in Kid.photoGifts.consentVersion).
 * NEVER reuse a string: bump it whenever the opt-in wording changes (history below, like @repo/lib/family.ts).
 */
// snap-2026-12-05 (S4): first wording ("the photo goes to our AI provider to name the product; we never keep it").
export const PHOTO_GIFTS_CONSENT_VERSION = "snap-2026-12-05";

/** The stored consent record (Kid.photoGifts), as far as the checks below need it. */
export type SnapConsentRecord = { enabledAt?: Date | null; consentVersion?: string | null } | null | undefined;

/**
 * THE ONE "is this child opted in?" rule (S4 review): a record counts ONLY if it was given to the CURRENT wording.
 * Bumping PHOTO_GIFTS_CONSENT_VERSION therefore switches every older opt-in off for snapping until the parent reads
 * the new notice and confirms (COPPA: collection must rest on consent to the notice in force). Use it everywhere:
 * snap link/page, submitSnap's save transaction, the parent card and S5's add gate. Never test `enabledAt` alone.
 */
export function hasCurrentSnapConsent(rec: SnapConsentRecord): boolean {
  return Boolean(rec?.enabledAt) && rec?.consentVersion === PHOTO_GIFTS_CONSENT_VERSION;
}

/** A record exists but for OLDER wording: the parent card asks to confirm the new wording (snapping is off until then). */
export function snapConsentIsStale(rec: SnapConsentRecord): boolean {
  return Boolean(rec?.enabledAt) && rec?.consentVersion !== PHOTO_GIFTS_CONSENT_VERSION;
}

/**
 * Request life cycle (docs/plans/photo-gifts.md): pending_admin → (pending_parent) → ready_needs_magic | added;
 * or rejected / expired / cancelled (closed: purged PHOTO_GIFT_RETENTION_DAYS later).
 */
export const PHOTO_GIFT_STATUSES = ["pending_admin", "pending_parent", "ready_needs_magic", "added", "rejected", "expired", "cancelled"] as const;
export type PhotoGiftStatus = (typeof PHOTO_GIFT_STATUSES)[number];
/** Still waiting: each takes one of the child's wish-list slots (owner: "a pending request takes one of the 5"). */
export const PHOTO_GIFT_OPEN_STATUSES = ["pending_admin", "pending_parent", "ready_needs_magic"] as const satisfies readonly PhotoGiftStatus[];
/** Closed without a gift: the CHILD sees nothing; the TTL purge deletes them. */
export const PHOTO_GIFT_CLOSED_STATUSES = ["rejected", "expired", "cancelled"] as const satisfies readonly PhotoGiftStatus[];
export const isOpenPhotoGiftStatus = (s: unknown) => (PHOTO_GIFT_OPEN_STATUSES as readonly unknown[]).includes(s);

/**
 * The AI's answer, as ENUMS (the structured-output schema in @repo/vision and the PhotoGiftRequest model share these).
 * Teaching note: enums instead of free text mean the model can only pick from our words; whatever text is printed on
 * the photographed box can at most choose a wrong enum, never write a sentence into our database or a child's page.
 */
export const PHOTO_AI_VERDICTS = ["product", "not_product", "multiple_products", "unclear"] as const;
export const PHOTO_AI_CATEGORIES = ["toy", "game", "puzzle", "book", "art_craft", "sports", "outdoor", "electronics", "video_game", "clothing", "music", "baby", "other"] as const;
/** Never a Christmas Magic present (lawyer list in the plan): any of these forces a reject, whatever else it says. */
export const PHOTO_AI_BLOCKED = ["none", "weapon_or_replica", "vape_or_tobacco", "alcohol", "cannabis", "adult", "medicine", "gift_card_or_cash", "crypto", "digital_goods", "live_animal", "used_item", "other_unsafe"] as const;
export const PHOTO_AI_AGE_GRADES = ["0_2", "3_5", "6_8", "9_12", "13_plus", "all_ages", "unknown"] as const;
export const PHOTO_AI_CONFIDENCE = ["high", "medium", "low"] as const;
export type PhotoAiCategory = (typeof PHOTO_AI_CATEGORIES)[number];
export type PhotoAiAgeGrade = (typeof PHOTO_AI_AGE_GRADES)[number];
export type PhotoAiConfidence = (typeof PHOTO_AI_CONFIDENCE)[number];

/** Length caps for the stored AI text (the API's JSON schema can't enforce lengths: our Zod mirror cuts them). */
export const PHOTO_AI_BRAND_MAX = 60;
export const PHOTO_AI_NAME_MAX = 80;
export const PHOTO_AI_IDENTIFIERS_MAX = 5;
export const PHOTO_AI_IDENTIFIER_MAX = 40;
/** Model numbers, set numbers, ISBN/UPC digits: letters, digits, spaces, dots and dashes only. */
export const PHOTO_AI_IDENTIFIER_RE = /^[A-Za-z0-9 .-]{1,40}$/;

/**
 * Why a snap was refused (fixed EN/ES retake copy per reason; NOTHING is stored but an anonymous audit row).
 * refusal = the AI (and its fallback) declined; unsure = blurry / several items / cut off / unreadable answer.
 */
export const SNAP_REJECT_REASONS = ["person", "personal_text", "blocked", "not_product", "unsure", "refusal"] as const;
export type SnapRejectReason = (typeof SNAP_REJECT_REASONS)[number];

/** The AI fields we KEEP on a request (only after our own Zod check; the photo itself is never kept). */
export type PhotoAiFields = {
  category: PhotoAiCategory;
  screenPhoto: boolean;
  brand: string;
  productName: string;
  visibleIdentifiers: string[];
  ageGrade: PhotoAiAgeGrade;
  confidence: PhotoAiConfidence;
};

/** "YYYY-MM-DD" minus `days` (pure calendar arithmetic, no time zone involved). */
function isoDayMinus(iso: string, days: number): string {
  const d = parseIsoDay(iso);
  if (!d) throw new RangeError("not a YYYY-MM-DD day");
  const t = new Date(Date.UTC(d.year, d.month - 1, d.day - days));
  return isoDay({ year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate() });
}

/**
 * Can a child send a NEW photo now? Only while the season is OPEN (a force-freeze stops it too) AND on/before the
 * last snap day = freeze date − PHOTO_GIFT_SNAP_CLOSE_DAYS_BEFORE_FREEZE (Nov 15 with the default Dec 1 freeze).
 * `closesAt` = the first instant snaps are refused (start of the day after the last snap day, season time zone).
 */
export function snapWindow(state: Pick<SeasonState, "phase" | "dates">, now: Date = new Date()): { open: boolean; lastDay: string; closesAt: Date } {
  const lastDay = isoDayMinus(state.dates.freeze, PHOTO_GIFT_SNAP_CLOSE_DAYS_BEFORE_FREEZE);
  const closesAt = startOfDayInZone(isoDayMinus(state.dates.freeze, PHOTO_GIFT_SNAP_CLOSE_DAYS_BEFORE_FREEZE - 1));
  return { open: state.phase === "open" && now.getTime() < closesAt.getTime(), lastDay, closesAt };
}

// ── S5: the admin queue ("Find it", approve, reject, expiry) ─────────────────────────────────────────────────────────

/**
 * Bare domains the "Find it" web search / web fetch may use (Claude's `allowed_domains`; a bare domain also covers its
 * subdomains such as www.). Built from the SAME allowlist as product links, so the AI can only look at our retailers.
 */
export function retailerSearchDomains(): string[] {
  return [...new Set(PHOTO_GIFT_RETAILERS.flatMap((r) => r.hosts.map((h) => h.replace(/^www\./, ""))))];
}

/** Longest seller-picture link we accept (CDN links carry long size/format parameters). */
export const IMAGE_URL_MAX = 1000;

/**
 * May our SERVER download a seller picture from this link? (S5 SSRF fence.) https only, no user/password, no custom
 * port, at most IMAGE_URL_MAX characters, and the host EXACTLY one of THIS retailer's product hosts or picture hosts.
 * IP addresses, localhost, internal names and look-alike hosts all fail the exact-host check. The downloader
 * (@repo/storage/remote-image) re-checks every redirect hop with this same rule.
 */
export function isRetailerImageUrl(raw: unknown, retailer: RetailerId): boolean {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > IMAGE_URL_MAX) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port) return false;
  const r = PHOTO_GIFT_RETAILERS.find((x) => x.id === retailer);
  if (!r) return false;
  const host = u.hostname.toLowerCase();
  return ([...r.hosts, ...r.imageHosts] as readonly string[]).includes(host);
}

/**
 * THE price formula (owner: the AI never sets a price; the server computes it from admin-confirmed figures):
 *   price = ceil( (retail + tax/shipping) × (1 + buffer) ), in whole cents.
 * Integer arithmetic only (no float rounding): the buffer is in basis points (PHOTO_GIFT_BUFFER_BPS 1000 = 10%).
 * e.g. $99.99 + $8.00 = 10799 → 10799 × 11000 / 10000 = 11878.9 → 11879 ($118.79).
 */
export function photoGiftPriceCents(listPriceCents: number, taxShipCents: number, bufferBps: number = PHOTO_GIFT_BUFFER_BPS): number {
  for (const n of [listPriceCents, taxShipCents, bufferBps]) if (!Number.isSafeInteger(n) || n < 0) throw new RangeError("whole, non-negative numbers only");
  const base = listPriceCents + taxShipCents;
  return Math.floor((base * (10_000 + bufferBps) + 9_999) / 10_000);
}

/** Why the elves closed a request. The first five are the admin's Reject choices; the rest are set by the system. */
export const ADMIN_REJECT_REASONS = ["cant_buy", "not_allowed", "not_found", "duplicate", "other"] as const;
export type AdminRejectReason = (typeof ADMIN_REJECT_REASONS)[number];
export const PHOTO_GIFT_REJECT_REASONS = [...ADMIN_REJECT_REASONS, "over_parent_max", "season_closed", "parent_declined"] as const;
export type PhotoGiftRejectReason = (typeof PHOTO_GIFT_REJECT_REASONS)[number];

/**
 * Is a priced listing too old to add without a fresh look (plan §8)? A missing date counts as stale. ONE rule for the
 * add (tryAddReady), the admin's re-price form, the re-price compare-and-set and the child's tile.
 */
export function isListingStale(capturedAt: Date | string | null | undefined, now: Date = new Date()): boolean {
  if (!capturedAt) return true;
  return new Date(capturedAt).getTime() < now.getTime() - PHOTO_GIFT_LISTING_DAYS * DAY_MS;
}

/**
 * S5 review: the admin's CPSC recall check date ("YYYY-MM-DD", season time zone) is acceptable when it is today or at
 * most PHOTO_GIFT_RECALL_CHECK_DAYS days ago, and never in the future. ISO days compare correctly as strings.
 */
export function recallCheckIsRecent(day: string, now: Date = new Date()): boolean {
  if (!parseIsoDay(day)) return false;
  const today = isoDay(calendarDateIn(now));
  return day <= today && day >= isoDayMinus(today, PHOTO_GIFT_RECALL_CHECK_DAYS);
}

/** Longest admin-typed gift name (same as Item.name / nameEs). */
export const PHOTO_GIFT_TITLE_MAX = 120;

/**
 * The admin's Approve form, checked on the SERVER (Server Action AND the service). Money arrives in whole cents (the
 * action turns typed dollars into cents without float maths). The product link must belong to the chosen retailer;
 * a seller picture link (optional) must be on that retailer's own hosts (isRetailerImageUrl).
 */
export const approvePhotoGiftSchema = z
  .object({
    retailer: z.enum(RETAILER_IDS),
    productUrl: z.string().trim().max(PRODUCT_URL_MAX),
    title: z.string().trim().min(2).max(PHOTO_GIFT_TITLE_MAX),
    titleEs: z.string().trim().max(PHOTO_GIFT_TITLE_MAX).optional().transform((v) => (v ? v : undefined)),
    listPriceCents: z.number().int().min(1).max(MAX_ONLINE_COST_CENTS),
    taxShipCents: z.number().int().min(0).max(MAX_ONLINE_COST_CENTS),
    imageUrl: z.string().trim().max(IMAGE_URL_MAX).optional().transform((v) => (v ? v : undefined)),
    exactMatch: z.boolean(),
    shareFavorite: z.boolean(),
    /**
     * S5 review: what the admin's form was RENDERED for. "approve" may only move a pending_admin request; "reprice"
     * only a ready_needs_magic one whose listing is stale AND still holds `seenItemId` (the item the admin looked at).
     * A stale tab (another admin already approved it) therefore gets "changed" instead of silently re-pricing.
     */
    mode: z.enum(["approve", "reprice"]),
    seenItemId: z.string().regex(OBJECT_ID_RE).optional(),
    /** Plan §7: the 3 required attestations. `literal(true)` = the box must be ticked; recorded in the listing + audit. */
    ageSuitable: z.literal(true),
    notBlocked: z.literal(true),
    /** The day the admin checked CPSC recalls (YYYY-MM-DD); "recent" (recallCheckIsRecent) is checked with the service's clock. */
    recallCheckedOn: z.string().refine((d) => parseIsoDay(d) !== null, "not a YYYY-MM-DD day"),
  })
  .superRefine((v, ctx) => {
    if (v.mode === "reprice" && !v.seenItemId) ctx.addIssue({ code: "custom", path: ["seenItemId"], message: "a re-price names the item it replaces" });
    if (!isRetailerProductUrl(v.productUrl, v.retailer)) ctx.addIssue({ code: "custom", path: ["productUrl"], message: "not this retailer's product link" });
    if (v.imageUrl !== undefined && !isRetailerImageUrl(v.imageUrl, v.retailer)) ctx.addIssue({ code: "custom", path: ["imageUrl"], message: "not this retailer's picture link" });
    // Zod v4 still runs this refinement when a field above already failed: only price whole, non-negative numbers.
    const whole = [v.listPriceCents, v.taxShipCents].every((n) => Number.isSafeInteger(n) && n >= 0);
    if (whole && photoGiftPriceCents(v.listPriceCents, v.taxShipCents) > MAX_ONLINE_COST_CENTS) ctx.addIssue({ code: "custom", path: ["listPriceCents"], message: "too expensive (typo guard)" });
  });
export type ApprovePhotoGiftInput = z.infer<typeof approvePhotoGiftSchema>;

/** One "Find it" suggestion (S5). A SUGGESTION only: the admin confirms every field and the server prices it. */
export type FindCandidate = {
  retailer: RetailerId;
  url: string;
  title: string;
  /** What the page seemed to say. Never used as a price (owner: the AI never sets a price). */
  priceCents: number | null;
  /** Only kept when it passes isRetailerImageUrl for this retailer. */
  imageUrl: string | null;
  inStock: boolean | null;
};
