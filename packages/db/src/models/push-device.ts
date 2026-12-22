/**
 * PushDevice = one phone/tablet where a PARENT turned on good-deed reminders (docs/plans/deed-reminders.md, owner
 * 2026-12-21). Written ONLY by @repo/deeds/push-devices (save / remove / delivery bookkeeping) and the erase code in
 * @repo/families/erase (child or family deleted).
 *
 *  - `kidIds` = the children the parent ticked FOR THIS DEVICE (a child's own tablet = only that child). Notifications
 *    for a child go only to devices that list that child.
 *  - `endpoint` = the push service URL the browser gave us (Apple/Google/Mozilla/Microsoft; host allow-list checked
 *    before saving AND before every send: @repo/push/hosts). Unique: one row per browser subscription.
 *  - `keys` (p256dh + auth) are what we encrypt each message with. `select: false`: only the sending code asks for them
 *    by name ("+keys"), so a list page or an export can never load them by accident.
 *  - `kind` = iPhone / iPad / Android / computer / other (an enum chosen by the page's own code, shown translated).
 *  - `failCount` = the number of DIFFERENT Central days with a failed delivery since the last success (`lastFailDay` =
 *    the last such day, so a day counts once however many pushes failed). PUSH_FAIL_LIMIT days → the row is deleted.
 *    A success resets both. 404/410 (the push service says the subscription is gone) = deleted at once. Problems on
 *    OUR side (401/403, a request we built wrong) are never counted: they would otherwise delete every working phone.
 * Nothing here is shown on the lock screen except what @repo/deeds builds from the child's DISPLAY name.
 */
// Default import: mongoose is CommonJS, so named runtime imports fail under plain Node ESM.
import mongoose, { type InferSchemaType, type Model } from "mongoose";
const { Schema, model, models } = mongoose;
import { MAX_KIDS_PER_FAMILY } from "@repo/lib/limits";
import { PUSH_DEVICE_KINDS } from "@repo/lib/reminders";
import { LOCALES, objectId } from "./_shared.ts";

export { PUSH_DEVICE_KINDS };

const B64U = /^[A-Za-z0-9_-]+$/;

const pushDeviceSchema = new Schema(
  {
    familyId: objectId("Family"),
    kidIds: {
      type: [{ type: Schema.Types.ObjectId, ref: "Kid" }],
      required: true,
      validate: { validator: (v: unknown[]) => v.length >= 1 && v.length <= MAX_KIDS_PER_FAMILY, message: "1 to MAX_KIDS_PER_FAMILY children" },
    },
    endpoint: { type: String, required: true, maxlength: 1024, match: /^https?:\/\// },
    keys: {
      type: new Schema(
        {
          p256dh: { type: String, required: true, minlength: 87, maxlength: 87, match: B64U },
          auth: { type: String, required: true, minlength: 22, maxlength: 22, match: B64U },
        },
        { _id: false },
      ),
      required: true,
      select: false,
    },
    kind: { type: String, enum: PUSH_DEVICE_KINDS, required: true },
    /** Language of the words on this device's notifications (the page's language when it was turned on). */
    locale: { type: String, enum: LOCALES, default: "en" },
    /** The parent who turned it on (audit). */
    createdByUserId: objectId("User", false),
    lastSentAt: Date,
    failCount: { type: Number, default: 0, min: 0 },
    lastFailDay: { type: String, match: /^\d{4}-\d{2}-\d{2}$/ },
  },
  { timestamps: true, versionKey: false },
);

pushDeviceSchema.index({ endpoint: 1 }, { unique: true }); // one row per browser subscription
pushDeviceSchema.index({ familyId: 1, createdAt: 1 }); // the parent's list + per-family cap + family erase
pushDeviceSchema.index({ kidIds: 1 }); // "devices for this child" (notifications, child erase)

export type PushDeviceDoc = InferSchemaType<typeof pushDeviceSchema>;
export const PushDevice = (models.PushDevice ?? model("PushDevice", pushDeviceSchema)) as Model<PushDeviceDoc>;
