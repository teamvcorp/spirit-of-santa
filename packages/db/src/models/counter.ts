/**
 * Counter = one named, ever-growing number (e.g. "giftRef:2026" = the last gift ref handed out for Christmas 2026).
 *
 * WHY a document and not "count the gifts + 1": two servers funding two gifts at the same moment would both count
 * the same total and hand out the SAME number. `$inc` on ONE document is atomic: MongoDB lets only one write change
 * a document at a time, so every caller gets its own number. Inside a transaction, a second writer gets a write
 * conflict, withTransaction retries it, and it then sees the first one's number (never the same one).
 *
 *   await Counter.findOneAndUpdate({ _id: "giftRef:2026" }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: "after", session })
 *
 * Use packages/wishlists/src/gift-ref.ts (nextGiftRef), never this model directly for gift refs. A counter is NEVER
 * decremented or reset: a number once given stays used (an aborted transaction undoes its own `$inc`, so no gaps
 * come from failures either).
 */
// Default import: mongoose is CommonJS, so named runtime imports fail under plain Node ESM.
import mongoose, { type Model } from "mongoose";
const { Schema, model, models } = mongoose;

const counterSchema = new Schema(
  {
    _id: { type: String, required: true, maxlength: 100 },
    seq: { type: Number, required: true, default: 0, min: 0 },
  },
  { versionKey: false },
);

export type CounterDoc = { _id: string; seq: number };
export const Counter = (models.Counter ?? model("Counter", counterSchema)) as Model<CounterDoc>;
