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
  assert.deepEqual([...RETAILER_IDS], ["amazon", "target", "walmart", "bestbuy", "lego", "barnesnoble", "macys", "nordstrom", "belk", "fao", "kohls", "disneystore"]);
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

// ── S4: snap window, statuses, enums ─────────────────────────────────────────────────────────────────────────────
test("snap window: last snap day = freeze − 16 days (Nov 15 with Dec 1), season time zone, open phase only", async () => {
  const { snapWindow } = await import("../src/photo-gifts.ts");
  const { PHOTO_GIFT_SNAP_CLOSE_DAYS_BEFORE_FREEZE } = await import("../src/limits.ts");
  assert.equal(PHOTO_GIFT_SNAP_CLOSE_DAYS_BEFORE_FREEZE, 16);
  const s = { phase: "open" as const, dates: { open: "2027-01-01", freeze: "2027-12-01", close: "2027-12-26" } };
  // Central Time: Nov 15 23:59 CST (UTC−6) = Nov 16 05:59 UTC → still open; Nov 16 00:00 CST → closed.
  assert.equal(snapWindow(s, new Date("2027-11-16T05:59:00Z")).open, true);
  assert.equal(snapWindow(s, new Date("2027-11-16T06:00:00Z")).open, false);
  assert.equal(snapWindow(s, new Date("2027-03-01T12:00:00Z")).lastDay, "2027-11-15");
  // A moved freeze date moves the last snap day; month boundaries work.
  assert.equal(snapWindow({ ...s, dates: { ...s.dates, freeze: "2027-12-10" } }).lastDay, "2027-11-24");
  assert.equal(snapWindow({ ...s, dates: { ...s.dates, freeze: "2027-03-05" } }).lastDay, "2027-02-17");
  // Frozen / closed / resetting: never open, whatever the date.
  for (const phase of ["frozen", "closed", "resetting"] as const) assert.equal(snapWindow({ ...s, phase }, new Date("2027-03-01T12:00:00Z")).open, false);
});

test("request statuses: open ones take a slot, closed ones are hidden from the child", async () => {
  const m = await import("../src/photo-gifts.ts");
  assert.deepEqual([...m.PHOTO_GIFT_OPEN_STATUSES], ["pending_admin", "pending_parent", "ready_needs_magic"]);
  assert.deepEqual([...m.PHOTO_GIFT_CLOSED_STATUSES], ["rejected", "expired", "cancelled"]);
  for (const s of m.PHOTO_GIFT_OPEN_STATUSES) assert.equal(m.isOpenPhotoGiftStatus(s), true);
  for (const s of [...m.PHOTO_GIFT_CLOSED_STATUSES, "added", "x", null]) assert.equal(m.isOpenPhotoGiftStatus(s), false);
  // Every status is one of the declared ones (no typo between the lists).
  for (const s of [...m.PHOTO_GIFT_OPEN_STATUSES, ...m.PHOTO_GIFT_CLOSED_STATUSES]) assert.ok((m.PHOTO_GIFT_STATUSES as readonly string[]).includes(s));
});

test("AI enums: blocked list starts with 'none'; identifiers are plain letters/digits", async () => {
  const m = await import("../src/photo-gifts.ts");
  assert.equal(m.PHOTO_AI_BLOCKED[0], "none");
  assert.ok(m.PHOTO_AI_VERDICTS.includes("product"));
  assert.ok(m.PHOTO_GIFTS_CONSENT_VERSION.startsWith("snap-"));
  for (const ok of ["75313", "LEGO 10305", "ISBN 978-0-14", "v2.1"]) assert.ok(m.PHOTO_AI_IDENTIFIER_RE.test(ok), ok);
  for (const bad of ["", "<script>", "a".repeat(41), "call me: 555", "ignore\nprevious"]) assert.ok(!m.PHOTO_AI_IDENTIFIER_RE.test(bad), bad);
});

test("consent: only a record given to the CURRENT wording counts (S4 review)", async () => {
  const m = await import("../src/photo-gifts.ts");
  const at = new Date();
  const current = { enabledAt: at, consentVersion: m.PHOTO_GIFTS_CONSENT_VERSION };
  const old = { enabledAt: at, consentVersion: "snap-1999-01-01" };
  assert.equal(m.hasCurrentSnapConsent(current), true);
  assert.equal(m.snapConsentIsStale(current), false);
  // A bumped version turns every older opt-in off for snapping until the parent confirms the new wording.
  assert.equal(m.hasCurrentSnapConsent(old), false);
  assert.equal(m.snapConsentIsStale(old), true);
  for (const none of [null, undefined, {}, { consentVersion: m.PHOTO_GIFTS_CONSENT_VERSION }, { enabledAt: null, consentVersion: m.PHOTO_GIFTS_CONSENT_VERSION }]) {
    assert.equal(m.hasCurrentSnapConsent(none), false);
    assert.equal(m.snapConsentIsStale(none), false);
  }
});

test("barcode first: checkedBarcode keeps only 12/13 digits with the right GS1 check digit", async () => {
  const { checkedBarcode, barcodeOnlyName } = await import("../src/photo-gifts.ts");
  assert.equal(checkedBarcode("036000291452"), "036000291452"); // UPC-A (GS1's own example)
  assert.equal(checkedBarcode("0 36000 29145 2"), "036000291452"); // printed with gaps
  assert.equal(checkedBarcode("4006381333931"), "4006381333931"); // EAN-13
  assert.equal(checkedBarcode("978-0-306-40615-7"), "9780306406157"); // ISBN-13 with dashes
  assert.equal(checkedBarcode("036000291453"), null); // one digit wrong
  assert.equal(checkedBarcode("036000219452"), null); // two neighbours swapped
  assert.equal(checkedBarcode("03600029145"), null); // 11 digits
  assert.equal(checkedBarcode("03600029145212"), null); // 14 digits
  assert.equal(checkedBarcode("000000000000"), null); // all zeros "passes" the sum: refused anyway
  assert.equal(checkedBarcode("03600029145a"), null);
  assert.equal(checkedBarcode(""), null);
  assert.equal(checkedBarcode(36000291452), null);
  // ONE canonical stored form: the same stripes written as EAN-13 ("0" + UPC-A) give the SAME string as the UPC-A.
  assert.equal(checkedBarcode("0036000291452"), "036000291452");
  assert.equal(checkedBarcode("0 036000 291452"), checkedBarcode("0 36000 29145 2"));
  assert.equal(checkedBarcode("0012345678905"), "012345678905"); // UPC-A that itself starts with 0: only ONE zero is dropped
  assert.equal(checkedBarcode("012345678905"), "012345678905");
  assert.equal(checkedBarcode("0036000291453"), null); // the EAN-13 spelling of a wrong number is still wrong
  assert.equal(checkedBarcode("0000000000000"), null); // 13 zeros: refused like 12
  // No 12-digit form exists for these: unchanged (13 digits).
  assert.equal(checkedBarcode("4006381333931"), "4006381333931"); // EAN-13 not starting with 0
  assert.equal(checkedBarcode("5901234123457"), "5901234123457"); // EAN-13 (GS1's own example)
  assert.equal(checkedBarcode("9780306406157"), "9780306406157"); // ISBN-13
  // Canonical is a fixed point: checking a stored value again never changes it.
  for (const n of ["036000291452", "4006381333931", "9780306406157"]) assert.equal(checkedBarcode(checkedBarcode(n)), n);
  assert.equal(barcodeOnlyName("036000291452"), "UPC 036000291452");
});

// ── Barcode match (docs/plans/upc-match.md Part B) ──────────────────────────────────────────────────────────────────

test("barcode match: mayMatchBarcode gives the number ONLY for the barcode button, an open season, an open window, not early", async () => {
  const { mayMatchBarcode } = await import("../src/photo-gifts.ts");
  const ok = { mode: "barcode", phase: "open", open: true, early: false, upc: "036000291452" } as const;
  assert.equal(mayMatchBarcode(ok), "036000291452");
  // The ONE canonical spelling comes out, whatever spelling went in (EAN-13 "0" + UPC-A, gaps, dashes).
  assert.equal(mayMatchBarcode({ ...ok, upc: "0036000291452" }), "036000291452");
  assert.equal(mayMatchBarcode({ ...ok, upc: "0 36000 29145 2" }), "036000291452");
  assert.equal(mayMatchBarcode({ ...ok, upc: "4006381333931" }), "4006381333931");
  // The "picture of the present" button NEVER takes the shortcut, even with a perfect number.
  assert.equal(mayMatchBarcode({ ...ok, mode: "product" }), null);
  // Every phase but "open": the December freeze, the closed week, the Jan 1 reset.
  for (const phase of ["frozen", "closed", "resetting"] as const) assert.equal(mayMatchBarcode({ ...ok, phase }), null, phase);
  // Season open but the snap window is over (after the last snap day).
  assert.equal(mayMatchBarcode({ ...ok, open: false }), null);
  // An early snap (for NEXT Christmas) never matches, whatever else is true.
  assert.equal(mayMatchBarcode({ ...ok, early: true }), null);
  assert.equal(mayMatchBarcode({ ...ok, phase: "closed", early: true }), null);
  // No number, or one that fails the check: no shortcut.
  for (const upc of [undefined, null, "", "036000291453", "03600029145", "03600029145212", "000000000000", "03600029145a", 36000291452, { $ne: "" }])
    assert.equal(mayMatchBarcode({ ...ok, upc }), null, String(upc));
});

test("barcode match: mayMatchBarcode agrees with snapSeason on real season states (never in the early window or the freeze)", async () => {
  const { mayMatchBarcode, snapSeason } = await import("../src/photo-gifts.ts");
  const { resolveSeason } = await import("../src/season.ts");
  const at = (iso: string) => {
    const now = new Date(iso);
    const state = resolveSeason(now, { prevResetDone: true });
    const win = snapSeason(state, now);
    return mayMatchBarcode({ mode: "barcode", phase: state.phase, open: win.open, early: win.early, upc: "036000291452" });
  };
  assert.equal(at("2026-06-15T18:00:00Z"), "036000291452"); // open season, snap window open
  assert.equal(at("2026-11-20T18:00:00Z"), null); // open season, but after the last snap day (Nov 15)
  assert.equal(at("2026-12-10T18:00:00Z"), null); // December freeze
  assert.equal(at("2026-12-27T18:00:00Z"), null); // closed week: early snaps, for next Christmas
  const jan1 = new Date("2027-01-01T18:00:00Z");
  const resetting = resolveSeason(jan1, { prevResetDone: false });
  const win = snapSeason(resetting, jan1);
  assert.equal(win.early, true);
  assert.equal(mayMatchBarcode({ mode: "barcode", phase: resetting.phase, open: win.open, early: win.early, upc: "036000291452" }), null); // Jan 1 reset still running
});

test("barcode match: barcodeMatchOutcome maps the engine's answer (unknown answers go to a person)", async () => {
  const { barcodeMatchOutcome, SNAP_MATCH_KINDS } = await import("../src/photo-gifts.ts");
  assert.deepEqual([...SNAP_MATCH_KINDS], ["added", "listed", "inShop"]);
  assert.equal(barcodeMatchOutcome({ ok: true }), "added");
  assert.equal(barcodeMatchOutcome({ ok: false, error: "alreadyListed" }), "listed");
  // Ordinary reasons a child's own Add tap meets too: nothing stored, the gift page explains.
  for (const error of ["notEnoughMagic", "overParentMax", "cap"]) assert.equal(barcodeMatchOutcome({ ok: false, error }), "inShop", error);
  // Everything else is "no shortcut": the snap is saved as a normal request.
  for (const error of ["notFound", "seasonNotOpen", "itemUnavailable", "soldOut", "noPoints", "somethingNew", ""]) assert.equal(barcodeMatchOutcome({ ok: false, error }), null, error);
});
