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
 * compare-and-set + ONE audit row in a transaction, then makes the receipt (where a Stripe key exists; otherwise the
 * family daily cron does, via the receiptWanted flag: backfillWantedReceipts at the end of this file).
 *
 * Teaching note, compare-and-set: the admin's form carries the state the admin SAW (`seenFulfilment`). The write only
 * happens if the row still has that state AND is still flagged AND nothing else changed meanwhile (refund amount,
 * dispute status, reason). If a refund webhook or another admin got there first, the write matches nothing and the
 * admin is told to reload: a decision is never made on facts the admin didn't see.
 */
import "server-only";
import { AuditLog, connectDb, Payment, trusted, withTransaction, type PAYMENT_FULFILMENTS } from "@repo/db";
import { giftMoment, type DonationDesignation } from "@repo/lib/donations";
import { ackAllowsReceipt } from "@repo/lib/donor-ack";
import { donationPool, getSeasonState } from "@repo/stores/season";
import { familyAppOrigin } from "@repo/stores/urls";
import { releaseDesignation, releasePoolYear, reviewCasFilter, reviewChoices, reviewTarget, type ReviewChoice, type ReviewGift } from "./donation-rules.ts";
import { ensureDonationReceipt, RECEIPT_FULFILMENTS, sendPendingReceipts, type ReceiptOutcome } from "./receipts.ts";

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
  // receipt "deferred" = released where no Stripe key exists (admin): the family daily cron makes the receipt.
  | { ok: true; choice: ReviewChoice; seasonYear: number; moved: boolean; fromYear: number; receipt: ReceiptOutcome | "none" | "deferred" }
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

  // pool / general = the gift is released (counted again, gets a tax receipt); keep = it stays out.
  const releases = d.choice !== "keep";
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
          // A released gift is owed a tax receipt: the family daily cron makes it (backfillWantedReceipts) even when
          // the try below can't run here (admin has no Stripe key) or fails. Written IN the decision, so it is never lost.
          ...(releases ? { receiptWanted: true } : {}),
        },
        // "Keep" = no receipt: drop a flag an earlier release may have left (the backfill filter would skip it anyway).
        ...(releases ? {} : { $unset: { receiptWanted: 1 } }),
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

  // A released gift (pool or general fund) gets its tax receipt, like any recorded gift. AFTER the transaction and
  // best-effort: an email problem never undoes the decision; the daily cron sends anything still pending.
  // ONLY where a Stripe key exists (owner 2026-12-15). The receipt needs the donor's email from Stripe; admin has no
  // STRIPE_SECRET_KEY on purpose (least privilege). Without the key, ensureDonationReceipt would still create the row,
  // but with no email and status "failed" (the daily donor lookup, refillDonorDetails, would repair it a day later,
  // but a receipt made right the first time is better). So admin skips it ("deferred") and the family cron, which
  // holds the key, makes it via the receiptWanted flag above.
  // The admin is still told at once when NO receipt can ever be made (no donor acknowledgment): that check needs no
  // Stripe, and it is the same pure rule ensureDonationReceipt applies (the cron then just clears the flag on "noAck").
  let receipt: ReceiptOutcome | "none" | "deferred" = "none";
  if (releases && !process.env.STRIPE_SECRET_KEY) {
    receipt = ackAllowsReceipt({ donorAck: pay.donorAck, donatedAt: giftMoment(pay, now) }) ? "deferred" : "noAck";
  } else if (releases) {
    try {
      receipt = await ensureDonationReceipt(pay.stripePaymentIntentId, new URL("/donate", familyAppOrigin()).toString());
      if (receipt === "created") await sendPendingReceipts({ onlyPiId: pay.stripePaymentIntentId });
    } catch (err) {
      console.error("[donation-review] receipt after release failed:", err instanceof Error ? err.name : "unknown");
    }
  }
  return { ok: true, choice: d.choice, seasonYear, moved, fromYear: pay.seasonYear, receipt };
}

// ── Receipts for released gifts, made by the FAMILY daily cron (owner 2026-12-15) ─────────────────────────────────

/** Rows per daily run. A handful of releases a day is normal; leftovers simply wait for tomorrow. */
export const RECEIPT_BACKFILL_PER_RUN = 20;
/** Wall-clock budget, like the other money-cron steps: each row is one Stripe read, so a slow Stripe can't starve the rest. */
const RECEIPT_BACKFILL_BUDGET_MS = 30_000;

/**
 * Released gifts still owed a tax receipt (pure, unit-tested). The same eligibility ensureDonationReceipt checks
 * (paid community gift in a pool or the general fund) PLUS "not held for a check again": a gift a later refund or
 * dispute flagged waits until an admin decides again. Every operator is wrapped in trusted() (sanitizeFilter).
 */
export function receiptBackfillFilter() {
  return {
    receiptWanted: true,
    purpose: "donation" as const,
    status: "succeeded" as const,
    needsReview: trusted({ $ne: true }),
    fulfilment: trusted({ $in: [...RECEIPT_FULFILMENTS] }),
  };
}

/**
 * When the flag is done (pure): a receipt row exists (created now or before), or "noAck" (an admin released a gift
 * without the donor's acknowledgment: no receipt may ever be made for it, so trying again daily would be pointless).
 * "notEligible" keeps it: the gift changed under us (e.g. flagged again), and a later release decides.
 */
export const clearsReceiptWanted = (o: ReceiptOutcome): boolean => o === "created" || o === "exists" || o === "noAck";

export type ReceiptBackfillResult = { created: number; existed: number; noAck: number; waiting: number; failed: number; incomplete: boolean };

/** Injected in unit tests (no database, no Stripe); the defaults are the real ones. */
export type ReceiptBackfillDeps = {
  /** PaymentIntent ids of flagged gifts, oldest change first, at most `limit`. */
  candidates?: (limit: number) => Promise<string[]>;
  ensure?: (piId: string, link: string) => Promise<ReceiptOutcome>;
  /** Unset the flag (only on that payment). */
  clear?: (piId: string) => Promise<void>;
  /** The /donate link put in the receipt email. */
  link?: () => string;
  /** Milliseconds clock for the time budget. */
  clock?: () => number;
};

async function wantedReceiptIds(limit: number): Promise<string[]> {
  await connectDb();
  const rows = await Payment.find(receiptBackfillFilter())
    .select("stripePaymentIntentId")
    // Oldest first, _id as the tie-breaker: a stable order, so every flagged gift gets its turn.
    .sort({ updatedAt: 1, _id: 1 })
    .limit(limit)
    .lean<{ stripePaymentIntentId: string }[]>();
  return rows.map((r) => r.stripePaymentIntentId);
}

async function clearReceiptWanted(piId: string): Promise<void> {
  // receiptWanted: true in the filter = idempotent (a second clear matches nothing).
  await Payment.updateOne({ stripePaymentIntentId: piId, receiptWanted: true }, { $unset: { receiptWanted: 1 } });
}

/**
 * FAMILY money cron step (runs where STRIPE_SECRET_KEY lives): make the missing receipt rows for gifts an admin
 * released (receiptWanted), then unset the flag. The cron's receipts step right after it emails them
 * (sendPendingReceipts), so nothing is sent from here. Bounded (RECEIPT_BACKFILL_PER_RUN, 30 s budget), idempotent
 * (ensureDonationReceipt makes at most ONE row per payment; the clear is a no-op the second time), and one failing row
 * never stops the others: it keeps its flag and is tried again tomorrow.
 */
export async function backfillWantedReceipts(
  opts: { limit?: number; budgetMs?: number } = {},
  deps: ReceiptBackfillDeps = {},
): Promise<ReceiptBackfillResult> {
  const clock = deps.clock ?? Date.now;
  const started = clock();
  const budgetMs = opts.budgetMs ?? RECEIPT_BACKFILL_BUDGET_MS;
  const result: ReceiptBackfillResult = { created: 0, existed: 0, noAck: 0, waiting: 0, failed: 0, incomplete: false };
  const ids = await (deps.candidates ?? wantedReceiptIds)(opts.limit ?? RECEIPT_BACKFILL_PER_RUN);
  if (ids.length === 0) return result;
  const link = (deps.link ?? (() => new URL("/donate", familyAppOrigin()).toString()))();
  const ensure = deps.ensure ?? ensureDonationReceipt;
  const clear = deps.clear ?? clearReceiptWanted;
  for (const piId of ids) {
    if (clock() - started >= budgetMs) {
      result.incomplete = true; // not a failure: tomorrow continues
      break;
    }
    try {
      const outcome = await ensure(piId, link);
      if (outcome === "created") result.created++;
      else if (outcome === "exists") result.existed++;
      else if (outcome === "noAck") result.noAck++;
      else result.waiting++;
      if (clearsReceiptWanted(outcome)) await clear(piId);
    } catch (err) {
      result.failed++;
      // Error TYPE only: messages can hold connection details; no donor data is ever logged.
      console.error("[receipts] backfill for a released gift failed:", err instanceof Error ? err.name : "unknown");
    }
  }
  return result;
}
