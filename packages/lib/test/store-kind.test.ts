// Snap a Gift S1: the pure "house store" and "private item" rules (docs/plans/photo-gifts.md).
import { test } from "node:test";
import assert from "node:assert/strict";
import { HOUSE_STORE_SLUG, isPlatformStore, PLATFORM_STORE_KIND, privateItemVisibleTo, STORE_KINDS } from "../src/store.ts";

test("store kinds: partner + platform; only 'platform' is the house store (old records without kind are partners)", () => {
  assert.deepEqual([...STORE_KINDS], ["partner", "platform"]);
  assert.equal(PLATFORM_STORE_KIND, "platform");
  assert.equal(isPlatformStore("platform"), true);
  assert.equal(isPlatformStore("partner"), false);
  assert.equal(isPlatformStore(undefined), false); // a store saved before the field existed
  assert.equal(isPlatformStore(null), false);
  assert.equal(isPlatformStore("PLATFORM"), false); // exact value only
});

test("house store slug fits the Store slug rule", () => {
  assert.match(HOUSE_STORE_SLUG, /^[a-z0-9-]{3,60}$/);
});

test("private item: visible only to its own child; ordinary items to everyone; no kid = fail closed", () => {
  const kid = "65a1b2c3d4e5f6a7b8c9d0e1";
  const other = "65a1b2c3d4e5f6a7b8c9d0e2";
  // Ordinary item (no privateForKidId, or null from the DB): everyone.
  assert.equal(privateItemVisibleTo(undefined, other), true);
  assert.equal(privateItemVisibleTo(null, undefined), true);
  // Private: only that child, compared as strings (an ObjectId-like value works too).
  assert.equal(privateItemVisibleTo(kid, kid), true);
  assert.equal(privateItemVisibleTo({ toString: () => kid }, kid), true);
  assert.equal(privateItemVisibleTo(kid, other), false);
  assert.equal(privateItemVisibleTo(kid, undefined), false);
  assert.equal(privateItemVisibleTo(kid, null), false);
  assert.equal(privateItemVisibleTo(kid, ""), false);
});
