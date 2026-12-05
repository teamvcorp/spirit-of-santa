/**
 * "Backed" Christmas Magic (Snap a Gift S2, owner rule 2026-12-05). SERVER-ONLY.
 *
 * Photo gifts are BOUGHT by Spirit of Santa itself, at a retailer, with real money. So a child may add one only
 * when Christmas Magic they hold RIGHT NOW is backed by money that has really stayed with us:
 *
 *   backed = max(0, min(kid.availableCentipoints, cleared − outflows))
 *
 *  - cleared  = this season's earn rows whose money is CLEAN (see paymentCleared): the payment succeeded, nothing
 *               was refunded, there is no open/lost dispute, and it is at least PHOTO_GIFT_CREDIT_HOLD_DAYS old.
 *               adjustment_credit (an admin correction) NEVER counts: no money stands behind it.
 *  - outflows = everything that has left AVAILABLE this season: escrow − release + forfeit-from-available (account
 *               deletion) + season_reset + adjustment_debit. NOT spend, NOT a gift's forfeit: those leave ESCROW,
 *               and their Magic was already counted as an outflow when it was escrowed (the same rule as
 *               expectedBalances in ledger-check.ts; counting spend again would double-count every locked gift).
 *
 * Subtracting ALL outflows from the CLEAN inflows assumes every gift so far was paid with clean money first: the
 * most cautious reading (a child never gets more backed Magic than they could possibly have).
 * Why it matters: refunds/chargebacks are recorded but never taken back from a child's balance (no-refunds policy,
 * payment.ts), so the plain available balance can contain money we no longer have.
 *
 * Pooled /donate shares (payments/split.ts) have NO single PaymentIntent: the ledger row carries only the key
 * `donation-split:<splitId>:<pool>:<kidId>`, and each source Payment carries `splitId`. Rule (kept simple, cautious):
 * a share counts only when EVERY payment of that split run is clean and the NEWEST of them is past the hold. One
 * refunded or disputed donation anywhere in the run blocks that run's shares for everyone until it is resolved.
 * (In practice a split runs only after the Dec 1 freeze, when no gift can be added, so this is defence in depth.)
 */
import "server-only";
import { Kid, Payment, Transaction, trusted, type DbSession } from "@repo/db";
import { PHOTO_GIFT_CREDIT_HOLD_DAYS } from "@repo/lib/limits";
import { getSeasonYear } from "@repo/lib/season";
import { DAY_MS } from "@repo/lib/time";

/** A ledger row, as the backing rule needs it. */
export type BackingRow = {
  type: string;
  amountCentipoints: number;
  cents?: number | null;
  stripePaymentIntentId?: string | null;
  idempotencyKey?: string | null;
  wishListItemId?: unknown;
};

/** A Payment, as the backing rule needs it. */
export type BackingPayment = {
  stripePaymentIntentId?: string | null;
  splitId?: unknown;
  status: string;
  refundedCents?: number | null;
  dispute?: { stripeDisputeId?: string | null; status?: string | null } | null;
  succeededAt?: Date | null;
  createdAt?: Date | null;
};

/** Split share ledger key (split.ts creditSplit): donation-split:<splitId>:<zip|all>:<kidId>. */
const SPLIT_KEY = /^donation-split:([a-f0-9]{24}):/;

/** The split run a pooled-donation share came from, or null. */
export function splitIdOf(row: Pick<BackingRow, "type" | "idempotencyKey">): string | null {
  if (row.type !== "earn_donation" || !row.idempotencyKey) return null;
  return SPLIT_KEY.exec(row.idempotencyKey)?.[1] ?? null;
}

/** No dispute at all, or one we WON. Any other state (open, lost, warning...) = not clean. */
function disputeClear(p: BackingPayment): boolean {
  const d = p.dispute;
  if (!d || (!d.stripeDisputeId && !d.status)) return true;
  return d.status === "won";
}

/** When the money arrived (receipt date), or null if unknown (unknown = not cleared). */
const arrivedAt = (p: BackingPayment): Date | null => p.succeededAt ?? p.createdAt ?? null;

/** Is this payment's money clean AND old enough to back a photo gift? */
export function paymentCleared(p: BackingPayment, now: Date, holdDays = PHOTO_GIFT_CREDIT_HOLD_DAYS): boolean {
  const at = arrivedAt(p);
  return (
    p.status === "succeeded" &&
    (p.refundedCents ?? 0) === 0 &&
    disputeClear(p) &&
    at !== null &&
    now.getTime() - at.getTime() >= holdDays * DAY_MS
  );
}

/** Centipoints that left AVAILABLE (see the header for why spend / a gift's forfeit are not here). */
function outflow(r: BackingRow): number {
  const n = r.amountCentipoints;
  if (r.type.startsWith("earn_") || r.type === "adjustment_credit") return 0;
  if (r.type === "escrow") return n;
  if (r.type === "release") return -n;
  if (r.type === "spend") return 0;
  if (r.type === "forfeit") return r.wishListItemId ? 0 : n;
  if (r.type === "season_reset" || r.type === "adjustment_debit") return n;
  // Fail closed on a ledger type this rule doesn't know (same as expectedBalances): never guess about money.
  throw new Error(`unknown ledger type: ${r.type}`);
}

/**
 * The backing rule itself. PURE (unit-tested): rows = the kid's ledger rows of THIS season; payments = the Payments
 * behind those rows (by PaymentIntent and by splitId).
 */
export function backedFromLedger(input: {
  availableCentipoints: number;
  rows: BackingRow[];
  payments: BackingPayment[];
  now: Date;
  holdDays?: number;
}): number {
  const { availableCentipoints, rows, payments, now } = input;
  const holdDays = input.holdDays ?? PHOTO_GIFT_CREDIT_HOLD_DAYS;
  const byPi = new Map<string, BackingPayment>();
  const bySplit = new Map<string, BackingPayment[]>();
  for (const p of payments) {
    if (p.stripePaymentIntentId) byPi.set(p.stripePaymentIntentId, p);
    if (p.splitId) {
      const k = String(p.splitId);
      bySplit.set(k, [...(bySplit.get(k) ?? []), p]);
    }
  }
  const splitClean = (id: string): boolean => {
    const ps = bySplit.get(id) ?? [];
    // No source payment found = we can't prove the money: not cleared.
    return ps.length > 0 && ps.every((p) => paymentCleared(p, now, holdDays));
  };

  let cleared = 0;
  let out = 0;
  for (const r of rows) {
    out += outflow(r);
    if (!r.type.startsWith("earn_")) continue; // adjustment_credit never counts
    if (r.stripePaymentIntentId) {
      const p = byPi.get(r.stripePaymentIntentId);
      if ((r.cents ?? 0) > 0 && p && paymentCleared(p, now, holdDays)) cleared += r.amountCentipoints;
      continue;
    }
    const split = splitIdOf(r);
    if (split && splitClean(split)) cleared += r.amountCentipoints;
    // Any other earn row (no PaymentIntent, no split key) has no money we can check: not cleared.
  }
  return Math.max(0, Math.min(availableCentipoints, cleared - out));
}

/**
 * Backed Christmas Magic of one kid right now, read inside the caller's transaction (photo-mode add). Sequential
 * reads: a transaction session must not run operations in parallel. Missing kid → 0.
 */
export async function backedAvailableCentipoints(kidId: string, session: DbSession, now = new Date()): Promise<number> {
  const kid = await Kid.findById(kidId).select("availableCentipoints").session(session).lean<{ availableCentipoints: number }>();
  if (!kid || kid.availableCentipoints <= 0) return 0;
  const seasonYear = getSeasonYear(now);
  // Indexed by { kidId, seasonYear, createdAt }. Balances are per season (Jan 1 reset), so this season's rows explain them.
  const rows = await Transaction.find({ kidId, seasonYear })
    .select("type amountCentipoints cents stripePaymentIntentId idempotencyKey wishListItemId")
    .session(session)
    .lean<BackingRow[]>();
  const pis = [...new Set(rows.filter((r) => r.type.startsWith("earn_") && r.stripePaymentIntentId).map((r) => r.stripePaymentIntentId!))];
  const splits = [...new Set(rows.map(splitIdOf).filter((s): s is string => s !== null))];
  const fields = "stripePaymentIntentId splitId status refundedCents dispute succeededAt createdAt";
  const payments: BackingPayment[] = [];
  // stripePaymentIntentId is unique-indexed.
  if (pis.length) payments.push(...(await Payment.find({ stripePaymentIntentId: trusted({ $in: pis }) }).select(fields).session(session).lean<BackingPayment[]>()));
  // splitId has no index of its own: { seasonYear, purpose } narrows it to this season's donations.
  if (splits.length)
    payments.push(
      ...(await Payment.find({ seasonYear, purpose: "donation", splitId: trusted({ $in: splits }) })
        .select(fields)
        .session(session)
        .lean<BackingPayment[]>()),
    );
  return backedFromLedger({ availableCentipoints: kid.availableCentipoints, rows, payments, now });
}
