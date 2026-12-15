import { test } from "node:test";
import assert from "node:assert/strict";
import { compareGiftRefs, formatGiftRef, giftRef, giftRefCounterKey, GIFT_REF_RE, legacyOrderRef } from "../src/gift-ref.ts";
import { retailerOrderNote } from "../src/photo-gifts.ts";

test("numbered ref: 2-digit year, dash, number padded to 4 digits", () => {
  assert.equal(formatGiftRef(2026, 1), "26-0001");
  assert.equal(formatGiftRef(2026, 42), "26-0042");
  assert.equal(formatGiftRef(2026, 9999), "26-9999");
  assert.equal(formatGiftRef(2027, 7), "27-0007");
  assert.equal(formatGiftRef(2100, 3), "00-0003");
});

test("numbered ref grows past 9999 instead of wrapping or truncating", () => {
  assert.equal(formatGiftRef(2026, 10_000), "26-10000");
  assert.equal(formatGiftRef(2026, 123_456), "26-123456");
  assert.ok(GIFT_REF_RE.test("26-10000"));
});

test("formatGiftRef refuses nonsense (a bug, never shown)", () => {
  for (const [y, n] of [[2026, 0], [2026, -1], [2026, 1.5], [1999, 1], [3000, 1], [Number.NaN, 1]] as const) {
    assert.throws(() => formatGiftRef(y, n), RangeError, `${y}/${n}`);
  }
});

test("the retailer note wraps the numbered ref (owner example SoS-26-0042)", () => {
  assert.equal(retailerOrderNote(formatGiftRef(2026, 42)), "SoS-26-0042");
});

test("giftRef: stored numbered ref wins; older gifts fall back to the OLD 6-hex code (printed labels still match)", () => {
  const id = "65f0a1b2c3d4e5f6a7b8c9d0";
  assert.equal(giftRef({ _id: id, ref: "26-0007" }), "26-0007");
  assert.equal(giftRef({ _id: id }), "B8C9D0");
  assert.equal(giftRef({ _id: id, ref: null }), "B8C9D0");
  assert.equal(giftRef({ _id: id, ref: "" }), "B8C9D0");
  assert.equal(giftRef({ _id: id }), legacyOrderRef(id), "fallback is exactly the old orderRef");
  // A malformed stored value is never shown (falls back) rather than printing something that matches no box.
  assert.equal(giftRef({ _id: id, ref: "<b>x</b>" }), "B8C9D0");
  // ObjectId-like values (lean() returns ObjectId objects) stringify the same way.
  assert.equal(giftRef({ _id: { toString: () => id } }), "B8C9D0");
});

test("one counter per Christmas", () => {
  assert.equal(giftRefCounterKey(2026), "giftRef:2026");
  assert.notEqual(giftRefCounterKey(2026), giftRefCounterKey(2027));
});

test("compareGiftRefs: by year, then NUMBER (26-10000 after 26-9999), old codes after numbered ones", () => {
  const refs = ["ABC123", "27-0001", "26-10000", "26-9999", "26-0002", "0FF00A", "26-0001"];
  assert.deepEqual([...refs].sort(compareGiftRefs), ["26-0001", "26-0002", "26-9999", "26-10000", "27-0001", "0FF00A", "ABC123"]);
  assert.equal(compareGiftRefs("26-0001", "26-0001"), 0);
});
