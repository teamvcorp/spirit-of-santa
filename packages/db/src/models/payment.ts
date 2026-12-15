/**
 * Payment = one MONEY record per Stripe PaymentIntent (tips, parent bonuses, donations,
 * pay-ups). It's the money side of the books; Transaction is the points side.
 *
 *   Transaction (ledger)  → what each kid earned/spent in points. Append-only.
 *   Payment (this)        → what money came in, what happened to it afterwards
 *                           (refund, chargeback), and whether points were credited.
 *
 * Margin reporting (docs/CODEMAP.md "Platform margin") sums amountCents here, minus
 * refundedCents and lost disputes, minus store payouts.
 *
 * Written ONLY by the Stripe webhook (packages/payments). Unlike the ledger it is mutable
 * (status, refund and dispute fields change as Stripe tells us things), but points never
 * change because of those updates: Spirit of Santa has a NO-REFUNDS policy (user decision
 * 2026-11-05), so refunds/chargebacks are recorded and flagged for admin, not clawed back.
 */
// Default import: mongoose is CommonJS, so named runtime imports fail under plain Node ESM.
import mongoose, { type InferSchemaType, type Model } from "mongoose";
const { Schema, model, models } = mongoose;
import { DONATION_DESIGNATIONS } from "@repo/lib/donations";
import { centipointsField, centsField, objectId, seasonYearField } from "./_shared.ts";

/** What the money was for. Set by OUR server in PaymentIntent metadata, never by the payer. */
export const PAYMENT_PURPOSES = ["tip", "bonus", "donation", "payup", "registration"] as const;
export const PAYMENT_STATUSES = ["succeeded", "failed", "canceled"] as const;
/**
 * credited = points added to the kid's ledger.
 * held     = money recorded, points not handled yet (donation split / pay-up lock are
 *            built in Phases 5–6; they'll pick up "held" payments).
 * review   = something didn't add up (kid missing, wrong family, odd amount): an admin decides.
 * none     = no points involved (failed/canceled payments).
 * fulfilled = done, no points involved (child registrations: the kids were marked registered).
 */
/** retained = community-donation money never shared, kept by the platform at season end (Jan 1 job). */
/**
 * general = an UNRESTRICTED community gift ("Give Christmas Magic to the whole program", owner 2026-12-12): Spirit of
 *           Santa's to use at once (children's gifts or running the program). Final state: never "held", so the
 *           Dec 1 split, the season-end retain and the pay-up wait (cleanHeldDonations) never touch it, and no
 *           platform fee is taken. Still gets its tax receipt (unrestricted-gift wording).
 */
export const PAYMENT_FULFILMENTS = ["credited", "held", "review", "none", "fulfilled", "retained", "general"] as const;

const paymentSchema = new Schema(
  {
    stripePaymentIntentId: { type: String, required: true, unique: true, match: /^pi_[A-Za-z0-9]+$/ },
    livemode: { type: Boolean, required: true },
    purpose: { type: String, enum: PAYMENT_PURPOSES, required: true },
    status: { type: String, enum: PAYMENT_STATUSES, required: true },
    seasonYear: seasonYearField,

    kidId: objectId("Kid", false),

    /** Registration payments cover several kids at once. */
    kidIds: { type: [objectId("Kid")], default: undefined },
    familyId: objectId("Family", false),
    deedId: objectId("Deed", false),
    wishListItemId: objectId("WishListItem", false),
    /** Community donation: the split run that shared it (fulfilment then "credited"). */
    splitId: objectId("DonationSplit", false),
    /**
     * When the money arrived in OUR records (first payment_intent.succeeded we processed). This is webhook
     * PROCESSING time: Stripe may deliver late or retry for days, so it is NOT the receipt date (see paidAt).
     */
    succeededAt: Date,
    /**
     * The moment the donor PAID (review 2026-12-12, M2): Stripe's PaymentIntent.created, which with Checkout is set
     * when the donor confirms payment (the PaymentIntent is made at that moment). It is in every webhook payload, so
     * no extra Stripe call is needed (the Charge's own `created` would need one: latest_charge is only an id there).
     * Used for the receipt date, the receipt number's tax year and the acknowledgment check, so a gift paid on
     * Dec 31 whose webhook is processed on Jan 1 still counts for Dec 31. For bank debits (ACH) this is the
     * AUTHORIZATION moment, not the later settlement: which one counts is a lawyer question (lawyer-packet 4b).
     * Absent on payments recorded before 2026-12-12: readers fall back to succeededAt (giftMoment, @repo/lib/donations).
     */
    paidAt: Date,
    /**
     * The payer ticked "send me news" and the confirm email was claimed for sending (2026-11-12). Set by a
     * compare-and-set, so the webhook, its retries and the return page send it exactly ONCE between them.
     */
    newsAskedAt: Date,
    /**
     * Donation: the donor ticked "I understand this donation goes to … I will not receive any goods or services"
     * BEFORE paying (owner 2026-11-18). version = which wording (@repo/lib/donor-ack); acceptedAt = when the
     * checkout was opened right after ticking (metadata sos_ack_at). A receipt needs it (ackAllowsReceipt) for gifts after the rule day.
     */
    donorAck: {
      version: { type: String, maxlength: 40 },
      acceptedAt: Date,
    },
    /**
     * Store Christmas Magic gift (founding partners slice 3): the store that gave, set ONLY by our server from the
     * store's single-use gift link (metadata sos_store_id), never from a form. Drives the North Star badge.
     */
    storeId: objectId("Store", false),
    /** Community donation (/donate) aimed at one US ZIP; absent = the "all kids" pool (or a general gift). */
    zip: { type: String, match: /^\d{5}$/ },
    /**
     * Community donation: what it is for (@repo/lib/donations, owner 2026-12-12). general = unrestricted (whole
     * program), zip = children in that ZIP, allKids = all children (store gifts). ABSENT on gifts before 2026-12-12:
     * they keep their old promise (no zip = all kids, split as before). Set by the webhook from re-checked metadata.
     */
    designation: { type: String, enum: DONATION_DESIGNATIONS },

    /** Money actually received (PaymentIntent.amount_received), USD cents. */
    amountCents: centsField(),
    // We only create USD payments, but record whatever Stripe reports (lowercase ISO code) so
    // an unexpected currency lands in "review" instead of failing validation forever.
    currency: { type: String, required: true, match: /^[a-z]{3}$/ },

    fulfilment: { type: String, enum: PAYMENT_FULFILMENTS, required: true },
    pointsCreditedCentipoints: { ...centipointsField(), default: 0 },

    /** Total refunded so far (Charge.amount_refunded). Should stay 0: no-refunds policy. */
    refundedCents: { ...centsField(), default: 0 },
    dispute: {
      stripeDisputeId: { type: String, match: /^(dp|du)_[A-Za-z0-9]+$/ },
      status: { type: String, maxlength: 40 }, // Stripe's value, e.g. needs_response, won, lost
      amountCents: centsField(false),
    },

    /** Admin attention needed (refund, dispute, failed checks). Cleared by an admin. */
    needsReview: { type: Boolean, default: false },
    /** Why, in our own fixed words. A later event APPENDS ("earlier | later", appendReviewReason), never overwrites. */
    reviewReason: { type: String, maxlength: 300 },
    /**
     * The LATEST admin decision on a community gift held for a check (review 2026-12-12, M1; admin /donations,
     * @repo/payments/donation-review). The full history is in AuditLog ("donation.review"). Its presence also tells
     * the receipt code an admin already looked (a gift released without an acknowledgment is not re-flagged).
     */
    adminReview: {
      choice: { type: String, enum: ["pool", "general", "keep"] },
      decidedAt: Date,
      byUserId: objectId("User", false),
      fromFulfilment: { type: String, enum: PAYMENT_FULFILMENTS },
    },
    /**
     * A tax receipt is still owed for this gift (owner 2026-12-15). Set when an admin RELEASES a gift held for a check
     * (pool or general fund). Why a flag: the receipt needs the donor's email from Stripe, and the admin project has
     * no Stripe key on purpose (least privilege: Stripe secrets live only in family). So the family daily money cron
     * makes the receipt (backfillWantedReceipts, @repo/payments/donation-review) and then unsets this flag.
     * No index on purpose (prod has autoIndex off, so a new one is an extra owner step): one bounded query once a day
     * over Payments is cheap at our size. If Payments ever grows large, add a partial index { receiptWanted: true }
     * and run `npm run db:sync-indexes`.
     */
    receiptWanted: { type: Boolean },

    checkoutSessionId: { type: String, match: /^cs_[A-Za-z0-9_]+$/ },
    paymentLinkId: { type: String, match: /^plink_[A-Za-z0-9]+$/ },
  },
  { timestamps: true, versionKey: false },
);

paymentSchema.index({ seasonYear: 1, purpose: 1 }); // margin reports
paymentSchema.index({ needsReview: 1, updatedAt: -1 }, { partialFilterExpression: { needsReview: true } });
paymentSchema.index({ fulfilment: 1 }, { partialFilterExpression: { fulfilment: "held" } });
paymentSchema.index({ kidId: 1, createdAt: -1 });
// North Star badge: a store's gifts this season (only store gifts have storeId).
paymentSchema.index({ storeId: 1, seasonYear: 1 }, { partialFilterExpression: { storeId: { $exists: true } } });

export type PaymentDoc = InferSchemaType<typeof paymentSchema>;
export const Payment = (models.Payment ?? model("Payment", paymentSchema)) as Model<PaymentDoc>;
