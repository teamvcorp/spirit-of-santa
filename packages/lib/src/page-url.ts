/**
 * A web page's link → the short, private form we keep. PURE and IMPORT-FREE on purpose: the browser add-on
 * (apps/extension) ships this very file, so search words never leave the browser, and the server runs it again
 * because it can't trust a browser. One rule, two places, no copy to forget.
 */

/** Longest product link we store. */
export const PRODUCT_URL_MAX = 500;

/**
 * Query parameters that say WHICH product a page shows. Everything else (search words, campaign tags, session ids) is
 * dropped, because it can describe the child or the family. The value must look like a plain id.
 */
const PRODUCT_PARAMS = new Set(["id", "pid", "productid", "product_id", "itemid", "item_id", "sku", "skuid", "variant", "ean"]);
/** Names that also mean other things ("p" = page 2 or a search word): kept only when the value has a digit in it. */
const MAYBE_PRODUCT_PARAMS = new Set(["p", "product", "prod", "prod_id", "prodid", "item", "style", "isbn", "upc"]);
const isProductParam = (name: string, value: string) =>
  PRODUCT_PARAM_VALUE_RE.test(value) && (PRODUCT_PARAMS.has(name.toLowerCase()) || (MAYBE_PRODUCT_PARAMS.has(name.toLowerCase()) && /\d/.test(value)));
const PRODUCT_PARAM_VALUE_RE = /^[A-Za-z0-9_-]{1,40}$/;

/**
 * The page's link in the form we keep, or null when it can't be a shop page. Any https shop is allowed (owner
 * 2026-12-26 "request can come from anywhere"). Refused: http, a user name / password or port in the link, IP addresses
 * and one-word or local names (a router page, a school's internal site).
 *
 * This is NOT permission to open the link: our server never fetches it. Downloads stay behind isRetailerImageUrl.
 */
export function cleanPageUrl(raw: unknown): { url: string; host: string } | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 4000) return null;
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port) return null;
  const host = u.hostname.toLowerCase();
  // The last part must be letters (or an xn-- name): that refuses 192.168.0.1, [::1] and "localhost" in one rule. The
  // URL parser has already turned odd spellings such as https://2130706433 into 127.0.0.1.
  if (host.length > 253 || !/^(?:[a-z0-9-]{1,63}\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/.test(host)) return null;
  if (/\.(?:local|localhost|internal|intranet|lan|home|corp|test|invalid|example|onion|arpa)$/.test(host)) return null;
  const kept = new URLSearchParams();
  for (const [name, value] of u.searchParams) {
    if (kept.size < 3 && !kept.has(name) && isProductParam(name, value)) kept.append(name, value);
  }
  const query = kept.toString();
  const url = `https://${host}${u.pathname}${query ? `?${query}` : ""}`;
  return url.length <= PRODUCT_URL_MAX ? { url, host } : null;
}

/** Last part of the path on pages that never show ONE product: a front page, search results, a cart, an account. */
const NOT_A_PRODUCT_PAGE = new Set(["", "s", "search", "searchpage", "searchresults", "results", "cart", "basket", "checkout", "account", "login", "signin", "wishlist"]);
/** Anywhere in the path = a search page, and the words after it may be a name ("/search/gift for mia"). */
const SEARCH_PARTS = new Set(["search", "sch", "searchpage", "searchresults"]);

/**
 * May this CLEANED link be one product's page? Refused pages are never sent: the add-on asks this before it shows its
 * button, the server asks it again. Barnes & Noble puts search words right in the path ("/s/words"); at other shops
 * (Nordstrom) "/s/name/id" is a product, so that rule is for its address only.
 */
export function isProductPage(cleaned: string): boolean {
  const u = new URL(cleaned);
  const parts = u.pathname.toLowerCase().split("/").filter(Boolean);
  if (parts.some((p) => SEARCH_PARTS.has(p)) || (parts[0] === "s" && /(?:^|\.)barnesandnoble\.com$/.test(u.hostname))) return false;
  if (u.search) return true; // cleanPageUrl keeps product ids only
  return !NOT_A_PRODUCT_PAGE.has((parts.at(-1) ?? "").replace(/\.[a-z]{2,5}$/, ""));
}
