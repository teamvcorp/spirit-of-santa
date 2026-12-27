/**
 * Browser extension linking (docs/plans/browser-extension.md §3-4): two small collections.
 *
 *  ExtensionLinkCode = the one-time code a PARENT makes behind the PIN and types into the extension.
 *  ExtensionDevice   = one browser linked with such a code.
 *
 * SECURITY, and why it is built this way:
 *  - The extension makes a key pair inside the browser. We store only the PUBLIC key; the private one can sign but
 *    can't be read out. So neither our database nor the browser's files hold a password-like secret worth stealing.
 *  - To work, the extension signs a one-time challenge and gets a token for a few minutes. Both are stored here only as
 *    hashes, on this row: deleting the row (Unlink) or setting `revokedAt` ends access at the next request.
 *  - A token can list the linked children's display names and create requests. Nothing else accepts it.
 *  - Hash fields are `select: false`: a list page or an export can't load them by accident.
 *  - `lastUsedOn` is a DAY, not a time: enough for "last used", and no diary of when a child was online.
 */
// Default import: mongoose is CommonJS, so named runtime imports fail under plain Node ESM.
import mongoose, { type InferSchemaType, type Model } from "mongoose";
const { Schema, model, models } = mongoose;
import { MAX_KIDS_PER_FAMILY } from "@repo/lib/limits";
import { EXTENSION_DEVICE_LABELS } from "@repo/lib/page-requests";
import { objectId } from "./_shared.ts";

export { EXTENSION_DEVICE_LABELS };

const SHA256_HEX = /^[a-f0-9]{64}$/;
const secretHash = { type: String, match: SHA256_HEX, select: false } as const;

/** The children this browser may ask for (picked by the parent). */
const kidIdsField = {
  type: [{ type: Schema.Types.ObjectId, ref: "Kid" }],
  required: true,
  validate: { validator: (v: unknown[]) => v.length >= 1 && v.length <= MAX_KIDS_PER_FAMILY, message: "1 to MAX_KIDS_PER_FAMILY children" },
};

const extensionLinkCodeSchema = new Schema(
  {
    familyId: objectId("Family"),
    createdByUserId: objectId("User"),
    kidIds: kidIdsField,
    label: { type: String, enum: EXTENSION_DEVICE_LABELS, required: true },
    /**
     * HMAC of the code with a server key, never a plain hash: 8 characters could be guessed offline from a plain hash
     * if the database ever leaked.
     */
    codeHash: { type: String, required: true, match: SHA256_HEX, select: false },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
);
// A used code's row is deleted in the linking transaction, so "exists" = "not used yet".
extensionLinkCodeSchema.index({ codeHash: 1 }, { unique: true });
extensionLinkCodeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
extensionLinkCodeSchema.index({ familyId: 1 });

const extensionDeviceSchema = new Schema(
  {
    familyId: objectId("Family"),
    linkedByUserId: objectId("User"),
    kidIds: kidIdsField,
    label: { type: String, enum: EXTENSION_DEVICE_LABELS, required: true },
    /** P-256 public key: x and y, 32 bytes each, base64url. */
    publicKey: {
      type: new Schema(
        {
          x: { type: String, required: true, match: /^[A-Za-z0-9_-]{43}$/ },
          y: { type: String, required: true, match: /^[A-Za-z0-9_-]{43}$/ },
        },
        { _id: false },
      ),
      required: true,
    },
    challengeHash: secretHash,
    challengeExpiresAt: Date,
    tokenHash: secretHash,
    tokenExpiresAt: Date,
    lastUsedOn: { type: String, match: /^\d{4}-\d{2}-\d{2}$/ },
    /** A day's start, never a time of use. Moved forward on use; EXTENSION_DEVICE_IDLE_DAYS without use → deleted (TTL). */
    expiresAt: { type: Date, required: true },
    revokedAt: Date,
  },
  // No updatedAt: it would be the exact time of last use.
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
);
extensionDeviceSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
extensionDeviceSchema.index({ familyId: 1, createdAt: 1 }); // the parent's list, per-family cap, erase
extensionDeviceSchema.index({ tokenHash: 1 }, { unique: true, partialFilterExpression: { tokenHash: { $type: "string" } } }); // token lookup

export type ExtensionLinkCodeDoc = InferSchemaType<typeof extensionLinkCodeSchema>;
export const ExtensionLinkCode = (models.ExtensionLinkCode ?? model("ExtensionLinkCode", extensionLinkCodeSchema)) as Model<ExtensionLinkCodeDoc>;

export type ExtensionDeviceDoc = InferSchemaType<typeof extensionDeviceSchema>;
export const ExtensionDevice = (models.ExtensionDevice ?? model("ExtensionDevice", extensionDeviceSchema)) as Model<ExtensionDeviceDoc>;
