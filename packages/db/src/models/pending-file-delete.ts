/**
 * PendingFileDelete = a stored picture file (Vercel Blob) that MUST be deleted but whose database record is already
 * gone (Snap a Gift S7 review). SERVER-ONLY. Written by the erase (@repo/families/erase) INSIDE the same transaction that
 * deletes a child's unused private gift items; read and cleared by @repo/families/photo-gift-cleanup.
 *
 * Why it exists (teaching note): a file delete is a network call, so it can never be part of a database transaction.
 * Erase deletes the item rows in its transaction (COPPA: the child's data goes at once) and only then tries the files.
 * Before this collection, a failed or slow Blob call at that moment left a file that NOTHING pointed at, so no job could
 * ever find it again (a privacy leak). Now the "please delete this file" note is written atomically WITH the item
 * deletion: if the transaction commits, the note exists; it is removed only once the file delete succeeded (or another
 * item still shows the file and owns its clean-up). The daily job retries every note until then, loudly.
 *
 * `_id` = the deleted ITEM's id (audits name the item, as every other clean-up audit does). Holds no personal data:
 * a Blob pathname (items/<storeId>/<uuid>.<ext>), the store folder owner, and the erased child's id (an id of a deleted
 * record; used only to scope test runs) until the file is gone.
 */
// Default import: mongoose is CommonJS, so named runtime imports fail under plain Node ESM.
import mongoose, { type InferSchemaType, type Model } from "mongoose";
const { Schema, model, models } = mongoose;
import { objectId } from "./_shared.ts";

export const PENDING_FILE_FOLDERS = ["items"] as const;

const pendingFileDeleteSchema = new Schema(
  {
    _id: { type: Schema.Types.ObjectId, required: true },
    pathname: { type: String, required: true, trim: true, maxlength: 300 },
    folder: { type: String, enum: PENDING_FILE_FOLDERS, required: true },
    /** The folder owner (items/<ownerId>/…): the store the item belonged to. The delete refuses any other folder. */
    ownerId: objectId("Store"),
    kidId: objectId("Kid", false),
    /** Failed delete attempts so far (shown in the cron result; never stops retrying). */
    attempts: { type: Number, default: 0, min: 0 },
    lastTriedAt: Date,
  },
  { timestamps: true, versionKey: false },
);

pendingFileDeleteSchema.index({ createdAt: 1 }); // the daily job works oldest first
pendingFileDeleteSchema.index({ kidId: 1 }, { partialFilterExpression: { kidId: { $exists: true } } }); // scoped test runs

export type PendingFileDeleteDoc = InferSchemaType<typeof pendingFileDeleteSchema>;
export const PendingFileDelete = (models.PendingFileDelete ?? model("PendingFileDelete", pendingFileDeleteSchema)) as Model<PendingFileDeleteDoc>;
