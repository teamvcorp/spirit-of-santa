// Elf Shop "add any time + stay year to year" (owner 2026-12-22): the pure rules. No database needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FAVORITE_STOCK } from "@repo/lib/limits";
import { resolveSeason } from "@repo/lib/season";
import { carryOverFields, ELF_SHOP_CARRY_STATUSES, shopAddSeason, upsertsDespiteDuplicates, type CarrySource } from "../src/elf-shop-carry.ts";

/** Noon in Chicago on a calendar day (18:00 UTC is 12:00 CST: safely inside the day in the season's time zone). */
const day = (iso: string) => new Date(`${iso}T18:00:00Z`);

// ── Which season an add goes into ────────────────────────────────────────────────────────────────────────────────

test("open season (June): added to this year, children can add it now", () => {
  assert.deepEqual(shopAddSeason(resolveSeason(day("2026-06-15"))), { seasonYear: 2026, kidsCanAddNow: true });
});

test("frozen (Dec 1 – 25): added to THIS year (the Jan 1 copy carries it on); children can't add now", () => {
  for (const d of ["2026-12-01", "2026-12-22", "2026-12-25"]) {
    const s = resolveSeason(day(d));
    assert.equal(s.phase, "frozen");
    assert.deepEqual(shopAddSeason(s), { seasonYear: 2026, kidsCanAddNow: false });
  }
});

test("closed (Dec 26 – 31): still THIS year, so it is on the admin page now and is copied on Jan 1", () => {
  for (const d of ["2026-12-26", "2026-12-31"]) {
    const s = resolveSeason(day(d));
    assert.equal(s.phase, "closed");
    assert.deepEqual(shopAddSeason(s), { seasonYear: 2026, kidsCanAddNow: false });
  }
});

test("Jan 1 while the reset runs: straight into the NEW year (whether or not the copy ran yet)", () => {
  const s = resolveSeason(day("2027-01-01"), { prevResetDone: false });
  assert.equal(s.phase, "resetting");
  assert.deepEqual(shopAddSeason(s), { seasonYear: 2027, kidsCanAddNow: false });
});

test("Jan 1 after the reset: the new year, open", () => {
  assert.deepEqual(shopAddSeason(resolveSeason(day("2027-01-01"), { prevResetDone: true })), { seasonYear: 2027, kidsCanAddNow: true });
});

test("an admin force-freeze in summer: still this year, children can't add", () => {
  assert.deepEqual(shopAddSeason(resolveSeason(day("2026-07-04"), { forceFrozen: true })), { seasonYear: 2026, kidsCanAddNow: false });
});

// ── What the Jan 1 copy writes ───────────────────────────────────────────────────────────────────────────────────

const HOUSE = "64b000000000000000000001";
const checkedAt = new Date("2026-11-20T15:00:00Z");
const shared = (over: Partial<CarrySource> = {}): CarrySource => ({
  _id: "64b0000000000000000000aa",
  status: "active",
  name: "Space Rocket",
  nameEs: "Cohete espacial",
  description: "A rocket",
  category: "toys",
  photo: { url: "https://blob.example/items/h/rocket.webp", pathname: "items/h/rocket.webp" },
  priceCents: 3300,
  retailer: "lego",
  productUrl: "https://www.lego.com/en-us/product/space-rocket-12345",
  productKey: "lego:12345",
  ageGrade: "6_8",
  favorite: { source: "shop", checkedAt, listPriceCents: 2800, taxShipCents: 200, bufferBps: 1000, failCount: 1, addedBy: "64b0000000000000000000ad" },
  ...over,
});

test("a shared item: price, names, picture, description, category, link, key, age and the price-check record are copied", () => {
  const c = carryOverFields(shared(), HOUSE, 2027);
  assert.deepEqual(c, {
    storeId: HOUSE,
    seasonYear: 2027,
    name: "Space Rocket",
    nameEs: "Cohete espacial",
    description: "A rocket",
    category: "toys",
    photo: { url: "https://blob.example/items/h/rocket.webp", pathname: "items/h/rocket.webp" },
    priceCents: 3300,
    inventory: FAVORITE_STOCK,
    status: "active",
    retailer: "lego",
    productUrl: "https://www.lego.com/en-us/product/space-rocket-12345",
    productKey: "lego:12345",
    ageGrade: "6_8",
    favorite: { source: "shop", checkedAt, listPriceCents: 2800, taxShipCents: 200, bufferBps: 1000, failCount: 1, addedBy: "64b0000000000000000000ad" },
    stats: { views: 0 },
  });
});

// Barcode on Elf Shop items (docs/plans/upc-match.md Part A): the number identifies the product, so it must survive Jan 1.
test("a barcode number is carried over as it is; an item without one gets no barcode key at all", () => {
  const withUpc = carryOverFields(shared({ upc: "036000291452" }), HOUSE, 2027);
  assert.equal(withUpc?.upc, "036000291452");
  for (const none of [shared(), shared({ upc: null }), shared({ upc: "" })]) {
    const c = carryOverFields(none, HOUSE, 2027);
    assert.ok(c);
    assert.equal("upc" in c, false, "no empty string or null is written (the lookup is an equality match)");
  }
});

test("the copy writes only the ONE canonical barcode spelling; a number that fails the check is dropped", () => {
  // Saved before the canonical rule as EAN-13 ("0" + UPC-A): arrives in the new season as the 12-digit UPC-A.
  assert.equal(carryOverFields(shared({ upc: "0036000291452" }), HOUSE, 2027)?.upc, "036000291452");
  assert.equal(carryOverFields(shared({ upc: "4006381333931" }), HOUSE, 2027)?.upc, "4006381333931", "an EAN-13 not starting with 0 is unchanged");
  const bad = carryOverFields(shared({ upc: "036000291453" }), HOUSE, 2027);
  assert.ok(bad, "the item itself is still copied");
  assert.equal("upc" in bad, false, "a wrong check digit (hand-edited data) is not carried");
});

test("a barcode never makes a private or un-shared item copyable", () => {
  assert.equal(carryOverFields(shared({ upc: "036000291452", privateForKidId: "64b0000000000000000000c1" }), HOUSE, 2027), null);
  assert.equal(carryOverFields(shared({ upc: "036000291452", status: "archived" }), HOUSE, 2027), null);
  // A flagged (hidden) item keeps its number: it is copied still hidden, and the number is still "in use".
  assert.equal(carryOverFields(shared({ upc: "036000291452", status: "hidden" }), HOUSE, 2027)?.upc, "036000291452");
});

test("SAFETY: the price-check date is copied as it is, never made 'today' (an old check keeps the item out of sight)", () => {
  const c = carryOverFields(shared(), HOUSE, 2027);
  assert.equal(c?.favorite.checkedAt.getTime(), checkedAt.getTime());
});

test("a hidden (flagged) item is copied STILL hidden, with its flag", () => {
  const flaggedAt = new Date("2026-11-25T10:00:00Z");
  const c = carryOverFields(shared({ status: "hidden", favorite: { source: "request", checkedAt, failCount: 2, flagReason: "over_price", flaggedAt, lastSeenCents: 4100 } }), HOUSE, 2027);
  assert.equal(c?.status, "hidden");
  assert.deepEqual(c?.favorite, { source: "request", checkedAt, failCount: 2, flagReason: "over_price", flaggedAt, lastSeenCents: 4100 });
});

test("an un-shared (archived) item is NOT copied: that is the admin's delete", () => {
  assert.equal(carryOverFields(shared({ status: "archived" }), HOUSE, 2027), null);
  assert.equal(carryOverFields(shared({ status: "draft" }), HOUSE, 2027), null);
  assert.deepEqual([...ELF_SHOP_CARRY_STATUSES], ["active", "hidden"]);
});

test("a PRIVATE one-child photo gift is NEVER copied (even if it looked like a listing)", () => {
  assert.equal(carryOverFields(shared({ privateForKidId: "64b0000000000000000000c1" }), HOUSE, 2027), null);
  // The usual private item: no favorite listing at all.
  assert.equal(carryOverFields(shared({ privateForKidId: "64b0000000000000000000c1", favorite: null }), HOUSE, 2027), null);
});

test("not an Elf Shop listing (no favorite), no product key or no price: not copied", () => {
  assert.equal(carryOverFields(shared({ favorite: null }), HOUSE, 2027), null);
  assert.equal(carryOverFields(shared({ productKey: undefined }), HOUSE, 2027), null);
  assert.equal(carryOverFields(shared({ priceCents: 0 }), HOUSE, 2027), null);
  assert.equal(carryOverFields(shared({ priceCents: null }), HOUSE, 2027), null);
});

test("stock starts fresh (no shelf: last season's reservations don't count), whatever was left", () => {
  const c = carryOverFields({ ...shared(), ...({ inventory: 3 } as object) }, HOUSE, 2027);
  assert.equal(c?.inventory, FAVORITE_STOCK);
});

test("optional fields that are missing are left out (no empty strings or nulls written)", () => {
  const c = carryOverFields(shared({ nameEs: undefined, description: null, category: undefined, photo: null, ageGrade: undefined }), HOUSE, 2027);
  assert.ok(c);
  for (const k of ["nameEs", "description", "category", "photo", "ageGrade"]) assert.equal(k in c, false, k);
});

test("the copy never carries a child, request or source-copy id", () => {
  const c = carryOverFields({ ...shared(), ...({ photoRequestId: "64b0000000000000000000ee", copiedFromItemId: "64b0000000000000000000ef" } as object) }, HOUSE, 2027);
  assert.ok(c);
  for (const k of ["privateForKidId", "photoRequestId", "copiedFromItemId", "_id"]) assert.equal(k in c, false, k);
});

// ── The copy's bulk write: "lost only on a unique index" is fine, anything else is a failure ─────────────────────

test("upsertsDespiteDuplicates: every write error is a duplicate key → the upserts that did happen", () => {
  assert.equal(upsertsDespiteDuplicates({ writeErrors: [{ code: 11000 }, { code: 11000 }], result: { upsertedCount: 3 } }), 3);
  // Older driver shapes: the code on `err`, or one object instead of a list.
  assert.equal(upsertsDespiteDuplicates({ writeErrors: [{ err: { code: 11000 } }], result: { upsertedCount: 1 } }), 1);
  assert.equal(upsertsDespiteDuplicates({ writeErrors: { code: 11000 }, result: { upsertedCount: 0 } }), 0);
  // A single duplicate can arrive as a plain error; no result = nothing counted.
  assert.equal(upsertsDespiteDuplicates({ code: 11000 }), 0);
});

test("upsertsDespiteDuplicates: ANY other failure → null (the caller re-throws: the year is not marked done)", () => {
  assert.equal(upsertsDespiteDuplicates({ writeErrors: [{ code: 11000 }, { code: 121 }], result: { upsertedCount: 5 } }), null);
  assert.equal(upsertsDespiteDuplicates({ writeErrors: [{}], result: { upsertedCount: 5 } }), null);
  assert.equal(upsertsDespiteDuplicates({ code: 50 }), null); // e.g. a time-out
  assert.equal(upsertsDespiteDuplicates(new Error("network")), null);
  assert.equal(upsertsDespiteDuplicates(Object.assign(new Error("Validation failed"), { validationErrors: [new Error("cast")] })), null);
  for (const v of [null, undefined, "boom", 11000]) assert.equal(upsertsDespiteDuplicates(v), null);
});
