/**
 * DeedOffer = one good deed someone OUTSIDE the family wants a child to do (docs/plans/deed-helpers.md, owner
 * 2026-12-09). Two sources share this one model:
 *  - "helper": a trusted adult the parent invited (FamilyHelper) posts a deed for one or more of the family's kids;
 *  - "public": a stranger holding the child's QR / shared link asks for a deed (their email must be confirmed first).
 * Either way the PARENT decides (Yes/No on /parent, PIN) before a child ever sees it. Written ONLY by
 * @repo/deeds/offers (status rules + state machine: @repo/lib/deed-offers).
 *
 * PRIVACY (children first):
 *  - `where` (the place) and `requester` (a stranger's name, email, phone) are `select: false`: a normal query never
 *    loads them. Only the parent's queue and the parent's own data export (H5, @repo/families/data-export, PIN; it
 *    leaves out requests whose email was never confirmed) ask for them by name ("+where +requester"). The child's board and any
 *    public page use a fixed field list without them, so a future "just show the offer" query can't leak them.
 *  - Closed offers (declined / done / expired / cancelled) carry `purgeAt` = closedAt + DEED_OFFER_PURGE_DAYS: the
 *    TTL index deletes them (the daily job deletes past-due rows too, as a backup).
 *  - Audit rows never copy `where`, the deed text or the requester's details: ids and statuses only.
 */
// Default import: mongoose is CommonJS, so named runtime imports fail under plain Node ESM.
import mongoose, { type InferSchemaType, type Model } from "mongoose";
const { Schema, model, models } = mongoose;
import { DEED_OFFER_DAY_PARTS, DEED_OFFER_SOURCES, DEED_OFFER_STATUSES } from "@repo/lib/deed-offers";
import { DEED_OFFER_MAX_KIDS, DEED_OFFER_TEXT_MAX, DEED_OFFER_WHERE_MAX, REQUESTER_NAME_MAX, TIP_PRESETS_CENTS } from "@repo/lib/limits";
import { parseIsoDay } from "@repo/lib/season";
import { LOCALES, objectId, seasonYearField } from "./_shared.ts";

export { DEED_OFFER_STATUSES, DEED_OFFER_SOURCES };

/** A public requester: an adult who asked for a deed. The parent sees this to contact them; the child never does. */
const requesterSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: REQUESTER_NAME_MAX },
    email: { type: String, required: true, lowercase: true, trim: true, maxlength: 254 },
    /** Optional US mobile, E.164 (toUsE164 in @repo/lib/phone made it). */
    phoneE164: { type: String, match: /^\+1[2-9]\d{9}$/ },
  },
  { _id: false },
);

const deedOfferSchema = new Schema(
  {
    familyId: objectId("Family"),
    /** Which children (a helper may name several). At least one; all of this family (the engine checks). */
    kidIds: {
      type: [{ type: Schema.Types.ObjectId, ref: "Kid" }],
      required: true,
      validate: { validator: (v: unknown[]) => v.length >= 1 && v.length <= DEED_OFFER_MAX_KIDS, message: "1 to DEED_OFFER_MAX_KIDS children" },
    },
    source: { type: String, enum: DEED_OFFER_SOURCES, required: true },
    /** source "helper" only. */
    helperId: {
      type: Schema.Types.ObjectId,
      ref: "FamilyHelper",
      required: [
        function (this: { source?: string }) {
          return this.source === "helper";
        },
        "A helper's offer names the helper",
      ],
    },
    seasonYear: seasonYearField,
    /** A catalog deed, or `customText` ("Other"). Exactly one is needed (conditional required, like Deed). */
    deedTypeId: objectId("DeedType", false),
    customText: {
      type: String,
      trim: true,
      maxlength: DEED_OFFER_TEXT_MAX,
      required: [
        function (this: { deedTypeId?: unknown }) {
          return !this.deedTypeId;
        },
        "Pick a deed or describe it",
      ],
    },
    /** The proposed day ("YYYY-MM-DD", season time zone) and a rough part of it. */
    when: {
      day: { type: String, required: true, validate: { validator: (v: unknown) => typeof v === "string" && parseIsoDay(v) !== null, message: "not a day" } },
      part: { type: String, enum: DEED_OFFER_DAY_PARTS, required: true },
    },
    /** PARENT-ONLY: the place. Never projected to a child's or a public page (select: false). */
    where: { type: String, required: true, trim: true, maxlength: DEED_OFFER_WHERE_MAX, select: false },
    /** Optional suggested tip: one of the preset buttons (tips are never required). */
    suggestedTipCents: {
      type: Number,
      validate: { validator: (v: unknown) => v == null || (TIP_PRESETS_CENTS as readonly number[]).includes(v as number), message: "not a preset tip" },
    },
    /** source "public" only; PARENT-ONLY (select: false). */
    requester: {
      type: requesterSchema,
      select: false,
      required: [
        function (this: { source?: string }) {
          return this.source === "public";
        },
        "A public request needs the requester's contact details",
      ],
    },
    /** Language of the person who made it (their transactional emails, H2/H3). */
    locale: { type: String, enum: LOCALES, default: "en" },
    status: { type: String, enum: DEED_OFFER_STATUSES, required: true },
    /** Public requests: when the requester clicked the confirm link. */
    emailConfirmedAt: Date,
    /**
     * Public requests (H3): the requester left the PRE-TICKED news box ticked = the version of the wording they saw
     * (REQUESTER_NEWS_CONSENT_VERSION). Only a RECORD of the tick: nobody is subscribed until the confirm link is
     * clicked (that click proves the address). Missing = unticked.
     */
    newsConsentVersion: { type: String, maxlength: 40 },
    /** The parent's Yes/No. */
    decidedAt: Date,
    decidedByUserId: objectId("User", false),
    /**
     * Good-deed reminders on the phone (docs/plans/deed-reminders.md, owner 2026-12-21), approved offers only. The daily
     * job claims a reminder by a compare-and-set on these three fields BEFORE sending, so two runs can never send the
     * same reminder twice. remindersSent counts the "every 2 days" ones (at most DEED_REMINDERS_MAX); the "last day"
     * one is separate (expiryReminderAt). Missing = none sent yet.
     */
    remindersSent: { type: Number, min: 0, max: 20 },
    lastReminderAt: Date,
    expiryReminderAt: Date,
    /** "done": the Deed the parent recorded from this offer (H4, linkOfferToDeed). */
    deedId: objectId("Deed", false),
    /** Open offers stop here (30 days after their day, or the season close): see offerExpiresAt. */
    expiresAt: { type: Date, required: true },
    /** When it reached a closed status. */
    closedAt: Date,
    /** TTL: closedAt + DEED_OFFER_PURGE_DAYS. Unset while open. */
    purgeAt: Date,
  },
  { timestamps: true, versionKey: false },
);

deedOfferSchema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 }); // privacy: closed offers deleted on time
deedOfferSchema.index({ familyId: 1, status: 1, createdAt: 1 }); // parent queue (oldest first)
deedOfferSchema.index({ kidIds: 1, status: 1, expiresAt: 1 }); // kid board + per-kid daily request count (multikey)
deedOfferSchema.index({ status: 1, expiresAt: 1 }); // daily expiry job
deedOfferSchema.index({ helperId: 1, createdAt: -1 }, { sparse: true }); // helper's daily cap + helper page (H2)
deedOfferSchema.index({ "requester.email": 1, createdAt: -1 }, { sparse: true }); // per-email daily cap (H3)

export type DeedOfferDoc = InferSchemaType<typeof deedOfferSchema>;
export const DeedOffer = (models.DeedOffer ?? model("DeedOffer", deedOfferSchema)) as Model<DeedOfferDoc>;
