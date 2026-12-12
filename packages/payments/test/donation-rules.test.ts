// Review fixes 2026-12-12 (donate-year-round): pure rules for gifts held for a check (M1), the receipt date (M2), the
// "money that stayed" filter (M3) and appended review reasons (M4). No database, no Stripe.
import { test } from "node:test";
import assert from "node:assert/strict";
import { KEPT_MONEY_MATCH } from "@repo/db";
import { giftMoment } from "@repo/lib/donations";
import {
  appendReviewReason,
  moneyGone,
  receiptNumber,
  releaseDesignation,
  releasePoolYear,
  REVIEW_REASON_MAX,
  reviewCasFilter,
  reviewChoices,
  reviewTarget,
  type ReviewGift,
} from "../src/donation-rules.ts";

const gift = (g: Partial<ReviewGift> = {}): ReviewGift => ({ fulfilment: "review", refundedCents: 0, dispute: null, zip: null, storeGift: false, designation: "zip", ...g });

// ── M1: the state machine ──────────────────────────────────────────────────────────────────────────────────────────

test("M1 a ZIP gift held for a check: release to its ZIP pool, general fund, or keep", () => {
  const g = gift({ zip: "50588" });
  assert.deepEqual(reviewChoices(g), ["pool", "general", "keep"]);
  assert.deepEqual(reviewTarget(g, "pool"), { fulfilment: "held", designation: "zip" });
  assert.deepEqual(reviewTarget(g, "general"), { fulfilment: "general", designation: "general" });
  assert.deepEqual(reviewTarget(g, "keep"), { fulfilment: "review" });
});

test("M1 release goes where the STORED ZIP / store link says, never the label", () => {
  // label says general, but a ZIP was stored (a designation_mismatch): release to the ZIP pool
  assert.equal(releaseDesignation({ zip: "50588", storeGift: false, designation: "general" }), "zip");
  assert.equal(releaseDesignation({ zip: null, storeGift: true, designation: "general" }), "allKids");
  assert.equal(releaseDesignation({ zip: null, storeGift: false, designation: "zip" }), "general"); // new-style, no ZIP
  assert.equal(releaseDesignation({ zip: null, storeGift: false, designation: null }), "allKids"); // pre-2026-12-12 promise
});

test("M1 a whole-program gift has no separate pool: general fund or keep", () => {
  const g = gift({ designation: "general", fulfilment: "general" });
  assert.deepEqual(reviewChoices(g), ["general", "keep"]);
  assert.deepEqual(reviewTarget(g, "keep"), { fulfilment: "review" }); // out of the general-fund totals too
});

test("M1 refunded or still-disputed money is NEVER releasable (pool or general): keep only", () => {
  assert.deepEqual(reviewChoices(gift({ zip: "50588", refundedCents: 100 })), ["keep"]);
  for (const status of ["needs_response", "under_review", "lost", "warning_needs_response", "warning_closed", "prevented"]) {
    assert.deepEqual(reviewChoices(gift({ zip: "50588", dispute: { stripeDisputeId: "dp_1", status } })), ["keep"], status);
  }
  assert.equal(moneyGone({ refundedCents: 0, dispute: null }), false);
  assert.equal(moneyGone({ refundedCents: 0, dispute: { stripeDisputeId: "dp_1" } }), true); // id but no status yet = disputed
});

test("M5 a WON dispute may be released (the money is ours again)", () => {
  const g = gift({ fulfilment: "held", zip: "50588", dispute: { stripeDisputeId: "dp_1", status: "won" } });
  assert.equal(moneyGone(g), false);
  assert.deepEqual(reviewChoices(g), ["pool", "general", "keep"]);
  // ...but a won dispute that was ALSO refunded is not
  assert.deepEqual(reviewChoices({ ...g, refundedCents: 500 }), ["keep"]);
});

test("M1 money already shared or kept (credited / retained) can only be marked checked; nothing changes", () => {
  for (const f of ["credited", "retained"]) {
    const g = gift({ fulfilment: f, refundedCents: 500 });
    assert.deepEqual(reviewChoices(g), ["keep"]);
    assert.deepEqual(reviewTarget(g, "keep"), { fulfilment: f });
  }
  assert.deepEqual(reviewChoices(gift({ fulfilment: "none" })), []); // not a paid gift state
});

test("M1 pool year: a pool that still shares keeps the gift; a finished one moves it to the pool being collected", () => {
  const Y = 2026;
  // Opened Nov 20 (pool Y), released Dec 12 while frozen: Y's daily split run shares it (late-gift design).
  assert.deepEqual(releasePoolYear({ openedPoolYear: Y, season: { year: Y, phase: "frozen" }, currentPoolYear: Y + 1 }), { year: Y, moved: false });
  // Released Dec 28 (closed): Y's sharing is over -> next Christmas, admin told.
  assert.deepEqual(releasePoolYear({ openedPoolYear: Y, season: { year: Y, phase: "closed" }, currentPoolYear: Y + 1 }), { year: Y + 1, moved: true });
  // Released next year: Y is long over.
  assert.deepEqual(releasePoolYear({ openedPoolYear: Y, season: { year: Y + 1, phase: "open" }, currentPoolYear: Y + 1 }), { year: Y + 1, moved: true });
  // A December gift (pool Y+1) released in December or after Jan 1: still its own pool.
  assert.deepEqual(releasePoolYear({ openedPoolYear: Y + 1, season: { year: Y, phase: "closed" }, currentPoolYear: Y + 1 }), { year: Y + 1, moved: false });
  assert.deepEqual(releasePoolYear({ openedPoolYear: Y + 1, season: { year: Y + 1, phase: "resetting" }, currentPoolYear: Y + 1 }), { year: Y + 1, moved: false });
  // Open season, this year's pool: shared on Dec 1 as usual.
  assert.deepEqual(releasePoolYear({ openedPoolYear: Y, season: { year: Y, phase: "open" }, currentPoolYear: Y }), { year: Y, moved: false });
});

test("M1 compare-and-set: the write must match exactly what the admin saw (plain equalities, null = missing)", () => {
  const seenAt = new Date("2026-12-12T18:00:00.123Z");
  const f = reviewCasFilter("abc", { updatedAt: seenAt, fulfilment: "review", refundedCents: undefined, disputeStatus: undefined, reviewReason: "Not credited: x" });
  assert.deepEqual(f, {
    _id: "abc",
    updatedAt: seenAt, // ANY write since the page was drawn (webhook, another admin) changes it
    purpose: "donation",
    status: "succeeded",
    needsReview: true,
    fulfilment: "review",
    refundedCents: 0,
    "dispute.status": null,
    reviewReason: "Not credited: x",
  });
  // No operator objects anywhere (sanitizeFilter would strip them unless wrapped in trusted()).
  for (const v of Object.values(f)) assert.ok(v === null || v instanceof Date || typeof v !== "object", JSON.stringify(v));
});

// ── M2: receipt date = when the donor paid ─────────────────────────────────────────────────────────────────────────

test("M2 giftMoment prefers the payment moment over webhook processing time", () => {
  const paidAt = new Date("2027-01-01T05:50:00Z"); // Dec 31 2026, 11:50 pm Central
  const succeededAt = new Date("2027-01-01T06:10:00Z"); // Jan 1 2027, 12:10 am Central (webhook late)
  const createdAt = new Date("2027-01-01T06:10:01Z");
  assert.equal(giftMoment({ paidAt, succeededAt, createdAt }), paidAt);
  assert.equal(giftMoment({ succeededAt, createdAt }), succeededAt); // rows from before paidAt existed
  assert.equal(giftMoment({ createdAt }), createdAt);
  const fallback = new Date("2026-06-01T00:00:00Z");
  assert.equal(giftMoment({}, fallback), fallback);
});

test("M2 the receipt number's year is the TAX year of the payment moment (Central Time), not processing time", () => {
  const pi = "pi_TestCaseSensitive123";
  assert.match(receiptNumber(pi, new Date("2027-01-01T05:50:00Z")), /^SOS-2026-[0-9A-F]{12}$/); // Dec 31 CT
  assert.match(receiptNumber(pi, new Date("2027-01-01T06:10:00Z")), /^SOS-2027-[0-9A-F]{12}$/); // Jan 1 CT
  // Same id, same hash; a different case = a different payment = a different number.
  assert.equal(receiptNumber(pi, new Date("2026-05-01T12:00:00Z")).slice(9), receiptNumber(pi, new Date("2026-06-01T12:00:00Z")).slice(9));
  assert.notEqual(receiptNumber(pi, new Date("2026-05-01T12:00:00Z")), receiptNumber(pi.toLowerCase(), new Date("2026-05-01T12:00:00Z")));
});

// ── M3: one "money that stayed" rule for totals and the split ─────────────────────────────────────────────────────

test("M3 totals exclude refunded, disputed (unless won) and flagged gifts", () => {
  assert.deepEqual(KEPT_MONEY_MATCH, { refundedCents: 0, "dispute.status": { $in: [null, "won"] }, needsReview: { $ne: true } });
});

// ── M4: reasons are appended ───────────────────────────────────────────────────────────────────────────────────────

test("M4 a refund/dispute keeps the earlier reason, once, within the length limit", () => {
  const first = "Community gift held for a check: pool_year_mismatch (pool 2027)";
  const refund = "Refund issued in Stripe. Policy is no refunds; points were NOT taken back.";
  assert.equal(appendReviewReason(undefined, refund), refund);
  assert.equal(appendReviewReason(first, refund), `${first} | ${refund}`);
  assert.equal(appendReviewReason(`${first} | ${refund}`, refund), `${first} | ${refund}`); // same event twice
  const long = appendReviewReason("x".repeat(280), refund);
  assert.ok(long.length <= REVIEW_REASON_MAX, String(long.length));
  assert.ok(long.endsWith(` | ${refund}`) && long.startsWith("xxx") && long.includes("…"));
});
