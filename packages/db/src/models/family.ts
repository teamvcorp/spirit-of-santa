/**
 * Family = one parent account plus its kids.
 * The parent PIN guards the parent dashboard (item caps, bonus magic, Naughty/Nice vote)
 * from kids using the same signed-in device. It's checked separately from the login session.
 */
// Default import: mongoose is CommonJS, so named runtime imports fail under plain Node ESM.
import mongoose, { type InferSchemaType, type Model } from "mongoose";
const { Schema, model, models } = mongoose;
import { hideFields, objectId } from "./_shared.ts";

const familySchema = new Schema(
  {
    ownerUserId: { ...objectId("User"), unique: true },
    /** PRIVATE (parent's own pages only). Public QR pages never show it (Phase 4 decision). */
    familyName: { type: String, required: true, trim: true, maxlength: 80 },

    /**
     * Delivery address for funded gifts (Phase 6 slice 4b), ENCRYPTED (AES-256-GCM, ADDRESS_ENCRYPTION_KEY,
     * bound to this family's id): @repo/auth/sealed. select: false = never loaded unless a query asks
     * for "+deliveryAddressEnc" on purpose. Deleted once no gift is waiting to be delivered.
     */
    deliveryAddressEnc: { type: String, maxlength: 2000, select: false },
    deliveryAddressUpdatedAt: Date,

    /**
     * "Deliver, then delete" (Phase 8, owner decision 2026-11-07): the parent deleted the account while a paid
     * gift was on its way and chose to receive it. The children and the sign-in are already gone; this record
     * is then cut down to ONLY familyName + the delivery address + the contact below, refused by every family
     * action (ownFamilyId), and deleted by the daily job once the gifts are delivered, at the latest by
     * deletionDeadline (@repo/families/erase).
     */
    deletionRequestedAt: { type: Date, index: { sparse: true } },
    deletionDeadline: Date,
    /** Parent email + language for the delivery email and the final "deleted" email, ENCRYPTED (address key). */
    deletionContactEnc: { type: String, maxlength: 2000, select: false },

    /**
     * GIFT WRAPPING (owner 2026-12-25): the parent's per-FAMILY switch (parent area, behind the PIN). Missing = ON
     * (every family from before the feature, and every new one); only an explicit false is off
     * (@repo/lib/gift-cost familyWrapOn). It decides the wrapping part of every gift that is NOT yet fully funded;
     * a funded gift keeps the choice it was funded with (WishListItem.wrap).
     */
    giftWrap: { type: Boolean },

    /**
     * Parent email notifications (Phase 7). Missing = ON. Bookkeeping so nothing is sent twice:
     * lastDigestAt = news up to here was already emailed; *SentYear = that season's reminder went out.
     */
    notify: {
      magic: Boolean,
      deeds: Boolean,
      reminders: Boolean,
      /** Deed helpers H2: "a good-deed offer/request is waiting for your Yes/No" (missing = ON). */
      requests: Boolean,
      lastDigestAt: Date,
      cutoffSentYear: Number,
      payUpSentYear: Number,
    },
    /** Optional public family alias, shown on QR pages only when showAliasPublicly is set. */
    alias: { type: String, trim: true, maxlength: 80 },
    showAliasPublicly: { type: Boolean, default: false },
    /**
     * Review state of the nickname. Owner 2026-12-09 ("yes parents approve nicknames too"): the PARENT's save is the
     * approval, so a new "pending" nickname is shown at once (with aliasParentOk); "approved" = an admin looked and it's
     * fine; "rejected" = an admin HID it (a real surname, a place, anything unkind). Changing the text sets it back to
     * "pending"; re-saving the same hidden text keeps it "rejected". THE rule: `aliasShown` (@repo/deeds/other-text).
     */
    aliasReview: { type: String, enum: ["pending", "approved", "rejected"] },
    /**
     * true = this nickname text was saved under the parent-approval rule (2026-12-09 on), so "pending" shows at once.
     * ABSENT on nicknames saved before: the parent page then said "Waiting for a quick check by our team before it's
     * shown publicly", so those keep that promise and stay hidden until an admin approves them. Unlike deed QR codes,
     * nicknames don't expire, so the old ones only clear when an admin decides or the parent saves a new text.
     */
    aliasParentOk: { type: Boolean },
    /**
     * Fingerprint (sha256 hex of a normalised form) of the LAST nickname an admin hid, kept once the parent changes or
     * clears that text (review fix 2026-12-10). Without it, "clear, then type the same text again" would count as a
     * new text and go public at once, undoing the admin's Hide. A one-way hash, so the cleared text itself isn't kept.
     * Written only by setFamilyAlias (`aliasUpdate`, @repo/families/settings); deleted with the family.
     */
    aliasHiddenHash: { type: String, match: /^[0-9a-f]{64}$/ },
    /** US ZIP for zip-targeted corporate donations. */
    zip: { type: String, match: /^\d{5}$/ },

    /**
     * Parental consent record (COPPA). Sign-up stores the policy version the parent agreed to;
     * confirming the email sets emailVerifiedAt. Each kid is then registered with a card payment
     * (Phase 4 slice 2) as the stronger, card-based verification. Kept for as long as the family is.
     */
    consent: {
      version: { type: String, maxlength: 40 },
      acceptedAt: Date,
      emailVerifiedAt: Date,
    },

    /** argon2id hash of the 4–6 digit parent PIN. */
    parentPinHash: { type: String, select: false },
    pinFailedCount: { type: Number, default: 0, min: 0, select: false },
    pinLockedUntil: { type: Date, select: false },
  },
  {
    timestamps: true,
    toJSON: hideFields("parentPinHash", "pinFailedCount", "pinLockedUntil"),
  },
);

export type FamilyDoc = InferSchemaType<typeof familySchema>;
export const Family = (models.Family ??
  model("Family", familySchema)) as Model<FamilyDoc>;
