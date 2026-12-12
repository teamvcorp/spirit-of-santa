// The webhook's pool-year check (owner 2026-12-12: /donate open all year). Pure: no database, no Stripe.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_CHECKOUT_MS } from "@repo/lib/limits";
import { donationPoolCheck, POOL_CLOCK_SKEW_MS } from "../src/pool-check.ts";

const at = (iso: string) => new Date(iso);
// Dec 1 2026 00:00 CST = 06:00 UTC; Dec 1 2027 likewise.
const SHARE_2026 = at("2026-12-01T06:00:00Z");
const SHARE_2027 = at("2027-12-01T06:00:00Z");

test("a December gift: next Christmas's pool, nothing to check", () => {
  const r = donationPoolCheck({ claimedYear: 2027, expectedYear: 2027, expectedShareAt: SHARE_2027, openedAt: at("2026-12-12T18:00:00Z"), paidAt: at("2026-12-12T18:04:00Z") });
  assert.deepEqual(r, { year: 2027, problem: null });
});

test("a Nov 30 gift whose webhook arrives after the share-out still belongs to this Christmas (paid before it)", () => {
  // Opened 11 pm Nov 30 CST, paid 11:50 pm: the checkout expired at midnight, so it could not be paid later.
  const r = donationPoolCheck({ claimedYear: 2026, expectedYear: 2026, expectedShareAt: SHARE_2026, openedAt: at("2026-12-01T05:00:00Z"), paidAt: at("2026-12-01T05:50:00Z") });
  assert.deepEqual(r, { year: 2026, problem: null });
});

test("a forged or stale pool label never picks the pool: held for review, stamped with the RECOMPUTED year", () => {
  // Opened Dec 12 (rule says 2027) but labelled 2026 = the pool that was already shared out.
  const r = donationPoolCheck({ claimedYear: 2026, expectedYear: 2027, expectedShareAt: SHARE_2027, openedAt: at("2026-12-12T18:00:00Z"), paidAt: at("2026-12-12T18:01:00Z") });
  assert.deepEqual(r, { year: 2027, problem: "pool_year_mismatch" });
});

test("old checkout times reused on a new payment, or a time after the payment, are held for review", () => {
  const paidAt = at("2026-12-12T18:00:00Z");
  const tooOld = new Date(paidAt.getTime() - MAX_CHECKOUT_MS - POOL_CLOCK_SKEW_MS - 1000);
  assert.equal(donationPoolCheck({ claimedYear: 2026, expectedYear: 2026, expectedShareAt: SHARE_2026, openedAt: tooOld, paidAt }).problem, "checkout_too_old");
  const future = new Date(paidAt.getTime() + POOL_CLOCK_SKEW_MS + 1000);
  assert.equal(donationPoolCheck({ claimedYear: null, expectedYear: 2027, expectedShareAt: SHARE_2027, openedAt: future, paidAt }).problem, "opened_after_paid");
  // A little clock difference between our server and Stripe is fine.
  const skew = new Date(paidAt.getTime() + 60_000);
  assert.equal(donationPoolCheck({ claimedYear: null, expectedYear: 2027, expectedShareAt: SHARE_2027, openedAt: skew, paidAt }).problem, null);
});

test("a checkout that crossed its pool's share-out is held (expires_at should make this impossible)", () => {
  const r = donationPoolCheck({ claimedYear: 2026, expectedYear: 2026, expectedShareAt: SHARE_2026, openedAt: at("2026-12-01T05:00:00Z"), paidAt: SHARE_2026 });
  assert.deepEqual(r, { year: 2026, problem: "paid_after_share_out" });
});

test("checkouts opened before the rule shipped (no sos_pool) are checked by time alone", () => {
  const r = donationPoolCheck({ claimedYear: null, expectedYear: 2026, expectedShareAt: SHARE_2026, openedAt: at("2026-11-20T18:00:00Z"), paidAt: at("2026-11-20T18:05:00Z") });
  assert.deepEqual(r, { year: 2026, problem: null });
});
