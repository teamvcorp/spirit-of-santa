import { test } from "node:test";
import assert from "node:assert/strict";
import { PHOTO_GIFT_CREDIT_HOLD_DAYS } from "@repo/lib/limits";
import { DAY_MS } from "@repo/lib/time";
import { backedFromLedger, paymentCleared, splitIdOf, type BackingPayment, type BackingRow } from "../src/backing.ts";

const now = new Date("2026-06-15T12:00:00Z");
const ago = (days: number) => new Date(now.getTime() - days * DAY_MS);
const SPLIT = "65a1b2c3d4e5f60718293a4b";
const SPLIT2 = "65a1b2c3d4e5f60718293a4c";

/** A Stripe-paid earn row + its Payment, `days` old. */
const paid = (pi: string, cp: number, days: number, extra: Partial<BackingPayment> = {}, type = "earn_tip") => ({
  row: { type, amountCentipoints: cp, cents: Math.ceil(cp * 1.5), stripePaymentIntentId: pi } satisfies BackingRow,
  pay: { stripePaymentIntentId: pi, status: "succeeded", refundedCents: 0, succeededAt: ago(days), createdAt: ago(days), ...extra } satisfies BackingPayment,
});
const backed = (available: number, rows: BackingRow[], payments: BackingPayment[]) =>
  backedFromLedger({ availableCentipoints: available, rows, payments, now });

test("owner rule: money counts once its payment is 7 days old", () => {
  assert.equal(PHOTO_GIFT_CREDIT_HOLD_DAYS, 7);
  const old = paid("pi_a", 3000, 7);
  const young = paid("pi_b", 2000, 6.99);
  assert.equal(backed(5000, [old.row, young.row], [old.pay, young.pay]), 3000);
  assert.equal(paymentCleared(old.pay, now), true);
  assert.equal(paymentCleared(young.pay, now), false);
});

test("tip, bonus and pay-up money all count the same way; failed payments never", () => {
  const t = paid("pi_t", 100, 10, {}, "earn_tip");
  const b = paid("pi_b", 200, 10, {}, "earn_bonus");
  const p = paid("pi_p", 400, 10, {}, "earn_payup");
  const f = paid("pi_f", 800, 10, { status: "failed" });
  assert.equal(backed(10_000, [t.row, b.row, p.row, f.row], [t.pay, b.pay, p.pay, f.pay]), 700);
});

test("refunded (fully or partly) money never counts", () => {
  const full = paid("pi_r1", 1000, 30, { refundedCents: 1500 });
  const part = paid("pi_r2", 1000, 30, { refundedCents: 1 });
  const ok = paid("pi_ok", 500, 30);
  assert.equal(backed(2500, [full.row, part.row, ok.row], [full.pay, part.pay, ok.pay]), 500);
});

test("disputed money counts only when the dispute was WON", () => {
  const open = paid("pi_d1", 1000, 30, { dispute: { stripeDisputeId: "dp_1", status: "needs_response" } });
  const lost = paid("pi_d2", 1000, 30, { dispute: { stripeDisputeId: "dp_2", status: "lost" } });
  const warn = paid("pi_d3", 1000, 30, { dispute: { stripeDisputeId: "dp_3", status: "warning_closed" } });
  const noStatus = paid("pi_d4", 1000, 30, { dispute: { stripeDisputeId: "dp_4" } });
  const won = paid("pi_d5", 1000, 30, { dispute: { stripeDisputeId: "dp_5", status: "won" } });
  const empty = paid("pi_d6", 1000, 30, { dispute: {} });
  const all = [open, lost, warn, noStatus, won, empty];
  assert.equal(backed(6000, all.map((x) => x.row), all.map((x) => x.pay)), 2000); // won + empty dispute object
});

test("adjustment credits never count (no money behind them); available still caps everything", () => {
  const tip = paid("pi_a", 1000, 30);
  const rows: BackingRow[] = [tip.row, { type: "adjustment_credit", amountCentipoints: 5000 }];
  assert.equal(backed(6000, rows, [tip.pay]), 1000);
  // available lower than cleared (e.g. a deletion forfeit we didn't load): the balance wins.
  assert.equal(backed(400, [tip.row], [tip.pay]), 400);
});

test("an earn row we can't trace to money doesn't count", () => {
  const noPayment = paid("pi_missing", 1000, 30);
  const zeroCents = paid("pi_zero", 1000, 30);
  const rows: BackingRow[] = [
    noPayment.row, // its Payment isn't there
    { ...zeroCents.row, cents: 0 },
    { type: "earn_tip", amountCentipoints: 1000 }, // no PaymentIntent, no split key
    { type: "earn_donation", amountCentipoints: 1000, idempotencyKey: "something-else" },
  ];
  assert.equal(backed(4000, rows, [zeroCents.pay]), 0);
});

test("outflows: escrow minus release, plus deletion forfeit, reset and debits; spend is NOT counted twice", () => {
  const tip = paid("pi_a", 10_000, 30);
  const g = "gift1";
  const rows: BackingRow[] = [
    tip.row,
    { type: "escrow", amountCentipoints: 3000, wishListItemId: g },
    { type: "spend", amountCentipoints: 3000, wishListItemId: g }, // left ESCROW: already counted at escrow time
    { type: "escrow", amountCentipoints: 1000, wishListItemId: "g2" },
    { type: "release", amountCentipoints: 1000, wishListItemId: "g2" },
    { type: "escrow", amountCentipoints: 500, wishListItemId: "g3" },
    { type: "forfeit", amountCentipoints: 500, wishListItemId: "g3" }, // gift forfeit: from escrow too
    { type: "adjustment_debit", amountCentipoints: 200 },
    { type: "forfeit", amountCentipoints: 100 }, // no gift = from available
    { type: "season_reset", amountCentipoints: 50 },
  ];
  // cleared 10000 − (3000 + 0 + 500 + 200 + 100 + 50) = 6150; the balance would be 6150 too.
  assert.equal(backed(6150, rows, [tip.pay]), 6150);
});

test("outflows are paid from clean money first (cautious): young money doesn't back a photo gift after spending", () => {
  const old = paid("pi_old", 3000, 30);
  const young = paid("pi_new", 3000, 1);
  const rows: BackingRow[] = [old.row, young.row, { type: "escrow", amountCentipoints: 2000, wishListItemId: "g" }];
  // available 4000, but only 3000 is clean and 2000 already went to a gift → 1000 backed.
  assert.equal(backed(4000, rows, [old.pay, young.pay]), 1000);
  // Outflows bigger than the clean money: never negative.
  assert.equal(backed(4000, [...rows, { type: "escrow", amountCentipoints: 2000, wishListItemId: "g4" }], [old.pay, young.pay]), 0);
});

test("pooled /donate share: counts only when EVERY source payment of the split is clean and past the hold", () => {
  const share = (split: string, cp: number): BackingRow => ({ type: "earn_donation", amountCentipoints: cp, idempotencyKey: `donation-split:${split}:all:kid1` });
  const src = (split: string, days: number, extra: Partial<BackingPayment> = {}): BackingPayment => ({ splitId: split, status: "succeeded", refundedCents: 0, succeededAt: ago(days), ...extra });
  assert.equal(backed(600, [share(SPLIT, 600)], [src(SPLIT, 20), src(SPLIT, 8)]), 600);
  assert.equal(backed(600, [share(SPLIT, 600)], [src(SPLIT, 20), src(SPLIT, 3)]), 0, "newest source too young");
  assert.equal(backed(600, [share(SPLIT, 600)], [src(SPLIT, 20), src(SPLIT, 20, { refundedCents: 500 })]), 0, "one refunded source");
  assert.equal(backed(600, [share(SPLIT, 600)], [src(SPLIT, 20, { dispute: { stripeDisputeId: "dp_x", status: "under_review" } })]), 0, "disputed source");
  assert.equal(backed(600, [share(SPLIT, 600)], []), 0, "no source payment found");
  // Two runs: only the clean one counts.
  assert.equal(backed(1000, [share(SPLIT, 600), share(SPLIT2, 400)], [src(SPLIT, 20), src(SPLIT2, 20, { refundedCents: 1 })]), 600);
  // A ZIP pool share has the same key shape.
  assert.equal(backed(300, [{ type: "earn_donation", amountCentipoints: 300, idempotencyKey: `donation-split:${SPLIT}:90210:kid1` }], [src(SPLIT, 20)]), 300);
});

test("splitIdOf reads only real split keys", () => {
  assert.equal(splitIdOf({ type: "earn_donation", idempotencyKey: `donation-split:${SPLIT}:all:abc` }), SPLIT);
  assert.equal(splitIdOf({ type: "earn_tip", idempotencyKey: `donation-split:${SPLIT}:all:abc` }), null);
  assert.equal(splitIdOf({ type: "earn_donation", idempotencyKey: "donation-split:not-an-id:all:abc" }), null);
  assert.equal(splitIdOf({ type: "earn_donation", idempotencyKey: null }), null);
});

test("payment date: succeededAt, else createdAt; neither = not cleared", () => {
  assert.equal(paymentCleared({ status: "succeeded", createdAt: ago(10) }, now), true);
  assert.equal(paymentCleared({ status: "succeeded", succeededAt: ago(1), createdAt: ago(10) }, now), false);
  assert.equal(paymentCleared({ status: "succeeded" }, now), false);
});

test("an unknown ledger type fails closed (throws) instead of guessing", () => {
  assert.throws(() => backed(100, [{ type: "mystery", amountCentipoints: 1 }], []), /unknown ledger type/);
});
