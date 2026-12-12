/**
 * What each Stripe event DOES to our data. Called by webhook.ts only after the signature,
 * mode and duplicate checks have passed.
 *
 * Rules (CLAUDE.md + user decisions):
 *  - Points are computed HERE from the money actually received, at $1.50/point, never from
 *    anything a client sent (centsToCentipoints rounds down).
 *  - Ledger row + kid balance (+ deed confirmation) change in ONE DB transaction.
 *  - Idempotent: replaying any event, in any order, changes nothing the second time.
 *    Guards: Payment.stripePaymentIntentId is unique; the ledger idempotencyKey is unique.
 *  - NO REFUNDS (user, 2026-11-05): refunds and chargebacks are recorded on Payment and
 *    flagged for admin; points are never taken back.
 *  - Credit only from payment_intent.succeeded. Checkout/Payment Link payments also fire
 *    that event (the PaymentIntent carries our metadata), so checkout.session.* events
 *    never credit, which removes any chance of double-crediting the same money.
 */
import "server-only";
import { MAX_PRICE_CENTS } from "@repo/lib/format";
import type Stripe from "stripe";
import { Deed, Kid, PayLaterRequest, Payment, Transaction, trusted, withTransaction, WishListItem } from "@repo/db";
import { MAX_DONATION_CENTS, MAX_STORE_GIFT_CENTS, MAX_TIP_CENTS, MIN_DONATION_CENTS, MIN_TIP_CENTS, REGISTRATION_FEE_CENTS, MIN_STRIPE_CHARGE_CENTS } from "@repo/lib/limits";
import { centsToCentipoints, centipointsToCents } from "@repo/lib/points";
import { getSeasonYear } from "@repo/lib/season";
import { donationPool, getSeasonState, giftWindow } from "@repo/stores/season";
import { getStripe } from "./client.ts";
import { parsePaymentMetadata, type PaymentMetadata } from "./metadata.ts";
import { donationPoolCheck, type PoolProblem } from "./pool-check.ts";
import { checkDesignation } from "@repo/lib/donations";
import { ackFitsDesignation } from "@repo/lib/donor-ack";
import { appendReviewReason } from "./donation-rules.ts";
import { allocateForKid } from "@repo/wishlists/engine";
import { payUpWindow } from "@repo/wishlists/payup";
import { closePayLaterForDeed } from "./pay-later-links.ts";
import { ensureDonationReceipt, sendPendingReceipts } from "./receipts.ts";
import { sendNewsConfirm } from "@repo/auth/news";
import { emailSchema } from "@repo/auth/schemas";

export type Outcome = { status: "processed" | "ignored"; note: string };
const processed = (note: string): Outcome => ({ status: "processed", note });
const ignored = (note: string): Outcome => ({ status: "ignored", note });

/** Stripe fields can be an id string or an expanded object; we only need the id. */
const idOf = (v: string | { id: string } | null | undefined): string | null =>
  typeof v === "string" ? v : (v?.id ?? null);

/** Plain sanity checks on the money itself (independent of the database). */
function moneyProblem(pi: Stripe.PaymentIntent, meta: PaymentMetadata): string | null {
  if (pi.currency !== "usd") return "currency_not_usd";
  if (pi.amount_received !== pi.amount) return "partial_amount_received";
  if (!Number.isSafeInteger(pi.amount_received) || pi.amount_received <= 0) return "bad_amount";
  if (
    (meta.sos_purpose === "tip" || meta.sos_purpose === "bonus") &&
    (pi.amount_received < MIN_TIP_CENTS || pi.amount_received > MAX_TIP_CENTS)
  ) {
    return "amount_out_of_bounds"; // creation code should have blocked this: a human checks
  }
  // A store's gift (store link, sos_store_id) may be larger: $50,000 is a recommendation, not a cap (owner).
  const maxDonation = meta.sos_purpose === "donation" && meta.sos_store_id ? MAX_STORE_GIFT_CENTS : MAX_DONATION_CENTS;
  if (meta.sos_purpose === "donation" && (pi.amount_received < MIN_DONATION_CENTS || pi.amount_received > maxDonation)) {
    return "amount_out_of_bounds";
  }
  // Pay-up: never more than the dearest possible item at $1.50/point (MAX_PRICE_CENTS of points).
  if (meta.sos_purpose === "payup" && (pi.amount_received < MIN_STRIPE_CHARGE_CENTS || pi.amount_received > centipointsToCents(MAX_PRICE_CENTS))) {
    return "amount_out_of_bounds";
  }
  if (meta.sos_purpose === "registration") {
    // The amount we asked for: $5 x kids, or one $5 with the promo code.
    const kids = meta.sos_kid_ids.split(",").length;
    const expected = meta.sos_promo === "1" ? REGISTRATION_FEE_CENTS : REGISTRATION_FEE_CENTS * kids;
    if (pi.amount_received !== expected) return "registration_amount_mismatch";
  }
  return null;
}

/** MongoDB duplicate-key error (a unique index said "this already exists"). */
const isDuplicateKey = (err: unknown) => (err as { code?: number }).code === 11000;

// ── payment_intent.succeeded ─────────────────────────────────────────────────────────
/** Payments that add Christmas Magic to a kid (donation links are "tip" too). */
const CREDITS_POINTS = new Set(["tip", "bonus", "payup"]);

export async function onPaymentIntentSucceeded(pi: Stripe.PaymentIntent): Promise<Outcome> {
  // Year-round calendar: on Jan 1, until last season's reset is done ("resetting"), a payment that would add
  // Christmas Magic must NOT be credited (the reset would wipe it, or it would land in the wrong season).
  // Throwing makes Stripe redeliver later (it retries for days; the reset takes hours). Registration and
  // community donations credit no points, so they go through (review 2026-11-07).
  const purpose = parsePaymentMetadata(pi.metadata)?.sos_purpose;
  if (purpose && CREDITS_POINTS.has(purpose) && (await getSeasonState()).phase === "resetting") {
    throw new RetryLaterError("season_resetting");
  }
  let outcome: Outcome;
  try {
    outcome = await creditPaymentIntent(pi);
  } catch (err) {
    // A unique index fired inside the transaction (it aborted, nothing was written):
    //  - another copy of this event credited it first → the re-run sees "already_recorded";
    //  - a concurrent payment_failed inserted the Payment row first → the re-run updates
    //    that row and credits. (Review finding 2026-11-05: never treat this as "done".)
    if (!isDuplicateKey(err)) throw err;
    outcome = await creditPaymentIntent(pi);
  }
  const meta = parsePaymentMetadata(pi.metadata);
  if (outcome.status === "processed" && meta?.sos_purpose === "donation") await afterDonationRecorded(pi.id);
  // "Send me news" ticked on the donate/tip form: a CONFIRM link to the email they typed in Stripe (double
  // opt-in; nothing is added to the list until they click). "processed" is ALSO returned for an already-recorded
  // payment (webhook retry, the return page racing the webhook), so the send is CLAIMED once on the Payment row
  // (compare-and-set newsAskedAt): exactly one email between all of them (review 2026-11-12).
  if (outcome.status === "processed" && (meta?.sos_purpose === "donation" || meta?.sos_purpose === "tip") && meta.sos_news === "1") {
    const claim = await Payment.updateOne({ stripePaymentIntentId: pi.id, newsAskedAt: null }, { $set: { newsAskedAt: new Date() } });
    if (claim.modifiedCount === 1) await afterNewsOptIn(pi.id, meta.sos_purpose === "donation" ? "donor" : "tip", meta.sos_locale);
  }
  // A deed tipped (pay now OR its texted link): close any OTHER live pay-later link for it, so the
  // same deed can't be paid twice by mistake. Best-effort, after the money transaction.
  if (outcome.status === "processed" && meta?.sos_purpose === "tip" && meta.sos_deed_id) {
    await closePayLaterForDeed(meta.sos_deed_id).catch((e: unknown) => console.error("[pay-later] close after tip failed:", e instanceof Error ? e.name : "unknown"));
  }
  return outcome;
}

/**
 * Community donation recorded → its tax receipt (created once, emailed if receipts are on).
 * AFTER the money transaction and best-effort: an email problem must never fail or roll back the
 * payment record; the daily cron sends anything still pending. Runs in the family app (webhook +
 * return page), so NEXTAUTH_URL is the family site where /donate lives.
 */
async function afterDonationRecorded(piId: string): Promise<void> {
  try {
    await ensureDonationReceipt(piId, new URL("/donate", process.env.NEXTAUTH_URL ?? "https://spiritofsanta.com").toString());
    await sendPendingReceipts({ onlyPiId: piId });
  } catch (err) {
    console.error("[receipts] after donation failed:", err instanceof Error ? err.name : "unknown");
  }
}

/**
 * Payer asked for news: read the email they typed in Stripe Checkout (we never ask for it ourselves) and send the
 * confirm link. Best-effort, after the money transaction: a failure never affects the payment (logged, no address).
 */
async function afterNewsOptIn(piId: string, source: "donor" | "tip", locale: "en" | "es" | undefined): Promise<void> {
  try {
    const cs = (await getStripe().checkout.sessions.list({ payment_intent: piId, limit: 1 })).data[0];
    const parsed = emailSchema.safeParse(cs?.customer_details?.email ?? "");
    const origin = process.env.NEXTAUTH_URL;
    if (!parsed.success || !origin) return;
    await sendNewsConfirm(parsed.data, source, locale ?? "en", origin);
  } catch (err) {
    console.error("[news] after payment failed:", err instanceof Error ? err.name : "unknown");
  }
}

/**
 * Which pool a community gift joins (owner 2026-12-12: /donate open all year). Recomputed from the time OUR server
 * opened the checkout (never the webhook's arrival time, never the year label alone): see pool-check.ts. Read
 * BEFORE the money transaction (season reads are not part of it).
 */
async function donationPoolFor(pi: Stripe.PaymentIntent, meta: Extract<PaymentMetadata, { sos_purpose: "donation" }>): Promise<{ year: number; problem: PoolProblem | null }> {
  const paidAt = new Date(pi.created * 1000);
  // sos_pool_at = when the checkout was opened; checkouts from before 2026-12-12 only carry sos_ack_at (same moment).
  const openedSec = meta.sos_pool_at ?? meta.sos_ack_at;
  const openedAt = openedSec ? new Date(Number(openedSec) * 1000) : paidAt;
  const expected = await donationPool(openedAt);
  return donationPoolCheck({ claimedYear: meta.sos_pool ? Number(meta.sos_pool) : null, expectedYear: expected.poolYear, expectedShareAt: expected.shareAt, openedAt, paidAt });
}

/**
 * The stored facts of a community gift, from OUR metadata (server-written), re-checked here:
 *  - donorAck: which wording, when (proof for the receipt, @repo/lib/donor-ack). acceptedAt = when our server opened
 *    the checkout right after the tick (sos_ack_at); the PaymentIntent's own time is only a fallback.
 *  - storeId: which store gave (North Star badge), only from the server-side gift link.
 *  - designation: re-derived from the gift itself (ZIP? store link?), never the label alone (checkDesignation). Old
 *    checkouts without one keep the old "all kids"/ZIP promise (no field written).
 *  - ackProblem: the recorded wording is the OTHER one (e.g. the general sentence on a ZIP gift; review 2026-12-12).
 */
function donationFieldsFor(pi: Stripe.PaymentIntent, meta: Extract<PaymentMetadata, { sos_purpose: "donation" }>) {
  const ackAt = meta.sos_ack_at ? Number(meta.sos_ack_at) : pi.created;
  const donorAck = meta.sos_ack ? { donorAck: { version: meta.sos_ack, acceptedAt: new Date(ackAt * 1000) } } : {};
  const des = checkDesignation({ designation: meta.sos_designation, zip: meta.sos_zip ?? null, storeGift: !!meta.sos_store_id, hasPoolLabel: !!meta.sos_pool });
  const fields = {
    ...(meta.sos_zip ? { zip: meta.sos_zip } : {}),
    ...donorAck,
    ...(meta.sos_store_id ? { storeId: meta.sos_store_id } : {}),
    ...(meta.sos_designation || meta.sos_pool ? { designation: des.designation } : {}), // legacy rows stay as they were
  };
  const ackProblem = ackFitsDesignation(meta.sos_ack, des.designation) ? null : ("ack_wording_mismatch" as const);
  return { fields, des, ackProblem };
}

async function creditPaymentIntent(pi: Stripe.PaymentIntent): Promise<Outcome> {
  const meta = parsePaymentMetadata(pi.metadata);
  if (!meta) return ignored("not_ours"); // e.g. `stripe trigger` fixtures, other products

  const now = new Date();
  // Points join the kid's CURRENT balance, so the ledger row uses the season we're in now
  // (a pay-later link paid on Jan 2 counts toward the new season, after the Jan 1 reset).
  // EXCEPT a community gift: its seasonYear is its POOL year (the Christmas it is shared for), which from the Dec 1
  // share-out on is NEXT year. The split, season end, pay-up wait, receipts and admin totals all file it by that.
  const pool = meta.sos_purpose === "donation" ? await donationPoolFor(pi, meta) : null;
  const seasonYear = pool ? pool.year : getSeasonYear(now);
  const ids = {
    kidId: "sos_kid_id" in meta ? meta.sos_kid_id : undefined,
    familyId: "sos_family_id" in meta ? meta.sos_family_id : undefined,
    deedId: "sos_deed_id" in meta ? meta.sos_deed_id : undefined,
    wishListItemId: "sos_wish_list_item_id" in meta ? meta.sos_wish_list_item_id : undefined,
  };

  return withTransaction(async (session) => {
    const existing = await Payment.findOne({ stripePaymentIntentId: pi.id }).session(session).lean();
    if (existing?.status === "succeeded") return processed("already_recorded");

    const record = async (fulfilment: "credited" | "held" | "review" | "fulfilled" | "general", extra: object = {}) => {
      await Payment.findOneAndUpdate(
        { stripePaymentIntentId: pi.id },
        {
          $set: {
            livemode: pi.livemode,
            purpose: meta.sos_purpose,
            status: "succeeded",
            succeededAt: now,
            // The moment the payer PAID (Stripe's clock; review 2026-12-12 M2): receipts date the gift by this, not by
            // succeededAt (our processing time, which can be a day or more later when Stripe retries).
            paidAt: new Date(pi.created * 1000),
            seasonYear,
            ...ids,
            amountCents: pi.amount_received,
            currency: pi.currency,
            fulfilment,
            ...extra,
          },
        },
        { upsert: true, session, runValidators: true, setDefaultsOnInsert: true },
      );
    };
    // Community gift: what it is for and what the donor agreed to, worked out ONCE here so that a gift held for a
    // check keeps them too (zip, store, designation, acknowledgment): an admin may later release it to the right pool
    // (admin /donations, donation-review.ts), which needs exactly these stored facts (review 2026-12-12, M1).
    const donation = meta.sos_purpose === "donation" ? donationFieldsFor(pi, meta) : null;
    const review = async (reason: string) => {
      // Keep the store link (and for a gift: ZIP/designation/ack) on a payment held for review, so it still counts
      // for that store, and can be released to its pool, once an admin clears it.
      const keep = donation ? donation.fields : {};
      await record("review", { needsReview: true, reviewReason: `Not credited: ${reason}`, ...keep });
      return processed(`review:${reason}`);
    };

    const problem = moneyProblem(pi, meta);
    if (problem) return review(problem);

    // Child registration: mark the listed kids of THIS family "registered" (consent verified).
    // Kids already registered or deleted meanwhile are skipped; if none was left the payment is
    // flagged for an admin (e.g. paid twice by double-clicking). The money is platform revenue.
    if (meta.sos_purpose === "registration") {
      const listed = meta.sos_kid_ids.split(",");
      // Which listed kids of THIS family are still awaiting (not deleted/archived/registered)?
      const awaiting = await Kid.find({ _id: trusted({ $in: listed }), familyId: meta.sos_family_id, archivedAt: null, "registration.status": "awaiting" })
        .select("_id")
        .session(session)
        .lean();
      // Keep the paid-for order: the FIRST kid actually registered is the one the card covered.
      const ids = listed.filter((id) => awaiting.some((k) => String(k._id) === id));
      if (ids.length === 0) return review("registration_no_awaiting_kids");
      const [first, ...rest] = ids;
      const promo = meta.sos_promo === "1";
      const reg = (method: "card" | "promo") => ({ $set: { "registration.status": "registered", "registration.registeredAt": now, "registration.method": method } });
      await Kid.updateOne({ _id: first }, reg("card"), { session });
      if (rest.length) await Kid.updateMany({ _id: trusted({ $in: rest }) }, reg(promo ? "promo" : "card"), { session });
      // Paid for more kids than could be registered (e.g. two tabs, a kid deleted meanwhile):
      // the registered ones stay registered (the card DID verify the parent), but an admin looks
      // at the extra money. With the promo one $5 is right for any number of kids.
      if (!promo && ids.length < listed.length) {
        await record("review", { kidIds: ids, needsReview: true, reviewReason: `Registered ${ids.length} of ${listed.length} kids paid for` });
        return processed(`review:registration_partial`);
      }
      await record("fulfilled", { kidIds: ids });
      return processed(`registered:${ids.length}`);
    }

    // Community donation (Phase 5 slice 2b; owner 2026-12-12): a ZIP / all-kids gift is HELD in its pool until its
    // pool year's Dec 1 split; a "whole program" gift is GENERAL (unrestricted, Spirit of Santa's at once, never split).
    if (meta.sos_purpose === "donation") {
      const { fields, des, ackProblem } = donation ?? donationFieldsFor(pi, meta);
      // Pool label inconsistent (see pool-check.ts), designation or acknowledgment wording not matching the gift: the
      // money is in, but it must not join ANY pool by itself. Held for an admin (admin /donations: release, general
      // fund or keep), never shared or retained (cleanHeldDonations needs "held" + no flag), and no tax receipt until
      // an admin releases it (receipts only for pooled/general gifts). Zip/ack/store kept for that.
      const problem = pool?.problem ?? des.problem ?? ackProblem;
      if (problem) {
        await record("review", { ...fields, needsReview: true, reviewReason: `Community gift held for a check: ${problem} (pool ${seasonYear})` });
        return processed(`review:${problem}`);
      }
      // Whole program: unrestricted, so it is final now. No pool, no fee, no split; still filed under its pool year
      // (seasonYear) so admin totals and /donate's "given so far" count it for the season it was given toward.
      if (des.designation === "general") {
        await record("general", fields);
        return processed(`general:donation:${seasonYear}`);
      }
      await record("held", fields);
      return processed(`held:donation:${seasonYear}`);
    }
    // tip | bonus → credit points to the kid. Only a REGISTERED kid of that family (consent
    // verified): every checkout already requires it; this is the second layer (review 2026-11-06).
    const kid = await Kid.findOne({ _id: meta.sos_kid_id, familyId: meta.sos_family_id, archivedAt: null, "registration.status": "registered" })
      .select({ _id: 1 })
      .session(session)
      .lean();
    if (!kid) return review("kid_not_found_wrong_family_or_unregistered");

    // Pay-up (Phase 6 slice 4): the gift must be THIS kid's. If it was finished or removed in the
    // meantime, the money still becomes the kid's points (filling the next gift as usual).
    let payUpLate: string | null = null;
    // Tips / bonus paid after giving closed (only possible through a link or checkout issued before an admin
    // moved the freeze date earlier or force-froze): still credited (the money is in), flagged for an admin.
    if ((meta.sos_purpose === "tip" || meta.sos_purpose === "bonus") && !(await giftWindow(new Date(pi.created * 1000))).open) {
      payUpLate = "Paid after giving closed (freeze date moved or emergency freeze): credited as the kid's points";
    }
    if (meta.sos_purpose === "payup") {
      const w = await WishListItem.findOne({ _id: meta.sos_wish_list_item_id, kidId: meta.sos_kid_id, familyId: meta.sos_family_id })
        .select({ status: 1, seasonYear: 1, surprise: 1 })
        .session(session)
        .lean<{ status: string; seasonYear: number; surprise?: boolean }>();
      if (!w) return review("payup_item_mismatch");
      // A SURPRISE may be paid off while giving is open (2026-11-08). Paid after giving closed and outside the
      // December pay-up window (a checkout opened before a force-freeze / earlier freeze date): still credited and
      // filling that gift, but flagged like a late tip so an admin sees it (review of 38e9eab).
      const paidAt = new Date(pi.created * 1000);
      if (w.surprise && !(await giftWindow(paidAt)).open && !(await payUpWindow(paidAt)).open)
        payUpLate = "Surprise paid off after giving closed (freeze date moved or emergency freeze): credited to that gift";
      // Gift no longer waiting for money (finished by tips, paid twice, dropped at the close, or a past
      // season): the money still becomes the kid's points, but an admin follows up (review 2026-11-06).
      if (w.status !== "active" || w.seasonYear !== seasonYear) payUpLate = `Pay-up for a gift that was already ${w.status}: credited as the kid's points`;
    }

    let confirmDeed = false;
    if (meta.sos_purpose === "tip" && meta.sos_deed_id) {
      const deed = await Deed.findOne({ _id: meta.sos_deed_id })
        .select({ kidId: 1, familyId: 1, status: 1 })
        .session(session)
        .lean();
      if (!deed || String(deed.kidId) !== meta.sos_kid_id || String(deed.familyId) !== meta.sos_family_id) {
        return review("deed_mismatch");
      }
      if (deed.status !== "pending" && deed.status !== "confirmed") return review(`deed_${deed.status}`);
      // Only a still-pending deed is confirmed by this payment. A second tip (two visitors paid at
      // once, or a thank-you came first) is credited, but the FIRST confirmation stands.
      confirmDeed = deed.status === "pending";
    }

    const centipoints = centsToCentipoints(pi.amount_received);
    if (centipoints < 1) return review("amount_too_small_for_a_point");

    await Transaction.create(
      [
        {
          kidId: meta.sos_kid_id,
          familyId: meta.sos_family_id,
          seasonYear,
          type: meta.sos_purpose === "tip" ? "earn_tip" : meta.sos_purpose === "payup" ? "earn_payup" : "earn_bonus",
          amountCentipoints: centipoints,
          cents: pi.amount_received,
          deedId: ids.deedId,
          stripePaymentIntentId: pi.id,
          // Unique index: a second credit for this PaymentIntent fails instead of doubling.
          idempotencyKey: `stripe:pi:${pi.id}`,
        },
      ],
      { session },
    );
    await Kid.updateOne({ _id: meta.sos_kid_id }, { $inc: { availableCentipoints: centipoints } }, { session });
    // Phase 6: new points fill the kid's oldest unfunded wish-list item first (same transaction);
    // a pay-up fills the gift it paid for first.
    await allocateForKid(meta.sos_kid_id, session, now, meta.sos_purpose === "payup" ? meta.sos_wish_list_item_id : undefined);

    if (confirmDeed) {
      // Paying IS the recipient confirming the deed ("pay now" outcome on the QR page).
      // Compare-and-set on "pending": a thank-you landing at the same moment wins, never overwritten.
      await Deed.updateOne(
        { _id: ids.deedId, status: "pending" },
        { $set: { status: "confirmed", outcome: "paid", tipCents: pi.amount_received, confirmedAt: now, qrUsedAt: now } },
        { session },
      );
    }

    await record("credited", { pointsCreditedCentipoints: centipoints, ...(payUpLate ? { needsReview: true, reviewReason: payUpLate } : {}) });
    return processed(`credited:${meta.sos_purpose}`);
  });
}

// ── payment_intent.payment_failed / .canceled ────────────────────────────────────────
export async function onPaymentIntentNotPaid(
  pi: Stripe.PaymentIntent,
  status: "failed" | "canceled",
): Promise<Outcome> {
  const meta = parsePaymentMetadata(pi.metadata);
  if (!meta) return ignored("not_ours");
  // Events can arrive out of order or at the same moment: never downgrade a payment that
  // already succeeded. The guard is IN the write's filter so check + write are one atomic
  // step (a separate findOne-then-update could interleave with the credit transaction).
  // If a succeeded row exists, the filter misses, the upsert tries to insert a second row
  // for this PaymentIntent, and the unique index rejects it (11000) = already succeeded.
  try {
    await writeNotPaid(pi, meta, status);
  } catch (err) {
    if (isDuplicateKey(err)) return ignored("already_succeeded");
    throw err;
  }
  return processed(`recorded:${status}`);
}

async function writeNotPaid(pi: Stripe.PaymentIntent, meta: PaymentMetadata, status: "failed" | "canceled") {
  await Payment.findOneAndUpdate(
    // trusted(): our own operator; the global sanitizeFilter would otherwise neutralise $ne.
    { stripePaymentIntentId: pi.id, status: trusted({ $ne: "succeeded" }) },
    {
      $set: {
        livemode: pi.livemode,
        purpose: meta.sos_purpose,
        status,
        seasonYear: getSeasonYear(),
        kidId: "sos_kid_id" in meta ? meta.sos_kid_id : undefined,
        familyId: "sos_family_id" in meta ? meta.sos_family_id : undefined,
        amountCents: 0, // nothing was received
        currency: "usd", // we only ever create USD payments; nothing was received anyway
        fulfilment: "none",
      },
    },
    { upsert: true, runValidators: true, setDefaultsOnInsert: true },
  );
}

/** Thrown to make Stripe redeliver an event later (→ 500). Message holds ids only. */
export class RetryLaterError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "RetryLaterError";
  }
}

/**
 * A refund/dispute arrived for a PaymentIntent we have no Payment row for. Two cases:
 *  - not our payment (no sos_ metadata) → nothing to record, ignore;
 *  - OUR payment whose payment_intent.succeeded hasn't been processed yet (it failed once
 *    and is waiting on Stripe's retry, or events arrived out of order) → we must NOT
 *    acknowledge, or the refund/chargeback would be lost and the later credit unflagged
 *    (review finding 2026-11-05). Throw → 500 → Stripe retries this event after the
 *    payment is recorded (retries run for up to 3 days in live mode).
 */
async function onMissingPayment(piId: string): Promise<Outcome> {
  let pi: Stripe.PaymentIntent;
  try {
    pi = await getStripe().paymentIntents.retrieve(piId);
  } catch (err) {
    if ((err as { code?: string }).code === "resource_missing") return ignored("unknown_payment_intent");
    throw err; // Stripe API trouble: retry later
  }
  if (!parsePaymentMetadata(pi.metadata)) return ignored("not_ours");
  throw new RetryLaterError(`payment_not_recorded_yet:${piId}`);
}

// ── charge.refunded ──────────────────────────────────────────────────────────────────
export async function onChargeRefunded(charge: Stripe.Charge): Promise<Outcome> {
  const piId = idOf(charge.payment_intent);
  if (!piId) return ignored("no_payment_intent");
  const done = await flagWithReason(piId, "Refund issued in Stripe. Policy is no refunds; points were NOT taken back.", {
    // amount_refunded is cumulative; $max keeps the largest even if events arrive out of order.
    $max: { refundedCents: charge.amount_refunded },
  });
  return done ? processed("refund_recorded") : onMissingPayment(piId);
}

/**
 * Flag a payment for an admin and ADD `reason` to any reason already there (review 2026-12-12, M4): a refund or
 * dispute on a gift already held for, say, a pool-label problem must not hide that first reason.
 * Read-then-compare-and-set on the old text, so two events at the same moment can't drop each other's reason; a few
 * tries, then RetryLaterError (Stripe redelivers). Returns false when there is no Payment row.
 */
async function flagWithReason(piId: string, reason: string, more: Record<string, unknown> = {}, extraSet: Record<string, unknown> = {}): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const existing = await Payment.findOne({ stripePaymentIntentId: piId }).select({ reviewReason: 1 }).lean<{ reviewReason?: string }>();
    if (!existing) return false;
    const before = existing.reviewReason ?? null;
    const res = await Payment.updateOne(
      // null matches a missing field too; a string is a plain equality (no operator, so sanitizeFilter is fine).
      { stripePaymentIntentId: piId, reviewReason: before },
      { ...more, $set: { ...extraSet, needsReview: true, reviewReason: appendReviewReason(before, reason) } },
      { runValidators: true },
    );
    if (res.matchedCount === 1) return true;
  }
  throw new RetryLaterError(`review_reason_busy:${piId}`);
}

// ── charge.dispute.created / .closed ─────────────────────────────────────────────────
const TERMINAL_DISPUTE = new Set(["won", "lost", "warning_closed", "prevented"]);

export async function onDispute(dispute: Stripe.Dispute): Promise<Outcome> {
  const piId = idOf(dispute.payment_intent);
  if (!piId) return ignored("no_payment_intent");
  const existing = await Payment.findOne({ stripePaymentIntentId: piId }).select({ dispute: 1 }).lean();
  if (!existing) return onMissingPayment(piId);
  // Out-of-order safety: a late "created" must not overwrite a final won/lost result.
  const current = existing.dispute?.status;
  if (current && TERMINAL_DISPUTE.has(current) && !TERMINAL_DISPUTE.has(dispute.status)) {
    return ignored("stale_dispute_status");
  }
  // A won dispute stays flagged too: an admin releases the gift (admin /donations) once they've seen it (M5).
  await flagWithReason(piId, `Chargeback ${dispute.status}. Points were NOT taken back (no-refunds policy).`, {}, {
    dispute: { stripeDisputeId: dispute.id, status: dispute.status, amountCents: dispute.amount },
  });
  return processed(`dispute:${dispute.status}`);
}

// ── checkout.session.* (Payment Links for pay-later) ─────────────────────────────────
export async function onCheckoutSessionPaid(cs: Stripe.Checkout.Session): Promise<Outcome> {
  const meta = parsePaymentMetadata(cs.metadata);
  if (!meta) return ignored("not_ours");
  // "completed" with payment_status "unpaid" = a delayed method (bank debit) still pending;
  // async_payment_succeeded follows. Points are credited by payment_intent.succeeded.
  if (cs.payment_status !== "paid" && cs.payment_status !== "no_payment_required") {
    return ignored("awaiting_async_payment");
  }
  const linkId = idOf(cs.payment_link);
  if (!linkId) return processed("paid_no_link");
  // Only per-deed pay-later links are single-use. A reusable link (e.g. a family's
  // donation QR or a corporate donation page) must stay active after each payment.
  if (meta.sos_purpose !== "tip" || !meta.sos_deed_id) return processed("reusable_link_kept");
  // Pay-later links are one per deed: switch it off so it can't be paid twice.
  // Idempotent (deactivating twice is fine). A failure throws → 500 → Stripe retries.
  await getStripe().paymentLinks.update(linkId, { active: false });
  // The pay-later text request for this link is now paid (Phase 5 slice 4b).
  await PayLaterRequest.updateOne({ paymentLinkId: linkId, status: trusted({ $in: ["creating", "sending", "sent", "expired", "closed"] }) }, { $set: { status: "paid" }, $unset: { active: 1 } });
  const piId = idOf(cs.payment_intent);
  if (piId) {
    await Payment.updateOne({ stripePaymentIntentId: piId }, { $set: { checkoutSessionId: cs.id, paymentLinkId: linkId } });
  }
  return processed("payment_link_deactivated");
}
