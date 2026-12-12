/**
 * THE rule for a held community gift (/donate) that may be shared (split) or retained (season end): paid,
 * still held, never refunded, not disputed (or the dispute was WON), not flagged. Anything else stays held for an admin.
 *
 * Lives in @repo/db (not @repo/payments) so BOTH the split / season end (@repo/payments) AND the pay-up
 * window (@repo/wishlists, which @repo/payments imports) use the same filter without an import cycle.
 * Re-exported from @repo/payments/split for older callers.
 */
import { trusted } from "./connect.ts";

/**
 * Money that STAYED with us (review 2026-12-12, M3/M5): never refunded, and no dispute unless the bank sided with us
 * ("won"), and no open admin flag. ONE rule for the split/season end (below) and every public or admin TOTAL, so
 * "given so far" on /donate and the admin general-fund totals agree with what is really shared.
 * Raw operators: for aggregation $match stages ONLY (sanitizeFilter does not touch aggregation). Find/update filters
 * use keptMoneyFilter() (each operator wrapped in trusted()).
 * Why "dispute.status" in [null, "won"]: null also matches a missing field (no dispute ever); a won dispute keeps
 * its record (stripeDisputeId) but the money is ours again, so an admin may release that gift (M5).
 */
export const KEPT_MONEY_MATCH = {
  refundedCents: 0,
  "dispute.status": { $in: [null, "won"] },
  needsReview: { $ne: true },
} as const;

/** The same rule for Mongoose find/update filters (sanitizeFilter is on: wrap EACH operator in trusted()). */
export const keptMoneyFilter = () => ({
  refundedCents: 0,
  "dispute.status": trusted({ $in: [null, "won"] }),
  needsReview: trusted({ $ne: true }),
});

export const cleanHeldDonations = (seasonYear: number) => ({
  purpose: "donation" as const,
  status: "succeeded" as const,
  // "held" alone already leaves out general (unrestricted) gifts: they are recorded as fulfilment "general", never
  // held (owner 2026-12-12). The designation check below is a second lock so a general gift can never be split.
  fulfilment: "held" as const,
  designation: trusted({ $ne: "general" as const }), // missing (gifts before 2026-12-12) matches: they keep the old split

  seasonYear,
  ...keptMoneyFilter(),
});
