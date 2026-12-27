/**
 * "Request from Santa" (browser extension + "Paste a link"): shared, PURE rules (docs/plans/browser-extension.md).
 * CLIENT-SAFE (no secrets, no database).
 *
 * A child asks for a product from a web page. Until a PARENT approves, it is a PageRequest: no wish-list slot, no
 * Christmas Magic, not visible to admins. After approval it joins the Snap a Gift admin queue.
 *
 * Teaching note: everything about the page (link, title, price, picture, barcode) comes from a browser we don't
 * control. A changed extension can send anything, so the extension only COLLECTS raw text and THIS file, run on our
 * server, decides what is kept. That also means a rule can be fixed here at once, without waiting for a browser store
 * to review a new extension version.
 */
import { z } from "zod";
import { OBJECT_ID_RE } from "./ids.ts";
import { MAX_KIDS_PER_FAMILY } from "./limits.ts";
import { checkedBarcode, IMAGE_URL_MAX, isRetailerImageUrl, MAX_ONLINE_COST_CENTS, PHOTO_GIFT_TITLE_MAX, productKey, productUrlRetailer } from "./photo-gifts.ts";
import { cleanPageUrl } from "./page-url.ts";

export { cleanPageUrl };

/** waiting (for the parent) → approved | declined | expired | cancelled. Only "waiting" can still change. */
export const PAGE_REQUEST_STATUSES = ["waiting", "approved", "declined", "expired", "cancelled"] as const;
export type PageRequestStatus = (typeof PAGE_REQUEST_STATUSES)[number];

/** Where it was sent from. */
export const PAGE_REQUEST_SOURCES = ["extension", "paste"] as const;
export type PageRequestSource = (typeof PAGE_REQUEST_SOURCES)[number];

/** What the parent calls a linked browser: a fixed list, so no free text (names, addresses) is stored. */
export const EXTENSION_DEVICE_LABELS = ["family_computer", "childs_computer", "parents_computer", "other"] as const;
export type ExtensionDeviceLabel = (typeof EXTENSION_DEVICE_LABELS)[number];

/**
 * Lock name for a family's linked browsers and page requests. Whoever adds one takes it inside the transaction and
 * re-checks the children there; deleting a child or the family takes the same lock. So nothing can be added for a
 * child who is being deleted at that moment (same pattern as pushDevicesLock).
 */
export const pageRequestsLock = (familyId: string) => `page-requests:${familyId}`;

// ── The one-time link code ──────────────────────────────────────────────────────────────────────────────────────────

/** 31 characters without look-alikes (no I, L, O, 0, 1): a parent reads this off one screen and types it on another. */
export const LINK_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const LINK_CODE_LENGTH = 8;
/** What the server stores and compares: 8 characters, no dash. */
export const LINK_CODE_RE = /^[A-HJKMNP-Z2-9]{8}$/;

/** What was typed → the stored form ("abcd-2345 " → "ABCD2345"), or null when it can't be a code. */
export function normalizeLinkCode(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 40) return null;
  const code = raw.toUpperCase().replace(/[\s-]+/g, "");
  return LINK_CODE_RE.test(code) ? code : null;
}

/** For the screen: "ABCD-2345". */
export const showLinkCode = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

// ── The add-on's API (/api/ext/v1, @repo/families/extension) ───────────────────────────────────────────────────────

/**
 * Which add-ons may call the API from a browser (CORS). Public ids, not secrets, and NOT the lock on the door: that is
 * the signed token. The first is the copy loaded by hand (its id comes from the "key" in apps/extension/build.mjs);
 * add the Chrome Web Store and Edge Add-ons ids here when the stores give them.
 */
export const EXTENSION_IDS: readonly string[] = ["gmifmekamjojlmklpigdcmdbmmkhdjpa"];
export const isExtensionOrigin = (origin: string | null): origin is string => !!origin && EXTENSION_IDS.some((id) => origin === `chrome-extension://${id}`);

/** Store pages of the add-on. null = not in that store yet; with both null the parent area doesn't link to the page. */
export const EXTENSION_STORE_LINKS: { chrome: string | null; edge: string | null } = { chrome: null, edge: null };

const b64url = (chars: number) => z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${chars}}$`));
/** P-256 public key: only x and y (the private part "d" is refused by strictObject if anything ever sent it). */
export const extPublicKeySchema = z.strictObject({ x: b64url(43), y: b64url(43) });
export const extLinkSchema = z.strictObject({ code: z.string().max(40), publicKey: extPublicKeySchema });
export const extChallengeSchema = z.strictObject({ deviceId: z.string().regex(OBJECT_ID_RE) });
export const extTokenSchema = z.strictObject({ deviceId: z.string().regex(OBJECT_ID_RE), challenge: b64url(43), signature: b64url(86) });
export const extNoFieldsSchema = z.strictObject({});
/** The exact text the add-on signs. The prefix and device id make a signature useless anywhere else. (Copied in apps/extension/src/api.ts.) */
export const extSignText = (deviceId: string, challenge: string) => `sos-ext-v1|${deviceId}|${challenge}`;

/** The parent's "make a code" form. */
export const extCodeInputSchema = z.object({ label: z.enum(EXTENSION_DEVICE_LABELS), kidIds: z.array(z.string().regex(OBJECT_ID_RE)).min(1).max(MAX_KIDS_PER_FAMILY).transform((v) => [...new Set(v)]) });

// ── Cleaning what a page says ───────────────────────────────────────────────────────────────────────────────────────

/**
 * Plain one-line text: control characters, invisible characters and text-direction tricks out (\p{C} = every Unicode
 * "other" character), spaces joined, cut to at most `max` in .length without splitting a character. (An emoji counts 2
 * in .length, which is also how the database counts maxlength: counting it as 1 here made a save fail.) HTML is NOT removed: it stays harmless text,
 * because every page shows it through React, which escapes it.
 */
export function cleanPageText(raw: unknown, max: number): string {
  if (typeof raw !== "string") return "";
  const text = raw.slice(0, 5000).replace(/[\p{C}\s]+/gu, " ").trim();
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out.trim();
}

/**
 * "$1,299.99" / "19.99" / "USD 5" → whole cents, or null. A HINT for the parent and the admin, never a price we use.
 * US dollars only: another currency, a range ("$10 - $20") or a comma as the decimal sign gives null, because no price
 * is better than a wrong one.
 */
export function parsePagePrice(raw: unknown, currency?: unknown): number | null {
  if (typeof raw !== "string" || raw.length > 40) return null;
  if (typeof currency === "string" && currency.trim() !== "" && currency.trim().toUpperCase() !== "USD") return null;
  const s = raw.trim().replace(/^(?:USD|US)\s*/i, "").replace(/^\$\s*/, "").replace(/\s*USD$/i, "");
  const m = /^(\d{1,3}(?:,\d{3})+|\d{1,7})(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) return null;
  // Whole numbers only (no 19.99 * 100 rounding surprises).
  const cents = Number(m[1]!.replace(/,/g, "")) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
  return cents > 0 && cents <= MAX_ONLINE_COST_CENTS ? cents : null;
}

/**
 * The raw message from the extension or the paste box. `strictObject`: an unknown field is refused, so the message can
 * never quietly grow (data minimisation). The limits here only stop abuse; cleanPageProduct makes the final values.
 */
const rawText = (max: number) => z.string().max(max).nullish();
export const pageRequestInputSchema = z.strictObject({
  kidId: z.string().regex(OBJECT_ID_RE),
  /** Made once per tap: a double tap or a retry on bad internet gives ONE request. */
  clientRequestId: z.uuid(),
  url: z.string().min(1).max(4000),
  title: rawText(1000),
  price: rawText(40),
  currency: rawText(10),
  image: rawText(4000),
  barcode: rawText(40),
  /** The add-on cleans the link itself and says only THAT something was dropped (never what): see linkNamesProduct. */
  linkCut: z.boolean().optional(),
});
export type PageRequestInput = z.infer<typeof pageRequestInputSchema>;

/**
 * The link inside what a child pasted: a shop app's "Share" button often adds words around it. "shop.com/toy" and http
 * links are read as https. Everything else that was pasted is thrown away. "" = no link.
 */
export function linkFromPaste(raw: unknown): string {
  const text = typeof raw === "string" ? raw.slice(0, 4000).trim() : "";
  const found = /https?:\/\/[^\s<>"]+/i.exec(text)?.[0];
  if (found) return found.replace(/^http:/i, "https:");
  return /^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/\S*)?$/i.test(text) ? `https://${text}` : "";
}

/**
 * A first guess at the present's name from its link ("…/lego-city-fire-station-60320/-/A-1" → "Lego City Fire Station
 * 60320"), or "". The child or the parent can correct it. A pasted link has nothing else, and we never open the page.
 */
export function titleFromUrl(url: string): string {
  // The part of the path with the most letters in real words wins; "en-us" (language) and ids never do.
  const letters = (w: string[]) => {
    const real = w.filter((x) => /^\p{L}{2,}/u.test(x));
    return real.length >= 2 ? real.join("").length : 0;
  };
  let best: string[] = [];
  try {
    for (const part of new URL(url).pathname.split("/")) {
      const words = decodeURIComponent(part).replace(/\.(?:html?|php|aspx?)$/i, "").split(/[-_+\s]+/).filter(Boolean);
      if (!/^[a-z]{2}[-_][a-z]{2}$/i.test(part) && letters(words) > letters(best)) best = words;
    }
  } catch {
    return ""; // a broken %-code: the child types the name
  }
  return cleanPageText(best.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" "), PHOTO_GIFT_TITLE_MAX);
}

/** What we keep about the page. Only the link is certain; blanks are fine (owner). */
export type PageProduct = {
  url: string;
  host: string;
  /** Set only for our approved retailers: finds the same toy in the Elf Shop. */
  productKey: string | null;
  title: string;
  priceCents: number | null;
  upc: string | null;
  /** Kept only when our server is allowed to download it (that retailer's own picture hosts). */
  imageUrl: string | null;
};

/** Last part of the path on pages that never show ONE product: search results, a cart, an account. */
const NOT_A_PRODUCT_PAGE = new Set(["", "s", "search", "searchpage", "searchresults", "results", "cart", "basket", "checkout", "account", "login", "signin", "wishlist"]);

/** A cleaned link to a shop's front page, search or cart: useless once its search words are gone, so it is refused. */
function isProductPage(cleaned: string): boolean {
  const u = new URL(cleaned);
  if (u.search) return true; // cleanPageUrl keeps product ids only
  const last = u.pathname.replace(/\/+$/, "").split("/").pop()!.toLowerCase().replace(/\.[a-z]{2,5}$/, "");
  return !NOT_A_PRODUCT_PAGE.has(last);
}

/**
 * Does the CLEANED link still say which product it is? Not when we dropped something from "shop.com/view.php?thing=12":
 * two different toys then look the same, so such a link must not be used to answer "you already asked for this".
 */
export function linkNamesProduct(raw: string, cleaned: string, cut = false): boolean {
  const u = new URL(cleaned);
  let dropped = true;
  try {
    dropped = cut || new URL(raw.trim()).search !== "";
  } catch {
    // not readable: treat as "something was dropped"
  }
  return !dropped || u.search !== "" || /\d{4,}/.test(u.pathname) || titleFromUrl(cleaned) !== "";
}

/** Raw message → what is stored. null = the link itself isn't acceptable (nothing is saved). */
export function cleanPageProduct(input: Pick<PageRequestInput, "url" | "title" | "price" | "currency" | "image" | "barcode">): PageProduct | null {
  const link = cleanPageUrl(input.url);
  if (!link || !isProductPage(link.url)) return null;
  const retailer = productUrlRetailer(link.url);
  const image = typeof input.image === "string" && input.image.length <= IMAGE_URL_MAX ? input.image : null;
  return {
    ...link,
    productKey: productKey(link.url),
    title: cleanPageText(input.title, PHOTO_GIFT_TITLE_MAX),
    priceCents: parsePagePrice(input.price, input.currency),
    upc: checkedBarcode(input.barcode),
    imageUrl: retailer && image && isRetailerImageUrl(image, retailer) ? image : null,
  };
}
