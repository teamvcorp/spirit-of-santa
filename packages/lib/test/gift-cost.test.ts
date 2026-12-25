/**
 * What a gift needs = price part + wrapping part (owner 2026-12-25, @repo/lib/gift-cost). The ONE composed amount
 * used by the add, the allocation engine and the pages. Each owner rule has a test: the default fee, 0 = not
 * offered, family default ON, the fee never leaking into the price part that pays a store or a retailer.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DOLLARS_PER_POINT } from "../src/constants.ts";
import { syncedParts, amountMayChange, familyWrapOn, giftIsWrapped, giftReadsWrap, giftWrapSetting, neededCentipoints, neededCents, pricePartCents, wrapCentsFor } from "../src/gift-cost.ts";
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

test("a SURPRISE is always wrapped and always carries the fee, whatever the family's switch says (owner 2026-12-25)", () => {
  // Family switch OFF: the family's other gifts carry nothing, a surprise still carries the fee.
  assert.equal(wrapCentsFor(false, 300), 0);
  assert.equal(wrapCentsFor(false, 300, true), 300);
  assert.equal(giftIsWrapped(false, 300, true), true);
  assert.equal(giftIsWrapped(false, 300), false);
  // Switch on / never touched: the same fee, never twice.
  assert.equal(wrapCentsFor(true, 300, true), 300);
  assert.equal(wrapCentsFor(undefined, 300, true), 300);
  // Wrapping NOT OFFERED (fee 0): no fee and no paid wrapping, surprise or not.
  assert.equal(wrapCentsFor(false, 0, true), 0);
  assert.equal(giftIsWrapped(true, 0, true), false);
  // A $25.00 surprise in a switch-OFF family needs 28 Christmas Magic; the family's own $25.00 gift needs 25.
  assert.equal(neededCentipoints(2500, wrapCentsFor(false, 300, true)), 2800);
  assert.equal(neededCentipoints(2500, wrapCentsFor(false, 300, false)), 2500);
  // The frozen rule still holds for a surprise that was added before this rule: 25 → 28 is refused while frozen.
  assert.equal(amountMayChange(2500, 2800, true), false);
  assert.equal(amountMayChange(2500, 2800, false), true);
  assert.throws(() => giftIsWrapped(true, -1, true), RangeError);
});

test("warehouse: a surprise ALWAYS reads WRAP; other gifts read the snapshot taken at full funding", () => {
  assert.equal(giftReadsWrap({ wrap: true, surprise: false }), true);
  assert.equal(giftReadsWrap({ wrap: false, surprise: false }), false);
  assert.equal(giftReadsWrap({ wrap: null }), false); // funded before the feature: no fee was paid
  assert.equal(giftReadsWrap({ wrap: false, surprise: true }), true); // e.g. kept its amount under the frozen rule
  assert.equal(giftReadsWrap({ surprise: true }), true);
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

test("frozen rule PER PART (review 2, L1): a price drop is applied even when a wrapping rise is waiting", () => {
  // The reviewer's case: row needs 25 (price 25, no wrapping); the item drops to 23; wrapping would now be 3.
  const r = syncedParts({ priceCents: 2500, wrapCents: 0 }, { priceCents: 2300, wrapCents: 300 }, true);
  assert.deepEqual(r, { priceCents: 2300, wrapCents: 0, wrapKept: true });
  assert.equal(neededCentipoints(r.priceCents, r.wrapCents), 2300); // the family gets the drop; no wrapping is added
  // Open season: both parts follow (23 + 3 = 26).
  assert.deepEqual(syncedParts({ priceCents: 2500, wrapCents: 0 }, { priceCents: 2300, wrapCents: 300 }, false), { priceCents: 2300, wrapCents: 300, wrapKept: false });
  // Frozen: a price RISE is not applied, a wrapping drop (parent switched off) is.
  assert.deepEqual(syncedParts({ priceCents: 2500, wrapCents: 300 }, { priceCents: 2700, wrapCents: 0 }, true), { priceCents: 2500, wrapCents: 0, wrapKept: false });
  // Frozen, nothing may rise: the row stays exactly as stored.
  assert.deepEqual(syncedParts({ priceCents: 2500, wrapCents: 0 }, { priceCents: 2600, wrapCents: 300 }, true), { priceCents: 2500, wrapCents: 0, wrapKept: true });
  // Whatever comes in, the total never rises while frozen.
  for (const [sp, sw, cp, cw] of [[2500, 0, 2300, 300], [1000, 300, 5000, 400], [1, 0, 0, 2000], [0, 0, 9, 9]] as const) {
    const x = syncedParts({ priceCents: sp, wrapCents: sw }, { priceCents: cp, wrapCents: cw }, true);
    assert.equal(amountMayChange(neededCentipoints(sp, sw), neededCentipoints(x.priceCents, x.wrapCents), true), true);
  }
  assert.throws(() => syncedParts({ priceCents: -1, wrapCents: 0 }, { priceCents: 1, wrapCents: 0 }, true), RangeError);
});
