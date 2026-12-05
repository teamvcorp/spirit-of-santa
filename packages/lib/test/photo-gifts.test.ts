// Snap a Gift S3: the pure buying rules (retailer allowlist, product links, vendor order numbers, absorb limit).
import { test } from "node:test";
import assert from "node:assert/strict";
import { PHOTO_GIFT_ABSORB_CENTS } from "../src/limits.ts";
import {
  isRetailerId,
  isRetailerProductUrl,
  maxOnlineCostCents,
  orderOnlineInputSchema,
  productUrlRetailer,
  RETAILER_IDS,
  retailerName,
  retailerOrderNote,
  VENDOR_ORDER_REF_RE,
  withinAbsorbLimit,
} from "../src/photo-gifts.ts";

test("retailers: the owner's six, by id", () => {
  assert.deepEqual([...RETAILER_IDS], ["amazon", "target", "walmart", "bestbuy", "lego", "barnesnoble"]);
  assert.equal(isRetailerId("lego"), true);
  assert.equal(isRetailerId("ebay"), false);
  assert.equal(isRetailerId(undefined), false);
  assert.equal(retailerName("barnesnoble"), "Barnes & Noble");
  assert.equal(retailerName("nope"), "");
});

test("product link: https + exact allowlisted host only", () => {
  assert.equal(productUrlRetailer("https://www.lego.com/en-us/product/x-123"), "lego");
  assert.equal(productUrlRetailer("https://amazon.com/dp/B000TEST"), "amazon");
  assert.equal(productUrlRetailer("https://WWW.TARGET.COM/p/-/A-1"), "target"); // hosts compare case-insensitively
  for (const bad of [
    "http://www.lego.com/x", // not https
    "javascript:alert(1)",
    "https://www.lego.com.evil.io/x", // look-alike host
    "https://evil.io/?u=https://www.lego.com",
    "https://shop.lego.com/x", // sub-domain not on the list
    "https://user:pw@www.lego.com/x", // credentials in the link
    "https://www.lego.com:8443/x", // custom port
    "not a url",
    "",
    `https://www.lego.com/${"a".repeat(500)}`, // too long
    42,
    null,
  ]) {
    assert.equal(isRetailerProductUrl(bad), false, String(bad));
  }
  // Must match the retailer when one is given.
  assert.equal(isRetailerProductUrl("https://www.lego.com/x", "lego"), true);
  assert.equal(isRetailerProductUrl("https://www.lego.com/x", "target"), false);
});

test("retailer orders carry only SoS-<ref>", () => {
  assert.equal(retailerOrderNote("AB12CD"), "SoS-AB12CD");
});

test("vendor order number: letters, digits, dashes; 1 to 40", () => {
  for (const ok of ["112-1234567-1234567", "W123", "a".repeat(40)]) assert.match(ok, VENDOR_ORDER_REF_RE);
  for (const bad of ["", "a".repeat(41), "12 34", "<b>", "ref_1", "1234#"]) assert.doesNotMatch(bad, VENDOR_ORDER_REF_RE);
});

test("mark-bought input: enum vendor, trimmed order number, whole positive cents", () => {
  assert.deepEqual(orderOnlineInputSchema.parse({ vendor: "lego", vendorOrderRef: "  T-1  ", actualCostCents: 2999 }), { vendor: "lego", vendorOrderRef: "T-1", actualCostCents: 2999 });
  for (const bad of [
    { vendor: "ebay", vendorOrderRef: "T-1", actualCostCents: 1 },
    { vendor: "lego", vendorOrderRef: "", actualCostCents: 1 },
    { vendor: "lego", vendorOrderRef: "T 1", actualCostCents: 1 },
    { vendor: "lego", vendorOrderRef: "T-1", actualCostCents: 0 },
    { vendor: "lego", vendorOrderRef: "T-1", actualCostCents: 12.5 },
    { vendor: "lego", vendorOrderRef: "T-1", actualCostCents: 1_000_001 },
  ]) {
    assert.equal(orderOnlineInputSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
});

test("absorb limit: price + PHOTO_GIFT_ABSORB_CENTS, inclusive", () => {
  assert.equal(PHOTO_GIFT_ABSORB_CENTS, 1000);
  assert.equal(maxOnlineCostCents(2500), 3500);
  assert.equal(withinAbsorbLimit(2500, 2000), true); // cheaper: fine
  assert.equal(withinAbsorbLimit(2500, 3500), true); // exactly $10 more: absorbed
  assert.equal(withinAbsorbLimit(2500, 3501), false); // one cent over: refused
});
