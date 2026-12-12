/**
 * Webhook side of the pool-year rule (owner 2026-12-12: /donate open all year). PURE, unit-tested
 * (packages/payments/test/pool-check.test.ts); the handler (handlers.ts) feeds it and stamps Payment.seasonYear.
 *
 * Why the webhook re-checks instead of trusting the year in the metadata:
 *  - Only our server (secret key) can write PaymentIntent metadata, so a donor can't forge it from the browser. But
 *    a bug, a stale deploy or a leaked key could still label a gift with a pool that was already shared out, and
 *    the split would then never see it (stranded money). So the year is RECOMPUTED here from the time our server
 *    opened the checkout, with the same rule the page used (donationPoolYear), and anything that doesn't add up is
 *    held for an admin (fulfilment "review", needsReview) instead of joining a pool. Same pattern as the money checks.
 *  - Which clock? The pool depends on when the checkout was OPENED (our server's clock, `sos_pool_at`), not on when
 *    the webhook arrives (Stripe retries for days: a Nov 30 gift may be delivered on Dec 2 and still belongs to this
 *    Christmas). Stripe's own `PaymentIntent.created` (made when the donor pays, Stripe's clock, can't be set by us
 *    or the donor) bounds it: a checkout lives at most MAX_CHECKOUT_MS and is paid after it was opened.
 */
import { MAX_CHECKOUT_MS } from "@repo/lib/limits";

/** Our servers' and Stripe's clocks may differ by a little; anything beyond this is "doesn't add up". */
export const POOL_CLOCK_SKEW_MS = 5 * 60_000;

export type PoolProblem = "pool_year_mismatch" | "opened_after_paid" | "checkout_too_old" | "paid_after_share_out";

export type PoolCheckInput = {
  /** The year our server wrote into the checkout (`sos_pool`); null for checkouts opened before this rule shipped. */
  claimedYear: number | null;
  /** donationPoolYear(openedAt, season at openedAt), recomputed on the server now. */
  expectedYear: number;
  /** When that pool is shared out (start of its freeze date). */
  expectedShareAt: Date;
  /** When our server opened the checkout (`sos_pool_at`, older checkouts `sos_ack_at`, else paidAt). */
  openedAt: Date;
  /** Stripe's PaymentIntent.created (with Checkout: the moment the donor paid). */
  paidAt: Date;
};

/** The pool year to stamp (always the recomputed one) and, if anything is inconsistent, why it is held for review. */
export function donationPoolCheck(i: PoolCheckInput): { year: number; problem: PoolProblem | null } {
  const problem: PoolProblem | null =
    i.claimedYear !== null && i.claimedYear !== i.expectedYear
      ? "pool_year_mismatch" // a label that disagrees with the rule: never trust it to pick a pool
      : i.openedAt.getTime() > i.paidAt.getTime() + POOL_CLOCK_SKEW_MS
        ? "opened_after_paid" // impossible for a real checkout
        : i.paidAt.getTime() - i.openedAt.getTime() > MAX_CHECKOUT_MS + POOL_CLOCK_SKEW_MS
          ? "checkout_too_old" // an old label reused on a new payment
          : i.paidAt.getTime() >= i.expectedShareAt.getTime()
            ? "paid_after_share_out" // the checkout crossed its pool's share-out (expires_at should prevent this)
            : null;
  return { year: i.expectedYear, problem };
}
