/**
 * Elf Shop soft prices: the PURE money rules in @repo/lib/soft-price (docs/plans/soft-prices.md). Every rule the owner
 * approved has a test here: highest validated offer, each reason an offer is ignored, no valid offer, the 20% limit
 * in both directions measured from the ADMIN-confirmed price, rounding, and the season edge (no rises once nobody
 * can add Christmas Magic).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { FAVORITE_RECHECK_MAX_FAILS, SOFT_PRICE_AUTO_MOVE_BPS } from "../src/limits.ts";
import { itemPriceCentsToCentipoints } from "../src/points.ts";
import { photoGiftPriceCents } from "../src/photo-gifts.ts";
import { bufferedPriceCents, checkOutcome, frozenLockKind, isCheckFresh, softMove, softPrice, validateOffer, verdictFromReading, type SoftOffer } from "../src/soft-price.ts";

const NOW = new Date("2027-03-10T12:00:00Z");
const HOUR = 3_600_000;
const BUF = { bps: 1000, minCents: 100 };
const offer = (patch: Partial<SoftOffer> = {}): SoftOffer => ({ retailer: "amazon", url: "https://www.amazon.com/dp/B0FAKE6032", listPriceCents: 2000, taxShipCents: 0, checkedAt: NOW, verdict: "ok", ...patch });
const WALMART = { retailer: "walmart", url: "https://www.walmart.com/ip/123456789" };
const TARGET = { retailer: "target", url: "https://www.target.com/p/toy/-/A-12345678" };

test("softPrice: the HIGHEST validated offer sets the price, plus the buffer", () => {
  const r = softPrice([offer({ listPriceCents: 2000 }), offer({ ...WALMART, listPriceCents: 2750, taxShipCents: 250 }), offer({ ...TARGET, listPriceCents: 2500 })], { buffer: BUF, now: NOW });
  assert.ok(r.ok);
  assert.equal(r.baseCents, 3000, "retail + tax/shipping of the dearest offer");
  assert.equal(r.priceCents, 3300);
  assert.equal(r.winner, 1);
  assert.deepEqual(r.ignored, []);
});

test("softPrice: a tie keeps the first offer; one offer works like the old single link", () => {
  const tie = softPrice([offer({ listPriceCents: 2500 }), offer({ ...WALMART, listPriceCents: 2500 })], { buffer: BUF, now: NOW });
  assert.ok(tie.ok && tie.winner === 0);
  const one = softPrice([offer({ listPriceCents: 9999, taxShipCents: 800 })], { buffer: { bps: 1000, minCents: 0 }, now: NOW });
  // The same figure the old formula gave (photoGiftPriceCents), so an old one-link item keeps its price.
  assert.ok(one.ok && one.priceCents === photoGiftPriceCents(9999, 800) && one.priceCents === 11879);
});

test("softPrice: every invalid reason is ignored for the price and reported", () => {
  const offers: SoftOffer[] = [
    offer({ listPriceCents: 9000, verdict: "out_of_stock" }),
    offer({ ...WALMART, listPriceCents: 9100, verdict: "third_party" }),
    offer({ ...TARGET, listPriceCents: 9200, verdict: "wrong_product" }),
    offer({ retailer: "bestbuy", url: "https://www.bestbuy.com/site/toy/1234567.p", listPriceCents: null, verdict: "no_price" }),
    offer({ retailer: "lego", url: "https://www.lego.com/en-us/product/x-60320", listPriceCents: 9300, verdict: "fetch_failed" }),
    offer({ retailer: "amazon", url: "https://www.amazon.com.evil.example/dp/B0FAKE6032", listPriceCents: 9400 }), // look-alike host
    offer({ retailer: "walmart", url: "https://www.amazon.com/dp/B0FAKE6032", listPriceCents: 9500 }), // link of another retailer
    offer({ retailer: "barnesnoble", url: "https://www.barnesandnoble.com/w/book/1234567", listPriceCents: 9600, checkedAt: new Date(NOW.getTime() - 49 * HOUR) }), // read too long ago
    offer({ retailer: "barnesnoble", url: "https://www.barnesandnoble.com/w/book/7654321", listPriceCents: 9700, verdict: "unchecked" }),
    offer({ listPriceCents: 1000 }), // the only validated one, although the cheapest
  ];
  const r = softPrice(offers, { buffer: BUF, now: NOW, maxAgeMs: 48 * HOUR });
  assert.ok(r.ok);
  assert.equal(r.winner, 9);
  assert.equal(r.priceCents, 1100);
  assert.deepEqual(
    r.ignored.map((i) => i.reason),
    ["out_of_stock", "third_party", "wrong_product", "no_price", "fetch_failed", "not_allowed", "not_allowed", "stale", "unchecked"],
  );
});

test("softPrice: no validated offer at all", () => {
  const r = softPrice([offer({ verdict: "out_of_stock" }), offer({ ...WALMART, verdict: "third_party" })], { buffer: BUF, now: NOW });
  assert.equal(r.ok, false);
  assert.equal(r.ignored.length, 2);
  assert.equal(softPrice([], { buffer: BUF, now: NOW }).ok, false);
});

test("validateOffer: bad amounts never price an item; a human check has no age limit", () => {
  assert.equal(validateOffer(offer({ listPriceCents: 0 }), { now: NOW }).valid, false);
  assert.equal(validateOffer(offer({ listPriceCents: 12.5 }), { now: NOW }).valid, false);
  assert.equal(validateOffer(offer({ taxShipCents: -1 }), { now: NOW }).valid, false);
  assert.equal(validateOffer(offer({ checkedAt: null }), { now: NOW, maxAgeMs: HOUR }).valid, false, "no read date = never fresh");
  assert.equal(validateOffer(offer({ checkedAt: new Date("2020-01-01") }), { now: NOW }).valid, true, "no maxAge: the admin is looking at it now");
});

test("buffer: a percentage rounded UP, never below the minimum in cents", () => {
  assert.equal(bufferedPriceCents(10799, { bps: 1000, minCents: 0 }), 11879, "1079.9 rounds up to 1080");
  assert.equal(bufferedPriceCents(1000, { bps: 1000, minCents: 0 }), 1100, "an exact figure is not rounded");
  assert.equal(bufferedPriceCents(1001, { bps: 1000, minCents: 0 }), 1102, "100.1 rounds up to 101");
  assert.equal(bufferedPriceCents(300, { bps: 1000, minCents: 100 }), 400, "the floor: 10% of $3 is 30¢, we keep $1");
  assert.equal(bufferedPriceCents(5000, { bps: 1000, minCents: 100 }), 5500, "the percentage wins once it is larger");
  assert.throws(() => bufferedPriceCents(10.5, BUF));
  assert.throws(() => bufferedPriceCents(100, { bps: -1, minCents: 0 }));
});

test("points from cents: an item's Christmas Magic is its price in cents (server-side constant, never typed)", () => {
  const r = softPrice([offer({ listPriceCents: 2000 })], { buffer: BUF, now: NOW });
  assert.ok(r.ok);
  assert.equal(itemPriceCentsToCentipoints(r.priceCents), 2200, "22.00 Christmas Magic for a $22.00 price");
});

test("the 20% limit, both directions, the limit itself allowed", () => {
  const L = SOFT_PRICE_AUTO_MOVE_BPS;
  assert.equal(L, 2000);
  assert.deepEqual(softMove(1000, 1000, L), { kind: "same", direction: "none" });
  assert.deepEqual(softMove(1000, 1100, L), { kind: "within", direction: "up" });
  assert.deepEqual(softMove(1000, 900, L), { kind: "within", direction: "down" });
  assert.deepEqual(softMove(1000, 1200, L), { kind: "within", direction: "up" }, "exactly +20%");
  assert.deepEqual(softMove(1000, 1201, L), { kind: "beyond", direction: "up" });
  assert.deepEqual(softMove(1000, 800, L), { kind: "within", direction: "down" }, "exactly -20%");
  assert.deepEqual(softMove(1000, 799, L), { kind: "beyond", direction: "down" });
  assert.deepEqual(softMove(1000, 1300, L), { kind: "beyond", direction: "up" });
  // Integer maths: 20% of 1999 is 399.8, so +399 is inside and +400 is outside.
  assert.equal(softMove(1999, 2398, L).kind, "within");
  assert.equal(softMove(1999, 2399, L).kind, "beyond");
  assert.throws(() => softMove(0, 100, L));
});

test("the limit is measured from the ADMIN-confirmed price: automatic steps can't walk the price away", () => {
  const L = SOFT_PRICE_AUTO_MOVE_BPS;
  const priced = (cents: number) => softPrice([offer({ listPriceCents: cents })], { buffer: { bps: 0, minCents: 0 }, now: NOW });
  const step = (confirmedCents: number, retail: number) => checkOutcome({ confirmedCents, result: priced(retail), failsBefore: 0, maxFails: 2, limitBps: L, allowUp: true });
  // Admin confirmed $10.00. Day 1: +15% → applied. Day 2: another +15% on top (= +32% in all) → REFUSED, because the
  // base is still the admin's $10.00, not yesterday's $11.50.
  assert.deepEqual(step(1000, 1150), { kind: "price", priceCents: 1150, moved: "up" });
  assert.deepEqual(step(1000, 1323), { kind: "flag", reason: "price_jump", pendingCents: 1323 });
  // (Had we measured from the current price, 1150 → 1323 is +15% and would have slipped through.)
  assert.equal(softMove(1150, 1323, L).kind, "within");
});

test("checkOutcome: frozen, an earlier automatic rise that is simply unchanged is not flagged; a new rise still is", () => {
  const frozen = { confirmedCents: 2000, failsBefore: 0, maxFails: 2, limitBps: 2000, allowUp: false, currentCents: 2200 };
  const at = (priceCents: number) => ({ ok: true as const, priceCents, baseCents: priceCents, winner: 0, ignored: [] });
  assert.equal(checkOutcome({ ...frozen, result: at(2200) }).kind, "price");
  assert.deepEqual(checkOutcome({ ...frozen, result: at(2300) }), { kind: "flag", reason: "price_jump", pendingCents: 2300 });
});

test("checkOutcome: within the limit the price follows, up or down; the same price just refreshes", () => {
  const result = (cents: number) => softPrice([offer({ listPriceCents: cents })], { buffer: { bps: 0, minCents: 0 }, now: NOW });
  const base = { confirmedCents: 2000, failsBefore: 0, maxFails: FAVORITE_RECHECK_MAX_FAILS, limitBps: SOFT_PRICE_AUTO_MOVE_BPS, allowUp: true };
  assert.deepEqual(checkOutcome({ ...base, result: result(2000) }), { kind: "price", priceCents: 2000, moved: "same" });
  assert.deepEqual(checkOutcome({ ...base, result: result(2200) }), { kind: "price", priceCents: 2200, moved: "up" });
  assert.deepEqual(checkOutcome({ ...base, result: result(1800) }), { kind: "price", priceCents: 1800, moved: "down" });
  assert.deepEqual(checkOutcome({ ...base, result: result(2600) }), { kind: "flag", reason: "price_jump", pendingCents: 2600 });
  assert.deepEqual(checkOutcome({ ...base, result: result(1400) }), { kind: "flag", reason: "price_jump", pendingCents: 1400 });
});

test("checkOutcome: while the season is frozen (allowUp false), a rise is flagged, a drop still applies", () => {
  const result = (cents: number) => softPrice([offer({ listPriceCents: cents })], { buffer: { bps: 0, minCents: 0 }, now: NOW });
  const base = { confirmedCents: 2000, failsBefore: 0, maxFails: 2, limitBps: SOFT_PRICE_AUTO_MOVE_BPS, allowUp: false };
  assert.deepEqual(checkOutcome({ ...base, result: result(2100) }), { kind: "flag", reason: "price_jump", pendingCents: 2100 });
  assert.deepEqual(checkOutcome({ ...base, result: result(1900) }), { kind: "price", priceCents: 1900, moved: "down" });
  assert.deepEqual(checkOutcome({ ...base, result: result(2000) }), { kind: "price", priceCents: 2000, moved: "same" });
});

test("checkOutcome: no validated offer → retry once for load failures, otherwise hide with a reason", () => {
  const none = (...verdicts: SoftOffer["verdict"][]) => softPrice(verdicts.map((verdict) => offer({ verdict })), { buffer: BUF, now: NOW });
  const base = { confirmedCents: 2000, maxFails: 2, limitBps: SOFT_PRICE_AUTO_MOVE_BPS, allowUp: true };
  assert.deepEqual(checkOutcome({ ...base, failsBefore: 0, result: none("fetch_failed", "fetch_failed") }), { kind: "retry" });
  assert.deepEqual(checkOutcome({ ...base, failsBefore: 1, result: none("fetch_failed") }), { kind: "flag", reason: "fetch_failed" });
  assert.deepEqual(checkOutcome({ ...base, failsBefore: 0, result: none("out_of_stock", "out_of_stock") }), { kind: "flag", reason: "out_of_stock" });
  assert.deepEqual(checkOutcome({ ...base, failsBefore: 0, result: none("out_of_stock", "third_party") }), { kind: "flag", reason: "no_valid_offer" });
  assert.deepEqual(checkOutcome({ ...base, failsBefore: 0, result: none("fetch_failed", "wrong_product") }), { kind: "flag", reason: "no_valid_offer" });
  assert.deepEqual(checkOutcome({ ...base, failsBefore: 0, result: softPrice([], { buffer: BUF, now: NOW }) }), { kind: "flag", reason: "no_valid_offer" });
});

test("a page read becomes a verdict; not knowing who sells it is NOT validated (fail closed)", () => {
  const read = (p: Partial<{ priceCents: number | null; inStock: boolean | null; samePage: boolean; firstParty: boolean | null }> = {}) => ({ kind: "read" as const, priceCents: 2000, inStock: true, samePage: true, firstParty: true, ...p });
  assert.equal(verdictFromReading(read()), "ok");
  assert.equal(verdictFromReading(read({ inStock: null })), "ok", "stock not stated: the price still counts");
  assert.equal(verdictFromReading(read({ inStock: false })), "out_of_stock");
  assert.equal(verdictFromReading(read({ firstParty: false })), "third_party");
  assert.equal(verdictFromReading(read({ firstParty: null })), "third_party");
  assert.equal(verdictFromReading(read({ samePage: false })), "wrong_product");
  assert.equal(verdictFromReading(read({ priceCents: null })), "no_price");
  assert.equal(verdictFromReading({ kind: "failed" }), "fetch_failed");
});

test("funding freshness: a missing or old check is never fresh", () => {
  assert.equal(isCheckFresh(new Date(NOW.getTime() - 35 * HOUR), NOW, 36 * HOUR), true);
  assert.equal(isCheckFresh(new Date(NOW.getTime() - 37 * HOUR), NOW, 36 * HOUR), false);
  assert.equal(isCheckFresh(null, NOW, 36 * HOUR), false);
  assert.equal(isCheckFresh("not a date", NOW, 36 * HOUR), false);
});

test("a page that did not load never LOWERS the price: only a definitive reading takes an offer out of the maximum (review M7)", () => {
  // Amazon $50.00 and Walmart $40.00, buffer 10%: the price is $55.00 (the highest valid offer + buffer).
  const B10 = { bps: 1000, minCents: 0 };
  const base = { confirmedCents: 5500, currentCents: 5500, failsBefore: 0, maxFails: 2, limitBps: SOFT_PRICE_AUTO_MOVE_BPS, allowUp: true };
  const read = (amazon: Partial<SoftOffer>, walmart: Partial<SoftOffer> = {}) => softPrice([offer({ listPriceCents: 5000, ...amazon }), offer({ ...WALMART, listPriceCents: 4000, ...walmart })], { buffer: B10, now: NOW });
  // Amazon's page fails ONCE. Walmart alone would give $44.00 (20% lower, inside the automatic limit) and gifts would
  // be secured $11.00 too cheap. The price must stay: it is a failed try.
  const failed = read({ verdict: "fetch_failed" });
  assert.equal(failed.ok && failed.priceCents, 4400);
  assert.deepEqual(checkOutcome({ ...base, result: failed }), { kind: "retry" });
  // It keeps failing: a person looks (flag), the price is still not lowered by the computer.
  assert.deepEqual(checkOutcome({ ...base, failsBefore: 1, result: failed }), { kind: "flag", reason: "fetch_failed" });
  // A DEFINITIVE reading (Amazon is out of stock) does take it out of the maximum: the price follows Walmart.
  assert.deepEqual(checkOutcome({ ...base, result: read({ verdict: "out_of_stock" }) }), { kind: "price", priceCents: 4400, moved: "down" });
  // The CHEAPER page fails while the dearest is read: the price is not lower than now → applied as usual (same / up).
  assert.deepEqual(checkOutcome({ ...base, result: read({}, { verdict: "fetch_failed" }) }), { kind: "price", priceCents: 5500, moved: "same" });
  assert.deepEqual(checkOutcome({ ...base, result: read({ listPriceCents: 5400 }, { verdict: "fetch_failed" }) }), { kind: "price", priceCents: 5940, moved: "up" });
  // Every page loaded: an ordinary drop is still applied.
  assert.deepEqual(checkOutcome({ ...base, result: read({ listPriceCents: 4600 }) }), { kind: "price", priceCents: 5060, moved: "down" });
});

test("December freeze (review 2, M2): only FRESHNESS is waived; an item that can't be bought needs a person", () => {
  // Shown, or only waiting for an admin's look at the price / a page that would not load: take stock as always.
  assert.equal(frozenLockKind({ status: "active" }), "reserve");
  assert.equal(frozenLockKind({ status: "active", soft: { flagReason: "price_jump" } }), "reserve"); // a child's private copy stays active
  assert.equal(frozenLockKind({ status: "hidden", soft: { flagReason: "price_jump" }, favorite: { flagReason: "price_jump" } }), "reserve"); // public listing hidden BY the flag
  assert.equal(frozenLockKind({ status: "hidden", favorite: { flagReason: "fetch_failed" } }), "reserve");
  // Gone, hidden by an admin, or flagged as not buyable: secured, but "needs a substitute" and no stock taken.
  assert.equal(frozenLockKind(null), "substitute"); // deleted
  assert.equal(frozenLockKind(undefined), "substitute");
  assert.equal(frozenLockKind({ status: "archived" }), "substitute");
  assert.equal(frozenLockKind({ status: "draft" }), "substitute");
  assert.equal(frozenLockKind({ status: "hidden" }), "substitute"); // hidden without a price flag
  assert.equal(frozenLockKind({ status: "hidden", hiddenAt: new Date(), soft: { flagReason: "price_jump" } }), "substitute"); // an ADMIN hid it
  for (const flagReason of ["out_of_stock", "no_valid_offer", "over_price", "something_new"]) {
    assert.equal(frozenLockKind({ status: "active", soft: { flagReason } }), "substitute");
    assert.equal(frozenLockKind({ status: "hidden", favorite: { flagReason } }), "substitute");
  }
});
