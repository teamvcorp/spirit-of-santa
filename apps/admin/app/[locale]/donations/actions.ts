"use server";
/**
 * Admin donation actions (Phase 5 slice 2b). requireRole admin (a Server Action is a public POST
 * endpoint) → service (all rules re-checked there: season frozen/closed, fee set, one run at a
 * time, audited) → refresh().
 */
import { randomUUID } from "node:crypto";
import { refresh } from "next/cache";
import { z } from "zod";
import { requireRole } from "@repo/auth";
import { retryFailedReceipts, sendPendingReceipts } from "@repo/payments/receipts";
import { runDonationSplit } from "@repo/payments/split";
import { clearSeasonResetAttention } from "@repo/payments/season-end";
import { decideDonationReview } from "@repo/payments/donation-review";
import { REVIEW_CHOICES } from "@repo/payments/donation-rules";
import { PAYMENT_FULFILMENTS } from "@repo/db";
import { normalizeObjectId } from "@repo/lib/ids";
import { authOptions } from "@/auth";

export type DonationsFormState = {
  status: "idle" | "done" | "error";
  error?: string;
  /** Split summary or receipt counts for the message. */
  info?: Record<string, number>;
  /** Gift-review result for the message (choice, receipt outcome). */
  review?: { choice: string; receipt: string; moved: boolean };
  nonce?: string;
};

const splitForm = z.object({ confirm: z.literal("yes") });

export async function runSplitAction(_prev: DonationsFormState, fd: FormData): Promise<DonationsFormState> {
  const admin = await requireRole(authOptions, "admin");
  // Sharing money is irreversible: the form requires an explicit tick.
  if (!splitForm.safeParse({ confirm: fd.get("confirm") }).success) return { status: "error", error: "confirmRequired", nonce: randomUUID() };
  const r = await runDonationSplit({ trigger: "admin", adminUserId: admin.id });
  if (!r.ok) return { status: "error", error: r.error, nonce: randomUUID() };
  refresh();
  return { status: "done", info: { kids: r.kidsCredited, cents: r.totalCents, fee: r.feeCents }, nonce: randomUUID() };
}

/**
 * "Retry failed receipts". No form fields (nothing to validate): the admin id comes from the session. Rows with an
 * email are queued and up to 10 sent now; rows still missing the donor's email only get a fresh set of Stripe tries,
 * done by the family daily job (admin has no Stripe key, on purpose). Audited inside retryFailedReceipts.
 */
export async function retryReceiptsAction(): Promise<DonationsFormState> {
  const admin = await requireRole(authOptions, "admin");
  const { requeued, lookups } = await retryFailedReceipts(admin.id);
  const { sent } = await sendPendingReceipts({ limit: 10 }); // the rest go out on the daily cron
  refresh();
  return { status: "done", info: { requeued, sent, lookups }, nonce: randomUUID() };
}

const clearForm = z.object({ confirm: z.literal("yes"), seasonYear: z.coerce.number().int().min(2026).max(2100) });

/**
 * Admin decision on a community gift held for a check (review 2026-12-12, M1): release to its pool, count as general
 * fund, or keep it out (refund in Stripe). Zod here (shape), every money rule + compare-and-set + audit in
 * decideDonationReview. requireRole("admin") = signed in, admin, MFA done (restricted sessions are refused), and
 * the admin id comes from the session, never from the form. Explicit tick: moving money is a deliberate act.
 */
const reviewForm = z.object({
  confirm: z.literal("yes"),
  paymentId: z.string().transform((v, ctx) => normalizeObjectId(v) ?? (ctx.addIssue({ code: "custom", message: "changed" }), z.NEVER)),
  seenFulfilment: z.enum(PAYMENT_FULFILMENTS),
  // The row's last-change time the page showed (ms since 1970): the compare-and-set refuses if anything changed since.
  seenAt: z.coerce.number().int().positive().max(8.64e15).transform((ms) => new Date(ms)),
  choice: z.enum(REVIEW_CHOICES),
});

export async function decideReviewAction(_prev: DonationsFormState, fd: FormData): Promise<DonationsFormState> {
  const admin = await requireRole(authOptions, "admin");
  const parsed = reviewForm.safeParse({ confirm: fd.get("confirm"), paymentId: fd.get("paymentId"), seenFulfilment: fd.get("seenFulfilment"), seenAt: fd.get("seenAt"), choice: fd.get("choice") });
  if (!parsed.success) {
    const missingTick = parsed.error.issues.some((i) => i.path[0] === "confirm" || i.path[0] === "choice");
    return { status: "error", error: missingTick ? "reviewConfirm" : "changed", nonce: randomUUID() };
  }
  const { paymentId, seenFulfilment, seenAt, choice } = parsed.data;
  const r = await decideDonationReview(admin.id, { paymentId, seenFulfilment, seenUpdatedAt: seenAt, choice });
  if (!r.ok) return { status: "error", error: r.error === "notAllowed" ? "reviewNotAllowed" : "changed", nonce: randomUUID() };
  // No refresh() here on purpose: a refresh would drop this gift's row from the list (it is no longer flagged) and
  // the admin would never see the result message (which pool, moved or not, receipt or not). The row keeps the
  // message; the totals update on the next page load.
  return { status: "done", info: { year: r.seasonYear, fromYear: r.fromYear }, review: { choice: r.choice, receipt: r.receipt, moved: r.moved }, nonce: randomUUID() };
}

/** The kids flagged by a season reset have been handled: stop the daily alarm. Audited. */
export async function clearResetAttentionAction(_prev: DonationsFormState, fd: FormData): Promise<DonationsFormState> {
  const admin = await requireRole(authOptions, "admin");
  const parsed = clearForm.safeParse({ confirm: fd.get("confirm"), seasonYear: fd.get("seasonYear") });
  if (!parsed.success) return { status: "error", error: "confirmRequired", nonce: randomUUID() };
  if (!(await clearSeasonResetAttention(admin.id, parsed.data.seasonYear))) return { status: "error", error: "changed", nonce: randomUUID() };
  refresh();
  return { status: "done", nonce: randomUUID() };
}
