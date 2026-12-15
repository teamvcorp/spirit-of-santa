/**
 * Tax receipts for community donations (/donate), Phase 5 slice 2. SERVER-ONLY.
 *
 * Flow: the donation payment is recorded (webhook or return page) → ensureDonationReceipt creates
 * ONE receipt row (unique per PaymentIntent) → sendPendingReceipts emails it, but only once an
 * admin has switched receipts on AND filled in the charity's legal name + EIN (a receipt is only
 * valid if the 501(c)(3) really receives the gift; see settings.ts). Until then rows stay
 * "pending" and go out when receipts are switched on (admin save) or on the daily cron.
 *
 * Only gifts ON/AFTER the admin's "receipts cover gifts from" day are ever sent a receipt (that
 * is when the charity arrangement took effect); earlier ones stay "pending" and are counted apart.
 * Only POOLED gifts (fulfilment held/credited/retained) and GENERAL (unrestricted, owner 2026-12-12) gifts get a
 * receipt: one held for review does not. The email says what the gift is for (designation).
 * The charity's details are stored on the receipt when sent (`issuer`), never rewritten later.
 *
 * No double emails: each send first CLAIMS the row (compare-and-set on `attempts`), and Resend's
 * idempotency key (`receipt/<receiptNo>`, 24 h) stops a duplicate request.
 *
 * Donor email lookups (owner 2026-12-15): the donor's email comes from Stripe. When that read fails (Stripe briefly
 * down, network error) or Stripe has no email yet, the row is made anyway, "failed" + `lookupNeeded`, and the FAMILY
 * daily job (refillDonorDetails, below) asks Stripe again, at most MAX_LOOKUP_ATTEMPTS times. Before this, such a row
 * was stuck for good and the donor never got their tax receipt. Admin "Retry failed receipts" never calls Stripe
 * (admin has no Stripe key, on purpose): it only gives those rows a fresh set of tries for the next daily job.
 */
import "server-only";
import { z } from "zod";
import { AuditLog, connectDb, DonationReceipt, Payment, trusted, withTransaction } from "@repo/db";
import { sendEmail, type SendEmailInput } from "@repo/email";
import { formatCents } from "@repo/lib/format";
import { ackAllowsReceipt } from "@repo/lib/donor-ack";
import { getStripe } from "./client.ts";
import { formatLongDate } from "@repo/lib/format";
import { getSeasonYear } from "@repo/lib/season";
import { giftMoment } from "@repo/lib/donations";
import { MAX_LOOKUP_ATTEMPTS } from "@repo/lib/limits";
import { receiptNumber } from "./donation-rules.ts";
import { getPlatformSettings } from "./settings.ts";

const MAX_ATTEMPTS = 5;

/**
 * Fulfilments that get a tax receipt: money that went into a pool (held, then credited or retained) or the general fund.
 * One list for ensureDonationReceipt and the release backfill (donation-review.ts), so the two can never disagree.
 */
export const RECEIPT_FULFILMENTS = ["held", "credited", "retained", "general"] as const;

const isDuplicateKey = (err: unknown) => (err as { code?: number }).code === 11000;

// ── The donor's details, from Stripe Checkout ─────────────────────────────────────────────────────────────────────

/** What Stripe Checkout knows about the donor: what they typed there (we never ask for it ourselves). */
export type DonorDetails = { email?: string; donorName?: string; locale: "en" | "es" };

/**
 * Ask Stripe for a donation's donor. Contract (the whole fix rests on it): THROWS when Stripe could not be asked
 * (outage, network, timeout), RETURNS details without `email` when Stripe answered but has none. Injected in tests.
 */
export type DonorLookup = (piId: string) => Promise<DonorDetails>;

/**
 * Stripe's answer is still data from outside: keep only a plausible address (the schema then trims, lowercases and
 * caps it at 254). Deliberately loose (no strict RFC check): refusing a real address would cost the donor a receipt.
 */
const donorEmailSchema = z.string().trim().min(3).max(254).regex(/^[^\s@]+@[^\s@]+$/);

/** The real lookup: the Checkout Session that paid this PaymentIntent (one Stripe read). */
export const stripeDonorLookup: DonorLookup = async (piId) => {
  const cs = (await getStripe().checkout.sessions.list({ payment_intent: piId, limit: 1 })).data[0];
  const email = donorEmailSchema.safeParse(cs?.customer_details?.email);
  const name = cs?.customer_details?.name?.trim().slice(0, 120);
  return {
    ...(email.success ? { email: email.data } : {}),
    ...(name ? { donorName: name } : {}),
    locale: cs?.metadata?.sos_locale === "es" ? "es" : "en",
  };
};

/** lastError texts of a row waiting for its donor's email. Two on purpose: an admin can tell an outage from a gap. */
export const LOOKUP_FAILED = "donor email lookup failed";
export const NO_EMAIL_FROM_STRIPE = "no donor email from Stripe";

/** Marks a row "waiting for the donor's email": status failed (so nothing tries to SEND it) + a fresh set of tries. */
const WAITING_FOR_EMAIL = { status: "failed" as const, lookupNeeded: true as const, lookupAttempts: 0 };

export type NewReceiptDonorFields = DonorDetails & Partial<{ status: "failed"; lastError: string; lookupNeeded: true; lookupAttempts: number }>;

/**
 * The donor part of a NEW receipt row. Tells apart "the lookup failed" (it threw) from "Stripe has no email": both
 * are marked for the daily lookup, with a different lastError. Unit-tested with a fake lookup.
 * Logs the error TYPE only, never the email or any donor data.
 */
export async function donorFieldsForNewReceipt(piId: string, lookup: DonorLookup = stripeDonorLookup): Promise<NewReceiptDonorFields> {
  let details: DonorDetails;
  try {
    details = await lookup(piId);
  } catch (err) {
    // e.g. Stripe down for a minute, or a test event with a made-up id. The row is still made (an admin sees it) and
    // the family daily job asks again.
    console.warn("[receipts] donor email lookup failed; the daily job asks Stripe again:", err instanceof Error ? err.name : "unknown");
    return { locale: "en", ...WAITING_FOR_EMAIL, lastError: LOOKUP_FAILED };
  }
  if (details.email) return details;
  return { ...details, ...WAITING_FOR_EMAIL, lastError: NO_EMAIL_FROM_STRIPE };
}

/**
 * Create (once) the receipt for a RECORDED community donation. Safe to call repeatedly.
 * `link` = the family app's /donate page (put in the email).
 */
export type ReceiptOutcome = "exists" | "created" | "notEligible" | "noAck";

export async function ensureDonationReceipt(piId: string, link: string): Promise<ReceiptOutcome> {
  await connectDb();
  if (await DonationReceipt.exists({ stripePaymentIntentId: piId })) return "exists";
  // Only a gift that really went into a pool (not one held for review).
  const pay = await Payment.findOne({ stripePaymentIntentId: piId, purpose: "donation", status: "succeeded", fulfilment: trusted({ $in: [...RECEIPT_FULFILMENTS] }) })
    .select("amountCents seasonYear createdAt succeededAt paidAt donorAck designation zip adminReview")
    .lean();
  if (!pay) return "notEligible";
  // The gift's date = when the donor PAID (Payment.paidAt), not when our webhook processed it (review 2026-12-12, M2).
  const donatedAt = giftMoment(pay);
  // No receipt without the donor's acknowledgment (owner 2026-11-18), except gifts made before that rule.
  // The donate form and its server action both require the box, so this only skips a gift that somehow lacks it.
  if (!ackAllowsReceipt({ donorAck: pay.donorAck, donatedAt })) {
    // Visible to an admin (admin /donations, "held for a check"), never silently dropped (review 2026-11-18). No donor
    // data logged. NOT re-flagged once an admin has decided on this gift (adminReview set): they released it knowing
    // it has no acknowledgment, so it stays without a receipt instead of bouncing back onto the list.
    if (!pay.adminReview?.decidedAt) {
      await Payment.updateOne(
        { stripePaymentIntentId: piId, needsReview: trusted({ $ne: true }) },
        { $set: { needsReview: true, reviewReason: "No donor acknowledgment recorded: no tax receipt was sent" } },
      );
      console.warn("[receipts] no donor acknowledgment on a donation: no receipt (flagged for admin)");
    }
    return "noAck";
  }

  // Donor email + name = what they typed in Stripe Checkout. No email (Stripe failed or has none) → the row is made
  // anyway, marked for the daily lookup (refillDonorDetails).
  const donor = await donorFieldsForNewReceipt(piId);
  // The year in the number is the TAX year of the payment moment (Central Time), NOT the pool year: since 2026-12-12 a
  // December gift is pooled for next Christmas (seasonYear = next year), and a receipt dated Dec 12 2026 must not read
  // "SOS-2027". For every gift before that change the two were the same year, so old numbers keep their meaning.
  const receiptNo = receiptNumber(piId, donatedAt);
  try {
    await DonationReceipt.create({
      stripePaymentIntentId: piId,
      receiptNo,
      seasonYear: pay.seasonYear, // the POOL year (which Christmas it is shared for)
      ...(pay.designation ? { designation: pay.designation } : {}),
      ...(pay.zip ? { zip: pay.zip } : {}),
      amountCents: pay.amountCents,
      donatedAt,
      link,
      ...donor,
    });
  } catch (err) {
    if (!isDuplicateKey(err)) throw err;
    // Normally another caller created THIS payment's receipt first. Anything else is a bug: say so.
    if (!(await DonationReceipt.exists({ stripePaymentIntentId: piId }))) console.error("[receipts] receipt number collision", receiptNo);
    return "exists";
  }
  return "created";
}

export type SendSummary = { sent: number; failed: number; waiting: number };

/** The charity as printed on a receipt (from the admin settings, stored on the row when sent). */
export type ReceiptIssuer = { legalName: string; ein: string; address: string };

/** The fields of a receipt row the email needs (a lean DonationReceipt row fits). */
export type SendableReceipt = {
  email: string;
  locale?: string | null;
  link?: string | null;
  receiptNo: string;
  amountCents: number;
  donatedAt: Date;
  donorName?: string | null;
  seasonYear: number;
  designation?: string | null;
  zip?: string | null;
};

/**
 * The receipt email for one row (pure, unit-tested): what sendPendingReceipts hands to sendEmail. Kept apart so a
 * test can prove a row the donor lookup just fixed has everything the email needs (no database, no Resend).
 */
export function receiptEmail(r: SendableReceipt, issuer: ReceiptIssuer): SendEmailInput<"donationReceipt"> {
  return {
    to: r.email,
    locale: r.locale,
    template: "donationReceipt",
    values: {
      link: r.link ?? "https://spiritofsanta.com/donate",
      receiptNo: r.receiptNo,
      amount: formatCents(r.amountCents),
      date: formatLongDate(r.donatedAt, r.locale, "long"),
      donorName: r.donorName || "-",
      orgName: issuer.legalName,
      ein: issuer.ein,
      orgAddress: issuer.address || "-",
      // The receipt stays dated the day the gift was made (tax year unchanged); when the gift waits for a LATER
      // Christmas (a December gift), the email also says which one, so the donor isn't surprised.
      // Never for a general gift: it is not shared out at a Christmas, Spirit of Santa uses it (owner 2026-12-12).
      christmas: r.designation !== "general" && r.seasonYear > getSeasonYear(r.donatedAt) ? String(r.seasonYear) : "none",
      // What the gift is for: unrestricted (general) / children in a ZIP / all children; "none" = older receipt rows.
      designation: r.designation ?? "none",
      zip: r.zip ?? "",
    },
    idempotencyKey: `receipt/${r.receiptNo}`,
  };
}

/**
 * Email pending receipts (oldest first), if receipts are switched on and the charity details are
 * filled in. `onlyPiId` limits it to one donation (right after it was recorded).
 */
export async function sendPendingReceipts(opts: { onlyPiId?: string; limit?: number } = {}): Promise<SendSummary> {
  await connectDb();
  const settings = await getPlatformSettings();
  const base = { status: "pending" as const, ...(opts.onlyPiId ? { stripePaymentIntentId: opts.onlyPiId } : {}) };
  if (!settings.receiptsReady || !settings.receiptsFrom) return { sent: 0, failed: 0, waiting: await DonationReceipt.countDocuments(base) };
  // Only gifts made on/after the day the charity arrangement took effect.
  const filter = { ...base, donatedAt: trusted({ $gte: settings.receiptsFrom }) };

  const rows = await DonationReceipt.find(filter).sort({ createdAt: 1 }).limit(opts.limit ?? 25).lean();
  const summary: SendSummary = { sent: 0, failed: 0, waiting: 0 };
  for (const r of rows) {
    // Claim it: only one sender wins this attempt.
    const claim = await DonationReceipt.updateOne({ _id: r._id, status: "pending", attempts: r.attempts }, { $inc: { attempts: 1 } });
    if (claim.modifiedCount === 0) continue;
    if (!r.email) {
      // A pending row without an address can't be sent: hand it to the daily donor lookup instead of a dead end.
      await DonationReceipt.updateOne({ _id: r._id }, { $set: { ...WAITING_FOR_EMAIL, lastError: "no donor email" } });
      summary.failed++;
      continue;
    }
    try {
      const issuer = { legalName: settings.charity.legalName, ein: settings.charity.ein, address: settings.charity.address };
      await sendEmail(receiptEmail({ ...r, email: r.email }, issuer));
      await DonationReceipt.updateOne({ _id: r._id }, { $set: { status: "sent", sentAt: new Date(), issuer: { ...issuer, ...(issuer.address ? {} : { address: undefined }) } }, $unset: { lastError: 1 } });
      summary.sent++;
    } catch (err) {
      const giveUp = r.attempts + 1 >= MAX_ATTEMPTS;
      await DonationReceipt.updateOne(
        { _id: r._id },
        { $set: { lastError: (err instanceof Error ? err.name : "send failed").slice(0, 200), ...(giveUp ? { status: "failed" } : {}) } },
      );
      summary.failed++;
    }
  }
  return summary;
}

// ── Rows waiting for the donor's email: filters (pure, unit-tested as data) ──────────────────────────────────────
// Every operator object is wrapped in trusted(): the global sanitizeFilter would otherwise turn `$in`/`$lt` into
// literal matches. None of these values come from a request.

/** "No email": missing, null or "" (`$in: [null, ""]` matches all three: null also matches a missing field). */
const noEmail = () => trusted({ $in: [null, ""] });

/**
 * Rows stuck from BEFORE this fix (lastError "no donor email from Stripe"): failed, no email, never flagged.
 * Decision: a small idempotent migration (refillDonorDetails flags them first) rather than an `$or` in every query.
 * WHY: after one run every waiting row looks the same (lookupNeeded + lookupAttempts), so the candidate query, the
 * compare-and-set claim, the admin counts and the admin retry need no special case; once flagged a row no longer
 * matches (lookupNeeded exists), so a second run changes nothing.
 */
export function legacyLookupFilter() {
  return { status: "failed" as const, email: noEmail(), lookupNeeded: trusted({ $exists: false }) };
}

/**
 * Rows the daily job may ask Stripe about: flagged and under the cap. `status: "failed"` is always true for such rows
 * and lets MongoDB use the existing { status, createdAt } index (no new index needed).
 */
export function lookupCandidateFilter() {
  return { status: "failed" as const, lookupNeeded: true, lookupAttempts: trusted({ $lt: MAX_LOOKUP_ATTEMPTS }) };
}

/** Rows that used every try: reported (cron JSON, admin page) until an admin's "Retry failed receipts". */
export function lookupStoppedFilter() {
  return { status: "failed" as const, lookupNeeded: true, lookupAttempts: trusted({ $gte: MAX_LOOKUP_ATTEMPTS }) };
}

/** A waiting row as the daily lookup sees it. */
export type LookupRow = { id: string; piId: string; lookupAttempts: number };

/**
 * Compare-and-set claim of ONE try: matches only while the row still has the try count we READ. Two runs at once
 * (a retried cron call, a manual run) both read 3; the first $inc makes it 4, so the second matches nothing and
 * skips the row. The try is counted BEFORE Stripe is asked, so a run that dies mid-call still used it.
 */
export function lookupClaim(row: LookupRow) {
  return {
    filter: { _id: row.id, status: "failed" as const, lookupNeeded: true, lookupAttempts: row.lookupAttempts },
    update: { $inc: { lookupAttempts: 1 } },
  };
}

/** Stripe found the email: the row becomes an ordinary "pending" receipt (the send step emails it the same run). */
export function lookupFill(row: LookupRow, d: DonorDetails & { email: string }) {
  return {
    // lookupNeeded: true = only a row still waiting (idempotent: a second fill matches nothing).
    filter: { _id: row.id, status: "failed" as const, lookupNeeded: true },
    update: {
      // attempts = SEND tries: a fresh set, like retryFailedReceipts gives.
      $set: { email: d.email, locale: d.locale, status: "pending" as const, attempts: 0, ...(d.donorName ? { donorName: d.donorName } : {}) },
      $unset: { lastError: 1 as const, lookupNeeded: 1 as const, lookupAttempts: 1 as const },
    },
  };
}

/**
 * "Retry failed receipts" (admin) as data: rows WITH an email are queued to send again; rows WITHOUT one get a fresh
 * set of Stripe tries for the next family daily job (admin never calls Stripe: it has no key, on purpose). The second
 * write also flags old stuck rows, so the admin button covers them even before the daily job ran once.
 */
export function receiptRetryPlan() {
  return {
    send: { filter: { status: "failed" as const, email: trusted({ $nin: [null, ""] }) }, update: { $set: { status: "pending" as const, attempts: 0 } } },
    lookup: { filter: { status: "failed" as const, email: noEmail() }, update: { $set: { lookupNeeded: true, lookupAttempts: 0 } } },
  };
}

// ── Admin counts + retry ──────────────────────────────────────────────────────────────────────────────────────────

export type ReceiptCounts = {
  pending: number;
  sent: number;
  /** Failed for another reason (e.g. the email provider refused it 5 times): "Retry failed receipts" re-sends them. */
  failed: number;
  /** Pending gifts made before the receipts start day (never sent). */
  before: number;
  /** Waiting for the donor's email from Stripe (the daily job asks again); not counted in `failed`. */
  lookup: number;
  /** Of `lookup`: used every try (MAX_LOOKUP_ATTEMPTS); waits for an admin's retry. */
  lookupStopped: number;
};

/** Counts for the admin pages (/donations, /settings). */
export async function receiptCounts(): Promise<ReceiptCounts> {
  await connectDb();
  const [rows, settings, lookup, lookupStopped] = await Promise.all([
    DonationReceipt.aggregate<{ _id: string; n: number }>([{ $group: { _id: "$status", n: { $sum: 1 } } }]),
    getPlatformSettings(),
    // ANY failed row without an email, flagged or not yet (an old stuck row is waiting for the same thing).
    DonationReceipt.countDocuments({ status: "failed", email: noEmail() }),
    DonationReceipt.countDocuments(lookupStoppedFilter()),
  ]);
  const by = Object.fromEntries(rows.map((r) => [r._id, r.n]));
  const before = settings.receiptsFrom ? await DonationReceipt.countDocuments({ status: "pending", donatedAt: trusted({ $lt: settings.receiptsFrom }) }) : 0;
  return { pending: (by.pending ?? 0) - before, sent: by.sent ?? 0, failed: Math.max(0, (by.failed ?? 0) - lookup), before, lookup, lookupStopped };
}

export type RetryResult = {
  /** Rows with an email, queued to send again. */
  requeued: number;
  /** Rows without one: the next family daily job asks Stripe again (fresh set of tries). */
  lookups: number;
};

/**
 * Admin "Retry failed receipts" (e.g. after fixing settings or after a Stripe outage). `adminUserId` comes from the
 * session (requireRole in the Server Action), never from a form. Both writes + ONE audit row in a transaction.
 * NEVER calls Stripe (admin has no Stripe key, least privilege): rows without an email only get their tries reset.
 */
export async function retryFailedReceipts(adminUserId: string): Promise<RetryResult> {
  await connectDb();
  const plan = receiptRetryPlan();
  return withTransaction(async (session) => {
    const send = await DonationReceipt.updateMany(plan.send.filter, plan.send.update, { session });
    const lookup = await DonationReceipt.updateMany(plan.lookup.filter, plan.lookup.update, { session });
    // matchedCount, not modifiedCount: a row already at 0 tries is still one the next job will look up.
    const result: RetryResult = { requeued: send.modifiedCount, lookups: lookup.matchedCount };
    // A bulk action has no single target row: the admin's own id is the target (counts only, no donor data).
    await AuditLog.create(
      [{ actorUserId: adminUserId, action: "donation.receipts_retry", targetType: "user", targetId: adminUserId, details: result }],
      { session },
    );
    return result;
  });
}

// ── The daily donor lookup (FAMILY money cron: it holds the Stripe key) ──────────────────────────────────────────

/** Rows per daily run; leftovers wait for tomorrow (each row = one Stripe read). */
export const DONOR_LOOKUPS_PER_RUN = 20;
/** Wall-clock budget, like the other money-cron steps: a slow Stripe can't starve the steps after it. */
const DONOR_LOOKUP_BUDGET_MS = 30_000;

export type RefillResult = {
  /** Email found: the row is "pending" again and the send step right after emails it. */
  fixed: number;
  /** Asked again, still no email (Stripe failed again, or still has none): the try is counted. */
  stillMissing: number;
  /** Rows whose LAST try was used in this run: the cron is loud that day, so an admin looks (Stripe dashboard). */
  gaveUp: number;
  /** All rows at the cap now (reported daily, not loud: the admin page shows them, "Retry" restarts them). */
  stopped: number;
  /** Old stuck rows (from before this fix) flagged for lookup in this run. */
  marked: number;
  /** Claimed by another run first (compare-and-set lost): not touched. */
  skipped: number;
  /** A database error on a row (loud; the row is tried again tomorrow). */
  failed: number;
  /** Time budget used up: not a failure, tomorrow continues. */
  incomplete: boolean;
};

/** The database side of refillDonorDetails, swappable in unit tests (an in-memory fake). Defaults below. */
export type RefillStore = {
  /** Flag old stuck rows (legacyLookupFilter); returns how many. */
  markLegacy(onlyPiIds?: string[]): Promise<number>;
  /** Waiting rows under the cap, oldest first, at most `limit`. */
  candidates(limit: number, onlyPiIds?: string[]): Promise<LookupRow[]>;
  /** Compare-and-set claim of one try (lookupClaim); false = another run got it first. */
  claim(row: LookupRow): Promise<boolean>;
  /** Store the found details (lookupFill); false = the row stopped waiting meanwhile. */
  fill(row: LookupRow, d: DonorDetails & { email: string }): Promise<boolean>;
  /** Still no email: record why (lastError), only on a row still waiting. */
  note(row: LookupRow, lastError: string): Promise<void>;
  /** Rows at the cap (lookupStoppedFilter). */
  countStopped(onlyPiIds?: string[]): Promise<number>;
};

export type RefillDeps = { lookup?: DonorLookup; store?: RefillStore; clock?: () => number };

/** `onlyPiIds` narrows every read/write to those rows (E2E on a shared dev database). */
const only = (ids?: string[]) => (ids ? { stripePaymentIntentId: trusted({ $in: ids }) } : {});

const mongoRefillStore: RefillStore = {
  async markLegacy(ids) {
    await connectDb();
    const r = await DonationReceipt.updateMany({ ...legacyLookupFilter(), ...only(ids) }, { $set: { lookupNeeded: true, lookupAttempts: 0 } });
    return r.modifiedCount;
  },
  async candidates(limit, ids) {
    await connectDb();
    const rows = await DonationReceipt.find({ ...lookupCandidateFilter(), ...only(ids) })
      .select("stripePaymentIntentId lookupAttempts")
      // Oldest first, _id as the tie-breaker: a stable order, so every waiting row gets its turn.
      .sort({ createdAt: 1, _id: 1 })
      .limit(limit)
      .lean<{ _id: unknown; stripePaymentIntentId: string; lookupAttempts?: number }[]>();
    return rows.map((r) => ({ id: String(r._id), piId: r.stripePaymentIntentId, lookupAttempts: r.lookupAttempts ?? 0 }));
  },
  async claim(row) {
    const c = lookupClaim(row);
    return (await DonationReceipt.updateOne(c.filter, c.update)).modifiedCount === 1;
  },
  async fill(row, d) {
    const f = lookupFill(row, d);
    // runValidators: the schema trims/lowercases/caps the email and checks the locale, like on create.
    return (await DonationReceipt.updateOne(f.filter, f.update, { runValidators: true })).modifiedCount === 1;
  },
  async note(row, lastError) {
    await DonationReceipt.updateOne({ _id: row.id, status: "failed", lookupNeeded: true }, { $set: { lastError } });
  },
  async countStopped(ids) {
    return DonationReceipt.countDocuments({ ...lookupStoppedFilter(), ...only(ids) });
  },
};

/**
 * FAMILY money cron step `donorLookups`, BEFORE the receipts send step (so a fixed row is emailed the same run).
 * 1. Flag old stuck rows (idempotent migration). 2. For each waiting row (oldest first, bounded): claim one try
 * (compare-and-set), ask Stripe, and either fill in the donor (row → "pending") or leave it with the try counted.
 * One failing row never stops the others. Never logs the email or any donor data (error TYPES only).
 */
export async function refillDonorDetails(
  opts: { limit?: number; budgetMs?: number; onlyPiIds?: string[] } = {},
  deps: RefillDeps = {},
): Promise<RefillResult> {
  const store = deps.store ?? mongoRefillStore;
  const lookup = deps.lookup ?? stripeDonorLookup;
  const clock = deps.clock ?? Date.now;
  const started = clock();
  const budgetMs = opts.budgetMs ?? DONOR_LOOKUP_BUDGET_MS;
  const result: RefillResult = { fixed: 0, stillMissing: 0, gaveUp: 0, stopped: 0, marked: 0, skipped: 0, failed: 0, incomplete: false };

  result.marked = await store.markLegacy(opts.onlyPiIds);
  const rows = await store.candidates(opts.limit ?? DONOR_LOOKUPS_PER_RUN, opts.onlyPiIds);
  for (const row of rows) {
    if (clock() - started >= budgetMs) {
      result.incomplete = true; // not a failure: tomorrow continues
      break;
    }
    try {
      if (!(await store.claim(row))) {
        result.skipped++;
        continue;
      }
      // The two "no email" cases stay apart (lastError), exactly as when the row was made.
      let details: DonorDetails | null = null;
      try {
        details = await lookup(row.piId);
      } catch (err) {
        console.warn("[receipts] donor email lookup failed again:", err instanceof Error ? err.name : "unknown");
      }
      if (details?.email && (await store.fill(row, { ...details, email: details.email }))) {
        result.fixed++;
        continue;
      }
      if (details?.email) {
        result.skipped++; // the row stopped waiting between our claim and the fill (another path handled it)
        continue;
      }
      await store.note(row, details ? NO_EMAIL_FROM_STRIPE : LOOKUP_FAILED);
      result.stillMissing++;
      if (row.lookupAttempts + 1 >= MAX_LOOKUP_ATTEMPTS) result.gaveUp++;
    } catch (err) {
      result.failed++;
      // Error TYPE only: messages can hold connection details; no donor data is ever logged.
      console.error("[receipts] donor lookup row failed:", err instanceof Error ? err.name : "unknown");
    }
  }
  result.stopped = await store.countStopped(opts.onlyPiIds);
  return result;
}
