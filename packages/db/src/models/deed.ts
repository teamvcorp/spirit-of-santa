/**
 * DeedType = admin-managed catalog of preset good deeds.
 * Deed     = one submitted deed by a kid, with a single-use QR code the recipient scans.
 *
 * QR security (@repo/deeds/qr): the QR link's token = HMAC(DEED_QR_KEY, deedId). We store only its
 * SHA-256 hash (qrTokenHash), so someone who reads the database can't forge working QR links, while
 * the server can recompute (re-show) a kid's QR. Lookup = hash the scanned token, then find by hash.
 * Single use = qrUsedAt set atomically; never valid after expiresAt (14 days, capped at season close).
 */
// Default import: mongoose is CommonJS, so named runtime imports fail under plain Node ESM.
import mongoose, { type InferSchemaType, type Model } from "mongoose";
const { Schema, model, models } = mongoose;
import { LOCALES, centsField, objectId, seasonYearField } from "./_shared.ts";
import { THANK_NOTES } from "@repo/lib/thank-notes";

// ── DeedType (catalog) ───────────────────────────────────────────────────────────────
const deedTypeSchema = new Schema(
  {
    title: {
      en: { type: String, required: true, trim: true, maxlength: 100 },
      es: { type: String, trim: true, maxlength: 100 },
    },
    /** Optional one-line explanation shown under the title (admin /deeds, Phase 3 slice 4). */
    description: {
      en: { type: String, trim: true, maxlength: 200 },
      es: { type: String, trim: true, maxlength: 200 },
    },
    /** Suggested tip range shown to the person thanking the kid (never enforced on the amount). */
    recommendedTipCents: { min: centsField(false), max: centsField(false) },
    /** Inactive = hidden from families; kept because submitted deeds point at it (no delete). */
    active: { type: Boolean, default: true },
    sortOrder: { type: Number, default: 0 },
  },
  { timestamps: true, versionKey: false },
);

// Families' catalog query: find({ active: true }).sort({ sortOrder: 1, createdAt: 1 }).
deedTypeSchema.index({ active: 1, sortOrder: 1, createdAt: 1 });

export type DeedTypeDoc = InferSchemaType<typeof deedTypeSchema>;
export const DeedType = (models.DeedType ??
  model("DeedType", deedTypeSchema)) as Model<DeedTypeDoc>;

// ── Deed (submission) ────────────────────────────────────────────────────────────────
export const DEED_STATUSES = [
  "pending",
  "confirmed",
  "expired",
  "flagged",
  "rejected",
] as const;
/** Recipient's choice on the QR page. */
export const DEED_OUTCOMES = ["paid", "thanked", "pay_later"] as const;

const deedSchema = new Schema(
  {
    kidId: { ...objectId("Kid"), index: true },
    familyId: objectId("Family"),
    seasonYear: seasonYearField,
    deedTypeId: objectId("DeedType", false),
    /** Free text for "Other". Shown publicly once the parent approved it; admins may spot-check and hide it. */
    // Conditional `required` (not a pre-validate hook) so it runs in validate(),
    // validateSync() and update validators alike.
    customDescription: {
      type: String,
      trim: true,
      maxlength: 280,
      required: [
        function (this: { deedTypeId?: unknown }) {
          return !this.deedTypeId; // a deed must name a catalog type or describe itself
        },
        "Pick a deed type or describe the deed",
      ],
    },
    /**
     * Admin spot-check state of the "Other" text (owner 2026-12-09: the PARENT's approval counts, admins are never a
     * gate). "pending" = shown, not checked yet; "approved" = checked, fine; "rejected" = an admin hid it, so the
     * PUBLIC QR page says "a good deed" instead, for good. THE rule: `otherTextShown` (@repo/deeds/public).
     */
    customReview: { type: String, enum: ["pending", "approved", "rejected"] },
    /**
     * true = this "Other" text was saved under the parent-approval rule (2026-12-09 on: the form told the parent it is
     * shown to the person their child helped), so "pending" shows at once. ABSENT on older rows: those were typed when
     * the form promised "people see this text once our team approves it", so they keep that promise and stay hidden
     * until an admin approves them (otherTextShown). No migration or deploy step needed: QR codes last DEED_QR_DAYS,
     * so the old rows stop mattering on their own.
     */
    customParentOk: { type: Boolean },
    locale: { type: String, enum: LOCALES, default: "en" },

    status: {
      type: String,
      enum: DEED_STATUSES,
      default: "pending",
      required: true,
    },
    qrTokenHash: {
      type: String,
      required: true,
      unique: true,
      match: /^[a-f0-9]{64}$/,
      select: false,
    },
    qrUsedAt: Date,
    /** The QR code stops working after this (DEED_QR_DAYS). */
    expiresAt: Date,

    outcome: { type: String, enum: DEED_OUTCOMES },
    /**
     * Optional ready-made thank-you note left with a "Say thank you" (owner 2026-11-07; keys in @repo/lib/thank-notes,
     * never free text). The child sees it only once the PARENT approved it.
     */
    thankNote: { type: String, enum: THANK_NOTES },
    thankNoteReview: { type: String, enum: ["pending", "approved", "hidden"] },
    tipCents: centsField(false),
    confirmedAt: Date,
    /** Pay-later SMS link expiry (PAY_LATER_LINK_DAYS). Phone numbers are NOT stored. */
    payLaterExpiresAt: Date,
    /**
     * Deed helpers H4: recorded "from an offer" (a helper's or a neighbor's approved DeedOffer). Written in the SAME
     * transaction that moves that offer approved → done (compare-and-set), so an offer is linked to one deed at most.
     */
    offerId: objectId("DeedOffer", false),
    /**
     * The tip the person who asked suggested (copied from the offer; one of TIP_PRESETS_CENTS when it was made). The
     * public deed page pre-selects it; tips are never required and the amount is still re-checked at checkout.
     */
    suggestedTipCents: centsField(false),
  },
  { timestamps: true, versionKey: false },
);

deedSchema.index({ kidId: 1, createdAt: -1 }); // a kid's recent deeds + the daily cap
deedSchema.index({ status: 1, confirmedAt: 1 }); // parents' daily summary (Phase 7)
deedSchema.index({ customReview: 1, createdAt: 1 }); // admin moderation queue
deedSchema.index({ familyId: 1, thankNoteReview: 1 }, { partialFilterExpression: { thankNoteReview: "pending" } }); // parent's notes to check

export type DeedDoc = InferSchemaType<typeof deedSchema>;
export const Deed = (models.Deed ??
  model("Deed", deedSchema)) as Model<DeedDoc>;
