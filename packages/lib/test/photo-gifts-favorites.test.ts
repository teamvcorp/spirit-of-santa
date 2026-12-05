/**
 * Snap a Gift S6 (Kids' favorites + Elf Shop): the PURE rules in @repo/lib/photo-gifts. Product identity (matching the
 * many private copies of one toy to its one public listing), the age filter, the admin forms, and the daily re-check.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { FAVORITE_RECHECK_MAX_FAILS } from "../src/limits.ts";
import { addToShopSchema, ageGradesFor, favoriteRepriceSchema, productKey, recheckVerdict } from "../src/photo-gifts.ts";

test("productKey: one key per product, whatever the host spelling, tracking query or trailing slash", () => {
  const a = productKey("https://www.lego.com/en-us/product/fire-station-60320?icmp=abc#reviews");
  assert.equal(a, "lego:/product/60320");
  assert.equal(productKey("https://lego.com/en-us/product/Fire-Station-60320/"), a);
  // S6 review: another locale / another slug of the same set is the same product.
  assert.equal(productKey("https://www.lego.com/es-us/product/estacion-de-bomberos-60320"), a);
  assert.equal(productKey("https://www.lego.com/product/60320"), a);
  assert.equal(productKey("https://www.lego.com/en-us/product/gift-card"), "lego:/product/gift-card"); // no set number: locale still dropped
  // Amazon: every product-page form of one ASIN is the same product.
  const asin = "amazon:/dp/b0fake6032";
  assert.equal(productKey("https://www.amazon.com/LEGO-City-Station/dp/B0FAKE6032/ref=sr_1_1?keywords=x"), asin);
  assert.equal(productKey("https://amazon.com/gp/product/B0FAKE6032"), asin);
  assert.equal(productKey("https://www.amazon.com/dp/B0FAKE6032"), asin);
});

test("productKey (S6 review): each retailer's product id wins over SEO slugs, so one toy = one key", () => {
  // Walmart: /ip/<slug>/<id> and /ip/<id>
  const wm = "walmart:/ip/123456789";
  assert.equal(productKey("https://www.walmart.com/ip/LEGO-Star-Wars-X-Wing/123456789"), wm);
  assert.equal(productKey("https://www.walmart.com/ip/lego-x-wing-starfighter/123456789?athbdg=L1600"), wm);
  assert.equal(productKey("https://walmart.com/ip/123456789"), wm);
  // Target: the TCIN after /-/A-
  const tg = "target:/a-87654321";
  assert.equal(productKey("https://www.target.com/p/lego-city-fire-station/-/A-87654321"), tg);
  assert.equal(productKey("https://www.target.com/p/another-name/-/A-87654321#lnk=sametab"), tg);
  // Best Buy: the SKU before .p (old links), the product code (new links)
  const bb = "bestbuy:/sku/6501234";
  assert.equal(productKey("https://www.bestbuy.com/site/nintendo-switch-oled/6501234.p?skuId=6501234"), bb);
  assert.equal(productKey("https://www.bestbuy.com/site/switch-oled-white/6501234.p"), bb);
  assert.equal(productKey("https://www.bestbuy.com/product/apple-airpods-4/JJGCQ8WP2Z"), "bestbuy:/product/jjgcq8wp2z");
  // Barnes & Noble: the EAN (one edition) when present, else the work id
  assert.equal(productKey("https://www.barnesandnoble.com/w/some-book-title/1100036321?ean=9780590353427"), "barnesnoble:/ean/9780590353427");
  assert.equal(productKey("https://www.barnesandnoble.com/w/other-slug/1100036321?ean=9780590353427"), "barnesnoble:/ean/9780590353427");
  assert.equal(productKey("https://www.barnesandnoble.com/w/some-book-title/1100036321"), "barnesnoble:/w/1100036321");
  // Two DIFFERENT products stay different.
  assert.notEqual(productKey("https://www.walmart.com/ip/x/111111"), productKey("https://www.walmart.com/ip/x/222222"));
  assert.notEqual(productKey("https://www.lego.com/en-us/product/a-60320"), productKey("https://www.lego.com/en-us/product/a-60321"));
});

test("productKey: no key for anything that is not an allowlisted product link", () => {
  for (const bad of ["http://www.lego.com/x", "https://www.lego.com.evil.example/x", "https://user:pw@www.lego.com/x", "javascript:alert(1)", "", 42, null])
    assert.equal(productKey(bad), null, String(bad));
});

test("age filter keeps its own band and 'all ages'", () => {
  assert.deepEqual(ageGradesFor("6_8"), ["6_8", "all_ages"]);
});

const shop = {
  retailer: "lego",
  productUrl: "https://www.lego.com/en-us/product/fire-station-60320",
  title: "LEGO City Fire Station",
  listPriceCents: 9999,
  taxShipCents: 800,
  ageGrade: "6_8",
  notBlocked: true,
  inStock: true,
  recallCheckedOn: "2026-12-05",
};

test("Add to shop input: link on the retailer, attestations required, typo guard", () => {
  assert.equal(addToShopSchema.safeParse(shop).success, true);
  assert.equal(addToShopSchema.safeParse({ ...shop, retailer: "target" }).success, false, "link of another retailer");
  assert.equal(addToShopSchema.safeParse({ ...shop, notBlocked: false }).success, false, "safety tick required");
  assert.equal(addToShopSchema.safeParse({ ...shop, inStock: false }).success, false, "in-stock tick required");
  assert.equal(addToShopSchema.safeParse({ ...shop, imageUrl: "https://evil.example/x.jpg" }).success, false, "picture off the retailer's hosts");
  assert.equal(addToShopSchema.safeParse({ ...shop, listPriceCents: 999_999 }).success, false, "typo guard on the total");
  assert.equal(addToShopSchema.safeParse({ ...shop, ageGrade: "old" }).success, false, "age grade enum");
  assert.equal(addToShopSchema.safeParse({ ...shop, listPriceCents: 10.5 }).success, false, "whole cents only");
});

test("re-price input: what the admin saw + in stock + recall day", () => {
  const ok = { listPriceCents: 9999, taxShipCents: 0, seenPriceCents: 11879, inStock: true, recallCheckedOn: "2026-12-05" };
  assert.equal(favoriteRepriceSchema.safeParse(ok).success, true);
  assert.equal(favoriteRepriceSchema.safeParse({ ...ok, seenPriceCents: undefined }).success, false);
  assert.equal(favoriteRepriceSchema.safeParse({ ...ok, inStock: false }).success, false);
});

test("re-check verdict: hide only beyond what the stored price covers; never a price change", () => {
  const stored = { priceCents: 11879, taxShipCents: 800 }; // ceil((9999 + 800) × 1.10)
  const read = (priceCents: number | null, inStock: boolean | null = true, samePage = true) => ({ kind: "read" as const, priceCents, inStock, samePage });
  const M = FAVORITE_RECHECK_MAX_FAILS;
  assert.equal(recheckVerdict(stored, read(9999), 0, M), "fresh");
  assert.equal(recheckVerdict(stored, read(11079), 0, M), "fresh", "a rise the buffer covers (11079 + 800 = 11879)");
  assert.equal(recheckVerdict(stored, read(11080), 0, M), "over_price", "one cent beyond the buffer");
  assert.equal(recheckVerdict(stored, read(5000, false), 0, M), "out_of_stock");
  assert.equal(recheckVerdict(stored, read(9999, null), 0, M), "fresh", "stock unknown but the price fits");
  assert.equal(recheckVerdict(stored, { kind: "failed" }, 0, M), "retry", "first failure: try again tomorrow");
  assert.equal(recheckVerdict(stored, { kind: "failed" }, M - 1, M), "fetch_failed", "second failure in a row hides it");
  assert.equal(recheckVerdict(stored, read(null), 0, M), "retry", "no price read counts as a failure");
  assert.equal(recheckVerdict(stored, read(9999, true, false), M - 1, M), "fetch_failed", "a different product page counts as a failure");
});
