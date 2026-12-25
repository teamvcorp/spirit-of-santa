/**
 * What a gift needs = price part + wrapping part (owner 2026-12-25, @repo/lib/gift-cost). The ONE composed amount
 * used by the add, the allocation engine and the pages. Each owner rule has a test: the default fee, 0 = not
 * offered, family default ON, the fee never leaking into the price part that pays a store or a retailer.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DOLLARS_PER_POINT } from "../src/constants.ts";
import { amountMayChange, familyWrapOn, giftWrapSetting, neededCentipoints, neededCents, pricePartCents, wrapCentsFor } from "../src/gift-cost.ts";
import { GIFT_WRAP_DEFAULT_CENTS, GIFT_WRAP_MAX_CENTS } from "../src/limits.ts";
import { centipointsToCents } from "../src/points.ts";
import { wholesaleCents } from "../src/store.ts";

test("the fee in force: never set = $3.00; 0 = not offered; a stored value outside the bounds = the default", () => {
  assert.equal(GIFT_WRAP_DEFAULT_CENTS, 300);
  assert.equal(giftWrapSetting(undefined), 300);
  assert.equal(giftWrapSetting(null), 300);
  assert.equal(giftWrapSetting(0), 0);
  assert.equal(giftWrapSetting(400), 400);
  assert.equal(giftWrapSetting(GIFT_WRAP_MAX_CENTS), GIFT_WRAP_MAX_CENTS);
  assert.equal(giftWrapSetting(GIFT_WRAP_MAX_CENTS + 1), 300); // typo-sized value: never charged as it stands
  assert.equal(giftWrapSetting(-1), 300);
  assert.equal(giftWrapSetting(299.5), 300);
  assert.equal(giftWrapSetting(Number.NaN), 300);
});

test("the family switch defaults to ON: only an explicit false is off", () => {
  assert.equal(familyWrapOn(undefined), true); // every family from before the feature
  assert.equal(familyWrapOn(null), true);
  assert.equal(familyWrapOn(true), true);
  assert.equal(familyWrapOn(false), false);
});

test("wrapping part of one gift: the fee when the family has it on, 0 when off or not offered", () => {
  assert.equal(wrapCentsFor(undefined, 300), 300);
  assert.equal(wrapCentsFor(true, 400), 400);
  assert.equal(wrapCentsFor(false, 300), 0);
  assert.equal(wrapCentsFor(true, 0), 0);
  assert.throws(() => wrapCentsFor(true, -1), RangeError);
  assert.throws(() => wrapCentsFor(true, 1.5), RangeError);
});

test("needed = price part + wrapping part, converted ONCE with the server's price conversion", () => {
  assert.equal(neededCents(2500, 300), 2800);
  assert.equal(neededCentipoints(2500, 300), 2800); // a $25.00 gift + $3.00 wrapping needs 28 Christmas Magic
  assert.equal(neededCentipoints(2500, 0), 2500); // wrapping off: exactly the price, as before the feature
  assert.equal(neededCentipoints(0, 300), 300);
  assert.throws(() => neededCents(-1, 300), RangeError);
  assert.throws(() => neededCents(2500, 0.5), RangeError);
  assert.throws(() => neededCents(Number.NaN, 0), RangeError);
});

test("what a family pays for the wrapping part follows the Christmas Magic rate (documented, not hidden)", () => {
  // 3 Christmas Magic at the server rate. If the rate constant changes, this number changes with it.
  assert.equal(centipointsToCents(neededCentipoints(0, 300)), Math.ceil(3 * DOLLARS_PER_POINT * 100));
});

test("the price part never includes the fee: store payouts and retailer limits are measured on it", () => {
  assert.equal(pricePartCents({ priceCents: 2500, costCentipoints: 2800, wrapCents: 300 }), 2500);
  // A row from before the fields existed: the cost WAS the price, no wrapping.
  assert.equal(pricePartCents({ costCentipoints: 2500 }), 2500);
  // A row with the wrap fields but no stored price part (belt and braces): cost minus the wrapping part.
  assert.equal(pricePartCents({ costCentipoints: 2800, wrapCents: 300 }), 2500);
  assert.equal(pricePartCents({ costCentipoints: 100, wrapCents: 300 }), 0); // bad data never goes negative
  // The store's wholesale amount is the same with or without wrapping (20% discount on $25.00 = $20.00).
  const withWrap = wholesaleCents(pricePartCents({ priceCents: 2500, costCentipoints: 2800, wrapCents: 300 }), 2000);
  const without = wholesaleCents(pricePartCents({ priceCents: 2500, costCentipoints: 2500, wrapCents: 0 }), 2000);
  assert.equal(withWrap, without);
  assert.equal(withWrap, 2000);
});

test("the frozen rule: once the season is frozen the amount an existing gift needs never goes up; drops still apply", () => {
  // Open season: the amount follows the price and the wrapping choice in both directions.
  assert.equal(amountMayChange(2500, 2750, false), true);
  assert.equal(amountMayChange(2500, 2300, false), true);
  // Frozen (Dec 1 on). The review's sequence: the parent opened Checkout for a gift that needs 25.00; the next price
  // check raises the item by 10%; the webhook's allocation computes 27.50 → NOT applied, so the payment completes it.
  assert.equal(amountMayChange(2500, 2750, true), false);
  // A wrapping switch or fee (+3.00) is a rise like any other.
  assert.equal(amountMayChange(2500, neededCentipoints(2500, 300), true), false);
  // One centipoint more is still "more".
  assert.equal(amountMayChange(2500, 2501, true), false);
  // Drops and "the same" still apply while frozen (a lower price, wrapping switched off).
  assert.equal(amountMayChange(2800, 2500, true), true);
  assert.equal(amountMayChange(2500, 2500, true), true);
  assert.throws(() => amountMayChange(-1, 0, true));
  assert.throws(() => amountMayChange(0, 1.5, false));
});
