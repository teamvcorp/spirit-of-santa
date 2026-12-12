/**
 * PURE rules for community gifts after they are paid (review fixes 2026-12-12). No database, no Stripe: unit-tested in
 * packages/payments/test/donation-rules.test.ts. The services that use them:
 *  - donation-review.ts (admin decides on a gift "held for a check": M1),
 *  - receipts.ts (receipt number from the payment moment: M2),
 *  - handlers.ts (a refund/dispute ADDS to the review reason: M4).
 *
 * Teaching note: keeping the decision rules pure (input = a plain object, output = a plain answer) means the tests can
 * try every state, and the service code is left with only the boring parts (read, compare-and-set, audit).
 */
import { createHash } from "node:crypto";
import type { DonationDesignation } from "@repo/lib/donations";
import { getSeasonYear, type SeasonPhase } from "@repo/lib/season";

// ── M2: receipt number ───────────────────────────────────────────────────────────────────────────────────────────

/**
 * "SOS-<tax year>-<12 hex>". The hash is of the FULL (case-sensitive) PaymentIntent id: no two payments share a
 * number. The year is the TAX year = the Central-Time calendar year of the moment the donor PAID (giftMoment), never
 * the pool year (a Dec 12 2026 gift for Christmas 2027 reads SOS-2026-...) and never the webhook's processing time (a
 * Dec 31 gift processed on Jan 1 stays 2026).
 */
export function receiptNumber(piId: string, donatedAt: Date): string {
  return `SOS-${getSeasonYear(donatedAt)}-${createHash("sha256").update(piId).digest("hex").slice(0, 12).toUpperCase()}`;
}

// ── M4: review reasons are appended, never overwritten ───────────────────────────────────────────────────────────

/** Payment.reviewReason maxlength (models/payment.ts). */
export const REVIEW_REASON_MAX = 300;

/**
 * Add a reason to the one already there ("earlier | later"), so a refund or dispute never hides WHY a gift was
 * first held (e.g. a pool-label problem). The same text twice is kept once. Over the limit, the EARLIER text is
 * shortened (with "…"): the newest event is what the admin must act on now, and the audit/Stripe keep the rest.
 */
export function appendReviewReason(earlier: string | null | undefined, add: string): string {
  const a = add.slice(0, REVIEW_REASON_MAX);
  if (!earlier) return a;
  if (earlier === a || earlier.endsWith(` | ${a}`)) return earlier;
  const joined = `${earlier} | ${a}`;
  if (joined.length <= REVIEW_REASON_MAX) return joined;
  const room = REVIEW_REASON_MAX - a.length - 4; // " | " + "…"
  return room > 0 ? `${earlier.slice(0, room)}… | ${a}` : a;
}

// ── M1: what an admin may do with a gift held for a check ────────────────────────────────────────────────────────

/**
 * The three decisions (admin /donations):
 *  - pool    = "Release to pool": held in the pool its stored ZIP / store says (never the metadata label), for the
 *              Christmas it was given toward (see releasePoolYear), with a tax receipt.
 *  - general = "Count as general fund": unrestricted (fulfilment "general"), never split, with a tax receipt. For a
 *              gift the donor gave to KIDS this changes a restricted gift: only with the donor's agreement (the admin
 *              copy says so).
 *  - keep    = "Keep held (refund in Stripe)": stays out of every pool and total (fulfilment "review"); the admin
 *              refunds it in Stripe. For a gift ALREADY shared or kept at season end (credited / retained) "keep" only
 *              marks it checked: that money was used, so nothing about it changes.
 */
export const REVIEW_CHOICES = ["pool", "general", "keep"] as const;
export type ReviewChoice = (typeof REVIEW_CHOICES)[number];

/** The stored facts the rules need (a Payment row, purpose "donation", status "succeeded", needsReview true). */
export type ReviewGift = {
  fulfilment: string;
  refundedCents?: number | null;
  dispute?: { stripeDisputeId?: string | null; status?: string | null } | null;
  zip?: string | null;
  storeGift: boolean;
  /** Absent on gifts made before 2026-12-12 (they keep the old "ZIP or all kids" promise). */
  designation?: DonationDesignation | null;
};

/** Fulfilments from which the money may still go somewhere (it was never shared or kept). */
const OPEN_FULFILMENTS = new Set(["review", "held", "general"]);
/** Fulfilments where the money was already used: only "mark checked". */
const USED_FULFILMENTS = new Set(["credited", "retained"]);

/**
 * Is the money no longer (surely) ours? Any refund, or a dispute that is not WON. A won dispute means the bank sided
 * with us and the money stays (M5): such a gift may be released. lost / needs_response / under_review /
 * warning_* / prevented... all count as gone or uncertain: only "keep".
 */
export function moneyGone(g: Pick<ReviewGift, "refundedCents" | "dispute">): boolean {
  if ((g.refundedCents ?? 0) > 0) return true;
  const disputed = !!(g.dispute?.stripeDisputeId || g.dispute?.status);
  return disputed && g.dispute?.status !== "won";
}

/**
 * Where "Release to pool" puts a gift: from the STORED ZIP / store link (both written by the webhook from our own
 * metadata), never from a designation label that may be the very thing that didn't match. ZIP → that ZIP's kids;
 * store link → all kids (store gifts go to kids); neither → a new-style gift (designation recorded) was "whole
 * program" (general), an older gift without one was "all kids" (its old promise).
 */
export function releaseDesignation(g: Pick<ReviewGift, "zip" | "storeGift" | "designation">): DonationDesignation {
  if (g.zip) return "zip";
  if (g.storeGift) return "allKids";
  return g.designation ? "general" : "allKids";
}

/** Which decisions this gift allows (the form shows exactly these; the server re-checks with the same function). */
export function reviewChoices(g: ReviewGift): ReviewChoice[] {
  if (USED_FULFILMENTS.has(g.fulfilment)) return ["keep"];
  if (!OPEN_FULFILMENTS.has(g.fulfilment)) return [];
  if (moneyGone(g)) return ["keep"]; // refunded / disputed money must never join a pool or the general fund
  // A gift whose own place is the general fund has no separate "pool" to go to: "general" IS its release.
  return releaseDesignation(g) === "general" ? ["general", "keep"] : ["pool", "general", "keep"];
}

/** The state a decision writes. `designation` only when the decision sets one. */
export function reviewTarget(g: ReviewGift, choice: ReviewChoice): { fulfilment: string; designation?: DonationDesignation } {
  if (choice === "pool") return { fulfilment: "held", designation: releaseDesignation(g) };
  if (choice === "general") return { fulfilment: "general", designation: "general" };
  // keep: money already used stays recorded as used; anything else stays out of every pool, total and receipt.
  return { fulfilment: USED_FULFILMENTS.has(g.fulfilment) ? g.fulfilment : "review" };
}

/**
 * Which Christmas a RELEASED gift joins. The pool year is recomputed from when the checkout was opened, with the same
 * rule as the webhook (donationPoolYear via donationPool): `openedPoolYear`. Then:
 *  - that pool is still collecting or still being shared (a later Christmas than the current season, or the current
 *    season before Dec 26: open, frozen, or the Jan 1 reset of the NEW season) → that pool. If its share-out already
 *    ran (Dec 1-25), the gift is a "late gift" and the next daily split run shares it (existing design: late gifts
 *    are never stranded).
 *  - that pool is OVER (an older season, or Dec 26-31 of this one: the split no longer runs and the Jan 1 season end
 *    would keep it as the platform's) → the pool being collected NOW (`currentPoolYear`, next Christmas), and the
 *    admin is told (`moved`). SAFE CHOICE (review 2026-12-12): a gift an admin chose to release for children still
 *    reaches children, with its ZIP, one Christmas later; it is never stranded in a finished pool and never quietly
 *    kept by the season end.
 */
export function releasePoolYear(i: { openedPoolYear: number; season: { year: number; phase: SeasonPhase }; currentPoolYear: number }): { year: number; moved: boolean } {
  const stillShares = i.openedPoolYear > i.season.year || (i.openedPoolYear === i.season.year && i.season.phase !== "closed");
  return stillShares ? { year: i.openedPoolYear, moved: false } : { year: i.currentPoolYear, moved: true };
}

/**
 * The compare-and-set filter for an admin decision: the row must STILL be exactly what the admin saw. Plain
 * equalities only (no operators, so sanitizeFilter has nothing to strip); `null` also matches a missing field.
 *  - flagged community gift, paid;
 *  - the row's last-change time the admin's page was drawn from (`updatedAt`, Mongoose timestamps): ANY write since
 *    (a refund or dispute webhook, another admin) changes it, so a decision is never made on facts nobody saw;
 *  - the fulfilment on screen, and refund amount, dispute status and reason (belt and braces: a refund/dispute webhook
 *    changes at least one of them too).
 */
export function reviewCasFilter<F extends string>(
  id: string,
  seen: { updatedAt: Date; fulfilment: F; refundedCents?: number | null; disputeStatus?: string | null; reviewReason?: string | null },
) {
  return {
    _id: id,
    updatedAt: seen.updatedAt,
    purpose: "donation" as const,
    status: "succeeded" as const,
    needsReview: true,
    fulfilment: seen.fulfilment,
    refundedCents: seen.refundedCents ?? 0,
    "dispute.status": seen.disputeStatus ?? null,
    reviewReason: seen.reviewReason ?? null,
  };
}
