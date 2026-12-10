/**
 * FamilyHelper = a trusted adult (grandparent, neighbor, coach) a parent invited to POST good deeds for the family's
 * children (docs/plans/deed-helpers.md, owner 2026-12-09). No account and no password: the helper uses a personal
 * link (H2: HMAC of "helper|id|linkVersion", like the donation link). The parent can switch a helper off at any time.
 *
 *  - invited: the invite email went out (ActionToken "invite_helper", H2); nothing can be posted yet.
 *  - active:  the helper accepted with a button press (never by just opening the link: email scanners pre-fetch links).
 *  - off:     the parent switched them off. `linkVersion` goes up at the same time, so every old link dies at once.
 *
 * `kidIds` = which of the family's children this helper may post for (chosen by the parent). The helper sees those
 * children's DISPLAY names only. `displayName` is what the parent typed ("Grandma Rose"); the children see it as
 * "from Grandma Rose". At most MAX_HELPERS_PER_FAMILY per family (engine rule, H2).
 */
// Default import: mongoose is CommonJS, so named runtime imports fail under plain Node ESM.
import mongoose, { type InferSchemaType, type Model } from "mongoose";
const { Schema, model, models } = mongoose;
import { FAMILY_HELPER_STATUSES } from "@repo/lib/deed-offers";
import { HELPER_NAME_MAX, MAX_KIDS_PER_FAMILY } from "@repo/lib/limits";
import { objectId } from "./_shared.ts";

export { FAMILY_HELPER_STATUSES };

const familyHelperSchema = new Schema(
  {
    familyId: objectId("Family"),
    displayName: { type: String, required: true, trim: true, maxlength: HELPER_NAME_MAX },
    /** Where the invite (and later transactional emails) go. Lower-cased so one person is one helper per family. */
    email: { type: String, required: true, lowercase: true, trim: true, maxlength: 254 },
    status: { type: String, enum: FAMILY_HELPER_STATUSES, default: "invited", required: true },
    /** Part of the personal link's HMAC: +1 on "switch off" (and on any re-issue) kills every older link. */
    linkVersion: { type: Number, default: 1, min: 1, validate: { validator: Number.isSafeInteger, message: "integer" } },
    kidIds: {
      type: [{ type: Schema.Types.ObjectId, ref: "Kid" }],
      default: [],
      validate: { validator: (v: unknown[]) => v.length <= MAX_KIDS_PER_FAMILY, message: "too many children" },
    },
    invitedByUserId: objectId("User", false),
    acceptedAt: Date,
    offAt: Date,
  },
  { timestamps: true, versionKey: false },
);

// One person = one helper per family (re-inviting reuses the row, H2). Also the parent's helper list.
familyHelperSchema.index({ familyId: 1, email: 1 }, { unique: true });
familyHelperSchema.index({ familyId: 1, status: 1 });

export type FamilyHelperDoc = InferSchemaType<typeof familyHelperSchema>;
export const FamilyHelper = (models.FamilyHelper ?? model("FamilyHelper", familyHelperSchema)) as Model<FamilyHelperDoc>;
