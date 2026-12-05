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
  assert.equal(a, "lego:/en-us/product/fire-station-60320");
  assert.equal(productKey("https://lego.com/en-us/product/Fire-Station-60320/"), a);
  // Amazon: every product-page form of one ASIN is the same product.
  const asin = "amazon:/dp/b0fake6032";
  assert.equal(productKey("https://www.amazon.com/LEGO-City-Station/dp/B0FAKE6032/ref=sr_1_1?keywords=x"), asin);
  assert.equal(productKey("https://amazon.com/gp/product/B0FAKE6032"), asin);
  assert.equal(productKey("https://www.amazon.com/dp/B0FAKE6032"), asin);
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
