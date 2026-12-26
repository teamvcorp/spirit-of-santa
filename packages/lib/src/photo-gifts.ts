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
 * `imagePrefixes` = for a picture host shared by many companies: only links that START with one of these are allowed.
 * Every store here is also searched by "Find it" (retailerSearchDomains): test a new one there first (one store that
 * blocks Anthropic's search makes EVERY search fail).
 */
export const PHOTO_GIFT_RETAILERS = [
  { id: "amazon", name: "Amazon", hosts: ["www.amazon.com", "amazon.com"], imageHosts: ["m.media-amazon.com", "images-na.ssl-images-amazon.com"] },
  { id: "target", name: "Target", hosts: ["www.target.com", "target.com"], imageHosts: ["target.scene7.com"] },
  { id: "walmart", name: "Walmart", hosts: ["www.walmart.com", "walmart.com"], imageHosts: ["i5.walmartimages.com"] },
  { id: "bestbuy", name: "Best Buy", hosts: ["www.bestbuy.com", "bestbuy.com"], imageHosts: ["pisces.bbystatic.com"] },
  { id: "lego", name: "LEGO", hosts: ["www.lego.com", "lego.com"], imageHosts: [] },
  { id: "barnesnoble", name: "Barnes & Noble", hosts: ["www.barnesandnoble.com", "barnesandnoble.com"], imageHosts: ["prodimage.images-bn.com"] },
  // Owner 2026-12-26 (docs/plans/toy-list.md): "we will just expand our stores".
  { id: "macys", name: "Macy's", hosts: ["www.macys.com", "macys.com"], imageHosts: ["slimages.macysassets.com"] },
  { id: "nordstrom", name: "Nordstrom", hosts: ["www.nordstrom.com", "nordstrom.com"], imageHosts: ["n.nordstrommedia.com"] },
  { id: "belk", name: "Belk", hosts: ["www.belk.com", "belk.com"], imageHosts: ["belk.scene7.com"] },
  // FAO's pictures are on Shopify's SHARED host: any shop can put files there, so only FAO's own folder is allowed.
  { id: "fao", name: "FAO Schwarz", hosts: ["faoschwarz.com", "www.faoschwarz.com"], imageHosts: [], imagePrefixes: ["https://cdn.shopify.com/s/files/1/2284/6393/"] },
  { id: "kohls", name: "Kohl's", hosts: ["www.kohls.com", "kohls.com"], imageHosts: ["media.kohlsimg.com"] },
  { id: "disneystore", name: "Disney Store", hosts: ["www.disneystore.com", "disneystore.com"], imageHosts: ["cdn-ssl.s7.shopdisney.com"] },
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
// snap-2026-12-05b (S7): + what is kept (product words only) and for how long, Kids' favorites (totals only), and a link
// to the Privacy Policy "Snap a Gift" section. Existing opt-ins become "stale": the parent confirms the new notice.
// WORDING PENDING LAWYER REVIEW (docs/legal/lawyer-packet.md §5c): any change it asks for = a new version here.
export const PHOTO_GIFTS_CONSENT_VERSION = "snap-2026-12-05b";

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
/** S6: the elves APPROVED it (an admin priced it): these count toward a product's "Wished by N kids" total. */
export const PHOTO_GIFT_APPROVED_STATUSES = ["pending_parent", "ready_needs_magic", "added"] as const satisfies readonly PhotoGiftStatus[];

/**
 * The AI's answer, as ENUMS (the structured-output schema in @repo/vision and the PhotoGiftRequest model share these).
 * Teaching note: enums instead of free text mean the model can only pick from our words; whatever text is printed on
 * the photographed box can at most choose a wrong enum, never write a sentence into our database or a child's page.
 */
export const PHOTO_AI_VERDICTS = ["product", "not_product", "multiple_products", "unclear"] as const;
export const PHOTO_AI_CATEGORIES = ["toy", "game", "puzzle", "book", "art_craft", "sports", "outdoor", "electronics", "video_game", "clothing", "music", "baby", "other"] as const;
/**
 * Never a Christmas Magic present (lawyer list in the plan). The AI only FLAGS these for the admin (owner 2026-12-26:
 * "that determination is for admin"); the admin's required "not a blocked category" tick is what keeps them out.
 */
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
export const SNAP_REJECT_REASONS = ["person", "personal_text", "not_product", "unsure", "refusal"] as const;
export type SnapRejectReason = (typeof SNAP_REJECT_REASONS)[number];

/**
 * WHAT TO FIX in the next picture (owner 2026-12-26: "give corrective feedback to user so the next image is
 * corrected"). The AI picks one of these fixed words; the child sees our own EN/ES sentence for it, never AI text.
 */
export const SNAP_HINTS = ["no_barcode", "wrong_code", "too_far", "blurry", "too_dark", "glare", "cut_off", "many_products", "no_product"] as const;
export type SnapHint = (typeof SNAP_HINTS)[number];

/**
 * Barcode first (owner 2026-12-25): which camera button the child used. "barcode" = the stripes with numbers on the
 * box (preferred: one number = one exact product, easy for the admin to verify), "product" = the present itself.
 *
 * NOT audit-only any more (docs/plans/upc-match.md Part B): the mode is recorded on the audit row AND it decides
 * whether the barcode shortcut may run (`mayMatchBarcode` below). Only the "barcode" button can take the shortcut
 * (a snapped barcode that is already on an Elf Shop toy puts that toy straight on the wish list). The "product" button
 * ALWAYS skips it and goes to the admin queue as before.
 * Teaching note: `mode` comes from the browser, and the house rule is "never trust client values". It is safe here
 * because of which way a lie can push: saying "product" only ever picks the careful path (a person checks), and
 * saying "barcode" gains nothing by itself: the number must pass the check digit and equal a number an admin saved on
 * exactly one Elf Shop item. Since 2026-12-26 the live scanner sends the NUMBER itself (read on the phone). A made-up
 * number gains nothing either: it can only add a toy the child could add with the shop's own "Add" button, by the same
 * money and slot rules, or put a request in the queue that an admin looks up. Every other rule (limits, consent, slots, money) is the same for both buttons.
 */
export const SNAP_MODES = ["barcode", "product"] as const;
export type SnapMode = (typeof SNAP_MODES)[number];

/**
 * A checked barcode number as we store it: UPC-A (12 digits) or EAN-13 / ISBN-13 (13 digits). The SHAPE only: the one
 * canonical spelling (an EAN-13 starting with "0" is stored as its 12-digit UPC-A) is `checkedBarcode`'s job.
 */
export const PHOTO_AI_UPC_RE = /^\d{12,13}$/;
/** Longest barcode text an admin may TYPE (13 digits plus a few spaces or dashes, as printed: "0 36000 29145 2"). */
export const BARCODE_INPUT_MAX = 20;

/**
 * A barcode number (read by the AI or typed by an admin), CHECKED and in its ONE stored form: spaces and dashes
 * removed, then it must be 12 or 13 digits whose last digit is the right GS1 check digit. Anything else → null (a
 * misread is never shown to the admin as a barcode).
 *
 * Teaching note (GS1 check digit): from the RIGHT, skipping the check digit itself, digits are weighted 3, 1, 3, 1…
 * The check digit makes the weighted sum a multiple of 10. It catches every single wrong digit and most swaps of two
 * neighbours; it is a typo guard, not a proof that the product exists (the admin still compares it with the page).
 *
 * ONE CANONICAL FORM (review 2026-12-26): the same stripes on a box can be written two ways. A 12-digit UPC-A
 * "036000291452" is, as an EAN-13, "0036000291452" (EAN-13 = "0" + UPC-A). Everything that compares barcodes compares
 * plain strings (Item.upc, barcodeHolder(s), PhotoGiftRequest.ai.upc, the future match), so two spellings of one
 * product would look like two products: a second "holder" could be saved, and a child's picture would not match.
 * So a 13-digit number that starts with "0" is returned as its 12-digit UPC-A form. The check digit stays right:
 * the weights are counted from the RIGHT, and a leading 0 adds 0 × weight to the sum. An EAN-13 that does not start
 * with 0 (most non-US products, and every ISBN-13 "978…") has no 12-digit form and is returned unchanged.
 * Because EVERY reader and writer goes through this function, the canonical form is the only one ever stored.
 */
export function checkedBarcode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const digits = raw.replace(/[\s-]/g, "");
  if (!PHOTO_AI_UPC_RE.test(digits) || /^0+$/.test(digits)) return null;
  let sum = 0;
  for (let i = digits.length - 2, weight = 3; i >= 0; i--, weight = 4 - weight) sum += Number(digits[i]) * weight;
  if ((10 - (sum % 10)) % 10 !== Number(digits[digits.length - 1])) return null;
  return digits.length === 13 && digits.startsWith("0") ? digits.slice(1) : digits;
}

/** The name stored for a barcode-only picture (no readable product name): language-neutral, admin sees the number. */
export const barcodeOnlyName = (upc: string) => `UPC ${upc}`;
/** The number inside a barcode-only name, or null for a real product name (pages then say "a barcode picture"). */
export const barcodeOnlyUpc = (name: string): string | null => /^UPC (\d{12,13})$/.exec(name)?.[1] ?? null;

/** The AI fields we KEEP on a request (only after our own Zod check; the photo itself is never kept). */
export type PhotoAiFields = {
  category: PhotoAiCategory;
  screenPhoto: boolean;
  brand: string;
  productName: string;
  visibleIdentifiers: string[];
  ageGrade: PhotoAiAgeGrade;
  confidence: PhotoAiConfidence;
  /** The AI thinks this may be on the never-a-present list. A warning for the admin only; absent = no concern. */
  flag?: Exclude<(typeof PHOTO_AI_BLOCKED)[number], "none">;
  /** A CHECKED barcode number (checkedBarcode), when the picture showed one. Absent on older requests. */
  upc?: string;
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

// ── Early Snap a Gift (owner 2026-12-25, docs/plans/snap-early-open.md) ─────────────────────────────────────────────
/*
 * "Let's open up the kids' Snap a Gift each year on Dec 26 so they can start adding gifts; everything else can start
 * Jan 1 like we planned." The season calendar itself does NOT change. These pure helpers are the ONE place that says
 * (a) may a child snap now, (b) which Christmas does that snap belong to, (c) is a request's season not open yet
 * (then an approval only PARKS it), (d) which requests the daily expiry keeps, (e) from when the waiting clocks count.
 * They all take the SeasonState from getSeasonState() (admin dates + the Jan 1 reset gate applied), never the clock
 * alone, so every server and page agrees on the same instant (Central-Time midnight).
 *
 * Phase by phase:
 *   open       snap until the last snap day (snapWindow)          → this Christmas (state.year)
 *   frozen     no snaps (Dec 1 - 25; also the admin's emergency freeze)
 *   closed     EARLY window (Dec 26 - 31, family site closed)     → NEXT Christmas (state.year + 1)
 *   resetting  EARLY window continues (Jan 1 until last season's reset is done: the calendar year already IS the new
 *              season, so state.year). Decision: snapping stays allowed here. A snap moves no Christmas Magic (it only
 *              stores the AI's product words), so the reset can't be disturbed by it, and a child who could snap on
 *              Dec 31 is not shut out for the hours before the Jan 1 job has run.
 */

export type SnapSeason = {
  /** May a child send a NEW photo right now? */
  open: boolean;
  /** True in the early window (closed week / Jan 1 reset wait): the snap's season is not open yet, nothing is added. */
  early: boolean;
  /** The Christmas a snap sent now belongs to (PhotoGiftRequest.seasonYear; its wish-list slot counts in THAT year). */
  seasonYear: number;
  /** This season's last snap day ("YYYY-MM-DD"). Only meaningful while `early` is false. */
  lastDay: string;
};

/** THE rule for "can a child snap now, and for which Christmas". Pure; unit-tested across Dec 25/26 and Dec 31/Jan 1. */
export function snapSeason(state: Pick<SeasonState, "phase" | "dates" | "year">, now: Date = new Date()): SnapSeason {
  const win = snapWindow(state, now);
  if (state.phase === "closed") return { open: true, early: true, seasonYear: state.year + 1, lastDay: win.lastDay };
  // A reset stuck past the last snap day (should never happen) must not keep snapping open into the freeze.
  if (state.phase === "resetting") return { open: now.getTime() < win.closesAt.getTime(), early: true, seasonYear: state.year, lastDay: win.lastDay };
  return { open: win.open, early: false, seasonYear: state.year, lastDay: win.lastDay };
}

/**
 * Barcode match (docs/plans/upc-match.md Part B, owner 2026-12-25: "when a toy is added to the gift shop it stays
 * there, snap gift follow same rules as others"): MAY this snap try the shortcut "the barcode is already on an Elf
 * Shop toy, so put that toy on the list like an ordinary Add tap"? → the checked barcode number to look up, or null.
 *
 * Pure, and deliberately narrow. ALL of these must hold:
 *  - the child used the BARCODE button (`mode`, see SNAP_MODES for why trusting it is the careful side);
 *  - the season phase is "open" (not the December freeze, the closed week or the Jan 1 reset);
 *  - the snap window is open (`open`), and it is NOT an early snap (`early`: that picture is for NEXT Christmas and
 *    nothing may go on a list or move Christmas Magic before that season opens);
 *  - the number passes `checkedBarcode` again (12 or 13 digits + check digit; the ONE canonical spelling).
 * null = no shortcut: the snap is saved as today's `pending_admin` request, unchanged. This function only says "may
 * try": whether a toy holds the number, and every Christmas Magic / slot / parent-maximum rule, is decided later by
 * the server (@repo/families/snap-match + the wish-list engine).
 */
export function mayMatchBarcode(s: { mode: SnapMode; phase: SeasonState["phase"]; open: boolean; early: boolean; upc: unknown }): string | null {
  if (s.mode !== "barcode" || s.phase !== "open" || !s.open || s.early) return null;
  return checkedBarcode(s.upc);
}

/** What a barcode match tells the child's snap screen (fixed kinds; see @repo/families/snap-match `SnapMatch`). */
export const SNAP_MATCH_KINDS = ["added", "listed", "inShop"] as const;
export type SnapMatchKind = (typeof SNAP_MATCH_KINDS)[number];

/**
 * PURE: what the wish-list engine's answer to the matched add means for the snap. null = "no shortcut": the snap is
 * saved as the normal `pending_admin` request.
 *  - ok                                   → "added"  (the toy is on the list; no request is saved)
 *  - alreadyListed                        → "listed" (the toy, or the child's own copy of it, is already there)
 *  - notEnoughMagic · overParentMax · cap → "inShop" (ordinary reasons a child's own Add tap would meet too: the toy's
 *    gift page explains each one and has the Add button; nothing is stored)
 *  - anything else (notFound, seasonNotOpen, itemUnavailable, soldOut, noPoints, or an engine answer added later
 *    that this list does not know) → null. An unknown answer goes to a person: that is the careful side.
 * It takes the error as a plain string on purpose, so this package does not depend on the engine's types.
 */
export function barcodeMatchOutcome(add: { ok: true } | { ok: false; error: string }): SnapMatchKind | null {
  if (add.ok) return "added";
  switch (add.error) {
    case "alreadyListed":
      return "listed";
    case "notEnoughMagic":
    case "overParentMax":
    case "cap":
      return "inShop";
    default:
      return null;
  }
}

/**
 * Is this request an EARLY snap whose season has not opened yet? (Sent in the closed week for next Christmas, or the
 * new year's reset is still running.) While true, NOTHING may be added to a wish list: an approval only parks the
 * request (ready_needs_magic) and the daily retry adds it once the season is open. Exact years only, so odd data
 * (a request dated years ahead) is never "parked" for ever: it is refused instead.
 */
export function snapSeasonPending(requestYear: number, state: Pick<SeasonState, "phase" | "year">): boolean {
  return (state.phase === "closed" && requestYear === state.year + 1) || (state.phase === "resetting" && requestYear === state.year);
}

/**
 * What an admin approval (or a parent's Yes, or "Try adding now") may do with a request right now:
 *  - "add":    its season is open: price it and try the add (every money rule is checked by the wish-list engine);
 *  - "park":   an early snap: price it, but add nothing yet;
 *  - "refuse": anything else (the December freeze, a request of an ended season).
 */
export function snapApprovalMode(requestYear: number, state: Pick<SeasonState, "phase" | "year">): "add" | "park" | "refuse" {
  if (snapSeasonPending(requestYear, state)) return "park";
  return state.phase === "open" && requestYear === state.year ? "add" : "refuse";
}

/**
 * The oldest season whose waiting requests the daily expiry KEEPS. Everything older is closed ("the season is over").
 *   open / resetting → this year's (state.year): last year's leftovers go;
 *   frozen / closed  → only NEXT year's (state.year + 1): at the freeze every request of this Christmas closes (lists
 *                      are fixed), but the early snaps of the closed week are for next Christmas and stay.
 */
export function oldestLiveSnapYear(state: Pick<SeasonState, "phase" | "year">): number {
  return state.phase === "open" || state.phase === "resetting" ? state.year : state.year + 1;
}

/**
 * The NEWEST season a waiting request can legitimately belong to right now. A snap is stored for exactly one season
 * at any moment (snapSeason: open / resetting → this year; closed → next year; frozen → none can be sent, and next
 * year is the first that will be), so this is the same year as oldestLiveSnapYear: there is one live year. It has its
 * own name because the expiry asks two different questions: "is its season over?" (older than the oldest) and "is it
 * dated in a season that can't exist yet?" (newer than the newest = odd data; it could never be added, so it is closed
 * rather than kept and retried for ever).
 */
export function newestLiveSnapYear(state: Pick<SeasonState, "phase" | "year">): number {
  return oldestLiveSnapYear(state);
}

/**
 * The "waited too long" clocks (PHOTO_GIFT_PENDING_DAYS / PHOTO_GIFT_READY_DAYS) count from the season's Jan 1 for an
 * early snap, so nothing expires before children can earn Christmas Magic: start = the later of `at` and Jan 1 of the
 * request's season (season time zone). For a snap sent during its own season this is simply `at`.
 */
export function snapClockStart(at: Date | string, seasonYear: number): Date {
  const seasonStart = startOfDayInZone(`${seasonYear}-01-01`);
  const t = new Date(at);
  return t.getTime() > seasonStart.getTime() ? t : seasonStart;
}

/**
 * The same rule as a DATABASE cutoff for the daily expiry of season `seasonYear`: a clock of `days` has run out for a
 * request whose own timestamp is before the returned date. null = the season is younger than `days`, so no clock of
 * that length can have run out yet (whatever the request's own timestamp says).
 */
export function snapExpiryCutoff(seasonYear: number, days: number, now: Date = new Date()): Date | null {
  const cutoff = new Date(now.getTime() - days * DAY_MS);
  return startOfDayInZone(`${seasonYear}-01-01`).getTime() < cutoff.getTime() ? cutoff : null;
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
  // `u.href` is the PARSED link ("/../" already resolved); an encoded slash (%2f, %5c) is NOT resolved, so it is refused.
  if ("imagePrefixes" in r && !/%2f|%5c/i.test(u.pathname) && r.imagePrefixes.some((p) => u.href.startsWith(p))) return true;
  return ([...r.hosts, ...r.imageHosts] as readonly string[]).includes(host);
}

/**
 * The ORIGINAL one-link price formula. Since soft prices (2026-12-25) every real price is computed by
 * @repo/lib/soft-price (softPrice / bufferedPriceCents) with the ADMIN-SET buffer from PlatformSettings; this function
 * is kept only as the forms' typo guard (checkTotal below) and for the tests that prove both give the same figure.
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
/** already_listed (S6 review): the child already has that toy on their list (as a Kids' favorite): one product, one slot. */
export const PHOTO_GIFT_REJECT_REASONS = [...ADMIN_REJECT_REASONS, "over_parent_max", "season_closed", "parent_declined", "already_listed"] as const;
export type PhotoGiftRejectReason = (typeof PHOTO_GIFT_REJECT_REASONS)[number];
/**
 * Closed requests the parent is NOT told "the elves couldn't get it" about (family notes + daily email): they said No
 * themselves, or the toy is already on the child's list. ONE list for both readers.
 */
export const PHOTO_GIFT_QUIET_REJECT_REASONS = ["parent_declined", "already_listed"] as const satisfies readonly PhotoGiftRejectReason[];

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
     * Barcode on Elf Shop items (owner 2026-12-25, docs/plans/upc-match.md): the admin's EXPLICIT tick "this barcode is
     * on this exact product". Only a boolean: the NUMBER is never read from the form. The server takes it from the
     * stored request (`ai.upc`), so a changed form can at most say yes or no, never choose which number is saved.
     * Default false: an older tab without the box (or any caller that leaves it out) never binds anything.
     */
    bindBarcode: z.boolean().optional().default(false),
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
    // S6: the same link / picture / typo-guard rules as "Add to shop" (one copy, below).
    checkListingLinks(v, ctx);
    checkTotal(v, ctx);
  });
export type ApprovePhotoGiftInput = z.infer<typeof approvePhotoGiftSchema>;

/**
 * "Buy from this store" (owner 2026-12-26): the admin confirms one SAVED search result. Only the link (which picks the
 * saved result), the money the admin saw and confirmed, and ONE tick travel; store, name and picture come from the
 * stored result. The tick's text covers all of approvePhotoGiftSchema's checks: exact product, age, allowed, recall today.
 */
export const buyFromStoreSchema = z.strictObject({
  url: z.string().min(1).max(PRODUCT_URL_MAX),
  listPriceCents: z.number().int().min(1).max(MAX_ONLINE_COST_CENTS),
  taxShipCents: z.number().int().min(0).max(MAX_ONLINE_COST_CENTS),
  checked: z.literal(true),
});

/** One store search suggestion (S5). A SUGGESTION only: the admin confirms it and the server prices it. */
export type FindCandidate = {
  retailer: RetailerId;
  url: string;
  title: string;
  /** What the page seemed to say. Fills the price box the admin confirms; never a price by itself (the AI never sets one). */
  priceCents: number | null;
  /** Only kept when it passes isRetailerImageUrl for this retailer. */
  imageUrl: string | null;
  inStock: boolean | null;
};

// ── S6: Kids' favorites + the Elf Shop (admin "Add to shop", filters, daily price re-check) ─────────────────────────

/**
 * Stable identity of ONE retailer product, so the same toy asked for by many children (each child has a private
 * item) and its one PUBLIC "Kids' favorite" listing can be matched and counted: `<retailer>:<path>`.
 *  - Only an allowlisted product link has a key (else null).
 *  - Host spelling (www. or not), the query string (tracking junk) and the #fragment are dropped; a trailing slash too.
 *  - Lower-cased (retailers treat paths case-insensitively for products; a rare collision only merges two totals).
 *  - Each retailer's own PRODUCT ID replaces the SEO slug / locale (S6 review: one toy linked two ways must never
 *    become two public listings, or two funded slots on one child's list):
 *      Amazon   "/<slug>/dp/<ASIN>/...", "/gp/product/<ASIN>"  → "/dp/<asin>"
 *      Walmart  "/ip/<slug>/<id>", "/ip/<id>"                   → "/ip/<id>"
 *      Target   "/p/<slug>/-/A-<tcin>"                          → "/a-<tcin>"
 *      Best Buy "/site/<slug>/<sku>.p", "/product/<slug>/<code>" → "/sku/<sku>", "/product/<code>"
 *      LEGO     "/<xx-yy>/product/<slug>-<set number>"          → "/product/<set number>" (locale + slug dropped)
 *      B&N      "/w/<slug>/<id>" (+ ?ean=<13 digits>)            → "/ean/<ean>", else "/w/<id>" (the EAN = one edition)
 *      Macy's   "/shop/product/<slug>?ID=<id>"                  → "/id/<id>"
 *      Nordstrom "/s/<slug>/<id>"                               → "/s/<id>"
 *      Belk     "/p/<slug>/<code>.html"                         → "/p/<code>"
 *      FAO      "/collections/<name>/products/<handle>"         → "/products/<handle>"
 *      Kohl's   "/product/prd-<id>/<slug>.jsp"                  → "/prd/<id>"
 *      Disney   "/<slug>-<12 digits>.html"                      → "/<12 digits>"
 *    A link that doesn't match its retailer's pattern keeps the whole path (still a valid, if less merged, key).
 */
export function productKey(raw: unknown): string | null {
  const retailer = productUrlRetailer(raw);
  if (!retailer) return null;
  const url = new URL(raw as string);
  let path = url.pathname.toLowerCase().replace(/\/+$/, "");
  const id = (re: RegExp) => re.exec(path)?.[1];
  switch (retailer) {
    case "amazon": {
      const asin = id(/\/(?:dp|gp\/product)\/([a-z0-9]{10})(?:\/|$)/);
      if (asin) path = `/dp/${asin}`;
      break;
    }
    case "walmart": {
      const item = id(/^\/ip\/(?:[^/]+\/)?(\d{5,15})$/);
      if (item) path = `/ip/${item}`;
      break;
    }
    case "target": {
      const tcin = id(/\/a-(\d{5,12})$/);
      if (tcin) path = `/a-${tcin}`;
      break;
    }
    case "bestbuy": {
      const sku = id(/^\/site\/(?:[^/]+\/)?(\d{5,10})\.p$/);
      const code = id(/^\/product\/[^/]+\/([a-z0-9]{6,16})$/);
      if (sku) path = `/sku/${sku}`;
      else if (code) path = `/product/${code}`;
      break;
    }
    case "lego": {
      const set = id(/^(?:\/[a-z]{2}-[a-z]{2})?\/product\/(?:[^/]*-)?(\d{4,8})$/);
      if (set) path = `/product/${set}`;
      else path = path.replace(/^\/[a-z]{2}-[a-z]{2}(?=\/)/, "");
      break;
    }
    case "barnesnoble": {
      const ean = url.searchParams.get("ean");
      const work = id(/^\/w\/(?:[^/]+\/)?(\d{6,15})$/);
      if (ean && /^\d{13}$/.test(ean)) path = `/ean/${ean}`;
      else if (work) path = `/w/${work}`;
      break;
    }
    case "macys": {
      const item = url.searchParams.get("ID") ?? url.searchParams.get("id");
      if (item && /^\d{4,12}$/.test(item)) path = `/id/${item}`;
      break;
    }
    case "nordstrom": {
      const item = id(/^\/s\/(?:[^/]+\/)?(\d{5,12})$/);
      if (item) path = `/s/${item}`;
      break;
    }
    case "belk": {
      const code = id(/^\/p\/(?:[^/]+\/)?([a-z0-9]{6,30})\.html$/);
      if (code) path = `/p/${code}`;
      break;
    }
    case "fao": {
      const handle = id(/\/products\/([^/]+)$/);
      if (handle) path = `/products/${handle}`;
      break;
    }
    case "kohls": {
      const prd = id(/^\/product\/prd-(\d{4,12})(?:\/|$)/);
      if (prd) path = `/prd/${prd}`;
      break;
    }
    case "disneystore": {
      const item = id(/-(\d{10,14})\.html$/);
      if (item) path = `/${item}`;
      break;
    }
  }
  return `${retailer}:${path || "/"}`;
}

/** Age bands a family can filter the gift browser by (an item's `ageGrade`, minus "unknown" / "all_ages"). */
export const GIFT_AGE_FILTERS = ["0_2", "3_5", "6_8", "9_12", "13_plus"] as const;
export type GiftAgeFilter = (typeof GIFT_AGE_FILTERS)[number];
/** Item.ageGrade values an age filter keeps: its own band, plus items marked "all ages". */
export function ageGradesFor(filter: GiftAgeFilter): string[] {
  return [filter, "all_ages"];
}

/**
 * Why a price check hid a house item for the admin's review on /shop. Soft prices (2026-12-25) added the last two:
 * price_jump = the validated price moved further than SOFT_PRICE_AUTO_MOVE_BPS from the admin-confirmed one (the old
 * price stays until an admin accepts); no_valid_offer = no retailer offer passed validation. over_price is only found
 * on items flagged before soft prices.
 */
export const FAVORITE_FLAG_REASONS = ["over_price", "out_of_stock", "fetch_failed", "price_jump", "no_valid_offer"] as const;
export type FavoriteFlagReason = (typeof FAVORITE_FLAG_REASONS)[number];
/** Where a public house item came from: an approved child's photo request, or the admin's "Add to shop". */
export const FAVORITE_SOURCES = ["request", "shop"] as const;
export type FavoriteSource = (typeof FAVORITE_SOURCES)[number];

/** The link / picture / typo-guard rules shared by every admin listing form (approve, Add to shop, re-price). */
function checkListingLinks(v: { retailer: RetailerId; productUrl: string; imageUrl?: string }, ctx: z.RefinementCtx) {
  if (!isRetailerProductUrl(v.productUrl, v.retailer)) ctx.addIssue({ code: "custom", path: ["productUrl"], message: "not this retailer's product link" });
  if (v.imageUrl !== undefined && !isRetailerImageUrl(v.imageUrl, v.retailer)) ctx.addIssue({ code: "custom", path: ["imageUrl"], message: "not this retailer's picture link" });
}
function checkTotal(v: { listPriceCents: number; taxShipCents: number }, ctx: z.RefinementCtx) {
  // Zod v4 still runs a refinement when a field above already failed: only price whole, non-negative numbers.
  const whole = [v.listPriceCents, v.taxShipCents].every((n) => Number.isSafeInteger(n) && n >= 0);
  if (whole && photoGiftPriceCents(v.listPriceCents, v.taxShipCents) > MAX_ONLINE_COST_CENTS) ctx.addIssue({ code: "custom", path: ["listPriceCents"], message: "too expensive (typo guard)" });
}

/**
 * The admin's "Add to shop" form (S6, owner 2026-12-05): a PUBLIC house-store item WITHOUT a child's request. Same
 * rules as an approval: allowlisted link of that retailer, picture on its hosts, server price from typed cents, and
 * the safety attestations (no age-suitable tick: there is no child; the AGE GRADE is chosen instead and shown to
 * families through the age filter).
 */
export const addToShopSchema = z
  .object({
    retailer: z.enum(RETAILER_IDS),
    productUrl: z.string().trim().max(PRODUCT_URL_MAX),
    title: z.string().trim().min(2).max(PHOTO_GIFT_TITLE_MAX),
    titleEs: z.string().trim().max(PHOTO_GIFT_TITLE_MAX).optional().transform((v) => (v ? v : undefined)),
    listPriceCents: z.number().int().min(1).max(MAX_ONLINE_COST_CENTS),
    taxShipCents: z.number().int().min(0).max(MAX_ONLINE_COST_CENTS),
    imageUrl: z.string().trim().max(IMAGE_URL_MAX).optional().transform((v) => (v ? v : undefined)),
    ageGrade: z.enum(PHOTO_AI_AGE_GRADES),
    /**
     * Optional barcode number from the box (docs/plans/upc-match.md). Typed by an admin, so spaces and dashes are
     * allowed here; it must pass `checkedBarcode` (12 or 13 digits + the GS1 check digit). The service stores the
     * CLEANED digits (`checkedBarcode(v.upc)`), never this raw text. Blank = no barcode.
     */
    upc: z.string().trim().max(BARCODE_INPUT_MAX).optional().transform((v) => (v ? v : undefined)),
    notBlocked: z.literal(true),
    inStock: z.literal(true),
    recallCheckedOn: z.string().refine((d) => parseIsoDay(d) !== null, "not a YYYY-MM-DD day"),
  })
  .superRefine((v, ctx) => {
    checkListingLinks(v, ctx);
    checkTotal(v, ctx);
    if (v.upc !== undefined && !checkedBarcode(v.upc)) ctx.addIssue({ code: "custom", path: ["upc"], message: "not a valid barcode number" });
  });
export type AddToShopInput = z.infer<typeof addToShopSchema>;

/**
 * Set / change / clear the barcode of ONE public Elf Shop item on the admin's /shop page (docs/plans/upc-match.md).
 *  - `upc`     what the admin typed. Blank = CLEAR. Otherwise it must pass `checkedBarcode`; the parsed value is the
 *              cleaned digits (or null for a clear), so the service never sees the raw text.
 *  - `seenUpc` the number the admin's page SHOWED for this item (blank = it showed none). The service compares it
 *              with the stored value and refuses ("changed") when they differ.
 *
 * Teaching note (compare-and-set): two admins can have the same page open. Without `seenUpc`, the slower one would
 * silently overwrite or remove a number the other just saved. Sending "what I saw" lets the server spot that and ask
 * for a reload instead. It is the same idea as `seenPriceCents` on the re-price form.
 */
export const shopBarcodeSchema = z
  .object({
    itemId: z.string().regex(OBJECT_ID_RE),
    upc: z.string().trim().max(BARCODE_INPUT_MAX),
    // What we stored is always clean digits, so the echo of it must be too (anything else is a tampered form).
    seenUpc: z.string().trim().max(BARCODE_INPUT_MAX).refine((v) => v === "" || PHOTO_AI_UPC_RE.test(v), "not a stored barcode"),
  })
  .superRefine((v, ctx) => {
    if (v.upc !== "" && !checkedBarcode(v.upc)) ctx.addIssue({ code: "custom", path: ["upc"], message: "not a valid barcode number" });
  })
  .transform((v) => ({ itemId: v.itemId, upc: v.upc === "" ? null : checkedBarcode(v.upc), seenUpc: v.seenUpc === "" ? null : v.seenUpc }));
export type ShopBarcodeInput = z.infer<typeof shopBarcodeSchema>;

/**
 * Re-price a public house item (S6): the admin checked the retailer page again (after the daily job flagged it, or
 * any time). `seenPriceCents` = the price the admin's page showed: compare-and-set, so a stale tab never overwrites a
 * newer price. In stock + a recent recall check are required again.
 */
export const favoriteRepriceSchema = z
  .object({
    listPriceCents: z.number().int().min(1).max(MAX_ONLINE_COST_CENTS),
    taxShipCents: z.number().int().min(0).max(MAX_ONLINE_COST_CENTS),
    seenPriceCents: z.number().int().min(1).max(MAX_ONLINE_COST_CENTS * 2),
    inStock: z.literal(true),
    recallCheckedOn: z.string().refine((d) => parseIsoDay(d) !== null, "not a YYYY-MM-DD day"),
  })
  .superRefine(checkTotal);
export type FavoriteRepriceInput = z.infer<typeof favoriteRepriceSchema>;

/** What the daily re-check read on the product page (or that it could not read it). */
/** firstParty (soft prices): true = the retailer ITSELF sells and ships it; false = a marketplace seller; null = the page doesn't say. */
export type RecheckReading = { kind: "read"; priceCents: number | null; inStock: boolean | null; samePage: boolean; firstParty: boolean | null } | { kind: "failed" };
