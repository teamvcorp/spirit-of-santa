/**
 * Snap a Gift S6 (Kids' favorites + Elf Shop): the PURE rules in @repo/lib/photo-gifts. Product identity (matching the
 * many private copies of one toy to its one public listing), the age filter, the admin forms, and the daily re-check.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { addToShopSchema, ageGradesFor, checkedBarcode, favoriteRepriceSchema, productKey, shopBarcodeSchema } from "../src/photo-gifts.ts";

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

// ── Barcode on Elf Shop items (docs/plans/upc-match.md Part A) ───────────────────────────────────────────────────
// 036000291452 = a real UPC-A (12 digits), 4006381333931 = a real EAN-13 (13 digits): both have a right check digit.
const UPC = "036000291452";
const EAN = "4006381333931";

test("Add to shop: the barcode box is optional and must be a real barcode number", () => {
  const parse = (upc: unknown) => addToShopSchema.safeParse({ ...shop, upc });
  const none = addToShopSchema.safeParse(shop);
  assert.equal(none.success && none.data.upc, undefined, "left out = no barcode");
  const blank = parse("   ");
  assert.equal(blank.success && blank.data.upc, undefined, "blank = no barcode (never an empty string in the database)");
  assert.equal(parse(UPC).success, true);
  assert.equal(parse(EAN).success, true);
  // As printed on a box: spaces and dashes are allowed in the form. The SERVICE stores checkedBarcode(v.upc).
  const printed = parse("0 36000-29145 2");
  assert.equal(printed.success, true);
  assert.equal(printed.success && checkedBarcode(printed.data.upc), UPC, "what gets stored is the digits only");
  const asEan = parse("0" + UPC);
  assert.equal(asEan.success && checkedBarcode(asEan.data.upc), UPC, "the EAN-13 spelling of the same barcode is stored as the same 12 digits");
  assert.equal(parse("03600029145").success, false, "11 digits");
  assert.equal(parse("03600029145200").success, false, "14 digits");
  assert.equal(parse("03600029145X").success, false, "a letter");
  assert.equal(parse("000000000000").success, false, "all zeros");
  assert.equal(parse("036000291453").success, false, "wrong check digit (one digit mistyped)");
  assert.equal(parse("0".repeat(30)).success, false, "longer than the box allows");
  assert.equal(parse(36000291452).success, false, "a number, not text");
});

test("/shop barcode form: blank = clear, a typed number is cleaned, the seen value must be a stored number", () => {
  const id = "64b0000000000000000000aa";
  const parse = (upc: unknown, seenUpc: unknown = "") => shopBarcodeSchema.safeParse({ itemId: id, upc, seenUpc });
  assert.deepEqual(parse(UPC).data, { itemId: id, upc: UPC, seenUpc: null }, "set on an item that showed none");
  assert.deepEqual(parse(" 0 36000-29145 2 ").data, { itemId: id, upc: UPC, seenUpc: null }, "spaces and dashes are removed");
  assert.deepEqual(parse("", UPC).data, { itemId: id, upc: null, seenUpc: UPC }, "blank = clear");
  assert.deepEqual(parse(EAN, UPC).data, { itemId: id, upc: EAN, seenUpc: UPC }, "change");
  // One canonical stored form: the EAN-13 spelling of a UPC-A ("0" + the 12 digits) is saved as the 12 digits.
  assert.deepEqual(parse("0" + UPC).data, { itemId: id, upc: UPC, seenUpc: null }, "EAN-13 spelling of a UPC-A = the same stored number");
  assert.equal(parse("036000291453").success, false, "wrong check digit");
  assert.equal(parse("03600029145").success, false, "11 digits");
  assert.equal(parse("abc").success, false, "letters");
  assert.equal(parse("000000000000").success, false, "all zeros");
  // seenUpc is an echo of what WE stored (clean digits): anything else is a tampered form, not a typo to forgive.
  assert.equal(parse(UPC, "0 36000 29145 2").success, false, "seen value with spaces");
  assert.equal(parse(UPC, "nope").success, false, "seen value that is not a number");
  assert.equal(parse(UPC, { $ne: "" }).success, false, "an operator object instead of text");
  assert.equal(shopBarcodeSchema.safeParse({ itemId: "not-an-id", upc: UPC, seenUpc: "" }).success, false, "item id shape");
  assert.equal(shopBarcodeSchema.safeParse({ itemId: { $gt: "" }, upc: UPC, seenUpc: "" }).success, false, "item id as an operator");
  assert.equal(shopBarcodeSchema.safeParse({ itemId: id, upc: UPC }).success, false, "seenUpc is required (the compare-and-set needs it)");
});

test("re-price input: what the admin saw + in stock + recall day", () => {
  const ok = { listPriceCents: 9999, taxShipCents: 0, seenPriceCents: 11879, inStock: true, recallCheckedOn: "2026-12-05" };
  assert.equal(favoriteRepriceSchema.safeParse(ok).success, true);
  assert.equal(favoriteRepriceSchema.safeParse({ ...ok, seenPriceCents: undefined }).success, false);
  assert.equal(favoriteRepriceSchema.safeParse({ ...ok, inStock: false }).success, false);
});
