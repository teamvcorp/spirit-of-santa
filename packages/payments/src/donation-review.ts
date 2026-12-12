/**
 * Community gifts HELD FOR A CHECK (review 2026-12-12, M1). SERVER-ONLY.
 *
 * A paid community gift lands here (Payment needsReview: true) when the webhook could not confirm it (pool label,
 * designation or acknowledgment wording didn't match, amount over the limit...), when Stripe reports a refund or a
 * dispute, or when the receipt code found no donor acknowledgment. Such money is never shared, kept or receipted by
 * itself: before this file existed nothing could ever clear the flag, so the gift was stuck for good.
 *
 * An admin now decides (admin /donations): release to its pool, count it as general fund, or keep it out (and refund
 * it in Stripe). The rules are pure and unit-tested (donation-rules.ts); this file only reads, writes ONE
 * compare-and-set + ONE audit row in a transaction, then makes the receipt.
 *
 * Teaching note, compare-and-set: the admin's form carries the state the admin SAW (`seenFulfilment`). The write only
 * happens if the row still has that state AND is still flagged AND nothing else changed meanwhile (refund amount,
 * dispute status, reason). If a refund webhook or another admin got there first, the write matches nothing and the
 * admin is told to reload: a decision is never made on facts the admin didn't see.
 */
import "server-only";
import { AuditLog, connectDb, Payment, withTransaction, type PAYMENT_FULFILMENTS } from "@repo/db";
import { giftMoment, type DonationDesignation } from "@repo/lib/donations";
import { donationPool, getSeasonState } from "@repo/stores/season";
import { familyAppOrigin } from "@repo/stores/urls";
import { releaseDesignation, releasePoolYear, reviewCasFilter, reviewChoices, reviewTarget, type ReviewChoice, type ReviewGift } from "./donation-rules.ts";
import { ensureDonationReceipt, sendPendingReceipts, type ReceiptOutcome } from "./receipts.ts";

/** Page size of the admin list (no hard cap on how many there can be: every page is reachable). */
export const REVIEW_PAGE_SIZE = 25;

/** One row on the admin list. `choices` = exactly what the admin may do (same rule the server re-checks). */
export type HeldForReview = {
  id: string;
  /** For the admin to find it in the Stripe dashboard (an id, not a secret). */
  stripePaymentIntentId: string;
  /** When the donor paid (giftMoment). */
  at: Date;
  amountCents: number;
  seasonYear: number;
  reason: string;
  fulfilment: string;
  choices: ReviewChoice[];
  /** Where "Release to pool" would put it (from the stored ZIP / store link). */
  releaseTo: DonationDesignation;
  zip: string | null;
  refundedCents: number;
  disputeStatus: string | null;
  /** The row's last change (ms) when the page was drawn: sent back with the decision (compare-and-set). */
  updatedAtMs: number;
};

type PaymentRow = {
  _id: unknown;
  stripePaymentIntentId: string;
  fulfilment: string;
  amountCents: number;
  seasonYear: number;
  reviewReason?: string;
  refundedCents?: number;
  dispute?: { stripeDisputeId?: string; status?: string };
  zip?: string;
  storeId?: unknown;
  designation?: DonationDesignation;
  donorAck?: { version?: string; acceptedAt?: Date };
  paidAt?: Date;
  succeededAt?: Date;
  createdAt?: Date;
  updatedAt?: Date;
};

const FIELDS = "stripePaymentIntentId fulfilment amountCents seasonYear reviewReason refundedCents dispute zip storeId designation donorAck paidAt succeededAt createdAt updatedAt";
/** Only community gifts that are paid and flagged. */
const FLAGGED = { purpose: "donation" as const, status: "succeeded" as const, needsReview: true };

const toGift = (r: PaymentRow): ReviewGift => ({
  fulfilment: r.fulfilment,
  refundedCents: r.refundedCents ?? 0,
  dispute: r.dispute ?? null,
  zip: r.zip ?? null,
  storeGift: !!r.storeId,
  designation: r.designation ?? null,
});

/** Admin /donations: the flagged gifts, newest first, one page at a time (page 1-based; out-of-range = last page). */
export async function listDonationsForReview(page = 1): Promise<{ rows: HeldForReview[]; total: number; page: number; pages: number }> {
  await connectDb();
  const total = await Payment.countDocuments(FLAGGED);
  const pages = Math.max(1, Math.ceil(total / REVIEW_PAGE_SIZE));
  const p = Math.min(Math.max(1, Math.floor(page) || 1), pages);
  const rows = await Payment.find(FLAGGED)
    .select(FIELDS)
    // _id as the tie-breaker: a stable order, so no gift is skipped or shown twice between pages.
    .sort({ createdAt: -1, _id: -1 })
    .skip((p - 1) * REVIEW_PAGE_SIZE)
    .limit(REVIEW_PAGE_SIZE)
    .lean<PaymentRow[]>();
  return {
    total,
    page: p,
    pages,
    rows: rows.map((r) => {
      const g = toGift(r);
      return {
        id: String(r._id),
        stripePaymentIntentId: r.stripePaymentIntentId,
        at: giftMoment(r),
        amountCents: r.amountCents,
        seasonYear: r.seasonYear,
        reason: r.reviewReason ?? "",
        fulfilment: r.fulfilment,
        choices: reviewChoices(g),
        releaseTo: releaseDesignation(g),
        zip: r.zip ?? null,
        refundedCents: r.refundedCents ?? 0,
        disputeStatus: r.dispute?.status ?? null,
        updatedAtMs: r.updatedAt?.getTime() ?? 0,
      };
    }),
  };
}

/** seenUpdatedAt = the row's updatedAt the admin's page showed (HeldForReview.updatedAtMs). */
export type ReviewDecision = { paymentId: string; seenFulfilment: (typeof PAYMENT_FULFILMENTS)[number]; seenUpdatedAt: Date; choice: ReviewChoice };
export type ReviewDecisionResult =
  | { ok: true; choice: ReviewChoice; seasonYear: number; moved: boolean; fromYear: number; receipt: ReceiptOutcome | "none" }
  | { ok: false; error: "changed" | "notAllowed" };

/**
 * Apply an admin's decision on ONE flagged gift. `adminId` comes from requireRole("admin") in the Server Action
 * (never from the form). Input already Zod-checked there; every rule is re-checked here.
 */
export async function decideDonationReview(adminId: string, d: ReviewDecision, now = new Date()): Promise<ReviewDecisionResult> {
  await connectDb();
  const pay = await Payment.findOne({ _id: d.paymentId, ...FLAGGED }).select(FIELDS).lean<PaymentRow>();
  // Gone, already decided by someone else, or changed since the page was drawn.
  if (!pay || pay.fulfilment !== d.seenFulfilment || pay.updatedAt?.getTime() !== d.seenUpdatedAt.getTime()) return { ok: false, error: "changed" };
  const gift = toGift(pay);
  if (!reviewChoices(gift).includes(d.choice)) return { ok: false, error: "notAllowed" };
  const target = reviewTarget(gift, d.choice);

  // Which Christmas: only "pool" moves the gift between pools. The pool year is RECOMPUTED from when the checkout was
  // opened (donorAck.acceptedAt = sos_ack_at, the same moment as sos_pool_at) with the webhook's rule. If that open
  // time is after the payment (impossible for a real checkout: one of the reasons a gift is held), the payment moment
  // is used instead. general/keep leave seasonYear as recorded (general gifts are filed under the pool year anyway).
  let seasonYear = pay.seasonYear;
  let moved = false;
  if (d.choice === "pool") {
    const paidAt = giftMoment(pay, now);
    const ackAt = pay.donorAck?.acceptedAt;
    const openedAt = ackAt && ackAt.getTime() <= paidAt.getTime() ? ackAt : paidAt;
    const [opened, season, current] = await Promise.all([donationPool(openedAt), getSeasonState(now), donationPool(now)]);
    const r = releasePoolYear({ openedPoolYear: opened.poolYear, season: { year: season.year, phase: season.phase }, currentPoolYear: current.poolYear });
    seasonYear = r.year;
    moved = r.moved;
  }

  const written = await withTransaction(async (session) => {
    const res = await Payment.updateOne(
      // Compare-and-set on everything the decision was based on (pure, tested: reviewCasFilter).
      reviewCasFilter(String(pay._id), { updatedAt: d.seenUpdatedAt, fulfilment: d.seenFulfilment, refundedCents: pay.refundedCents, disputeStatus: pay.dispute?.status, reviewReason: pay.reviewReason }),
      {
        $set: {
          fulfilment: target.fulfilment,
          needsReview: false, // reviewReason stays as history; a LATER refund/dispute flags it again (handlers.ts)
          seasonYear,
          ...(target.designation ? { designation: target.designation } : {}),
          adminReview: { choice: d.choice, decidedAt: now, byUserId: adminId, fromFulfilment: d.seenFulfilment },
        },
      },
      { session, runValidators: true },
    );
    if (res.modifiedCount !== 1) return false;
    await AuditLog.create(
      [
        {
          actorUserId: adminId,
          action: "donation.review",
          targetType: "payment",
          targetId: String(pay._id),
          details: {
            choice: d.choice,
            from: { fulfilment: pay.fulfilment, seasonYear: pay.seasonYear, designation: pay.designation ?? null },
            to: { fulfilment: target.fulfilment, seasonYear, designation: target.designation ?? pay.designation ?? null },
            moved,
          },
        },
      ],
      { session },
    );
    return true;
  });
  if (!written) return { ok: false, error: "changed" };

  // A released gift (pool or general fund) gets its tax receipt now, like any recorded gift. AFTER the transaction and
  // best-effort: an email problem never undoes the decision; the daily cron sends anything still pending.
  let receipt: ReceiptOutcome | "none" = "none";
  if (d.choice !== "keep") {
    try {
      receipt = await ensureDonationReceipt(pay.stripePaymentIntentId, new URL("/donate", familyAppOrigin()).toString());
      if (receipt === "created") await sendPendingReceipts({ onlyPiId: pay.stripePaymentIntentId });
    } catch (err) {
      console.error("[donation-review] receipt after release failed:", err instanceof Error ? err.name : "unknown");
    }
  }
  return { ok: true, choice: d.choice, seasonYear, moved, fromYear: pay.seasonYear, receipt };
}
