/**
 * Hands out numbered gift refs ("26-0042"). SERVER-ONLY. Format + display rules: @repo/lib/gift-ref (giftRef, the
 * ONE display helper with the old-code fallback). Plan: docs/plans/warehouse-labels.md.
 *
 * WHEN: exactly once, inside the transaction that makes a gift fully funded (engine.ts allocateForKid). That is the
 * moment a gift becomes an order for BOTH kinds of store: a partner store is told to set one aside, and a house-store
 * gift (Snap a Gift) goes on Spirit of Santa's "to buy online" list. It never changes after that.
 *
 * HOW (teaching note): `findOneAndUpdate` + `$inc` on ONE counter document per Christmas is atomic, so two servers
 * funding gifts at the same moment can never get the same number:
 *  - Same counter written by two open transactions → MongoDB lets the first one keep it; the second gets a "write
 *    conflict", Mongoose's transaction helper retries the whole transaction, and the retry reads the NEW value.
 *  - The `$inc` is part of the caller's transaction (we pass its session): if that transaction aborts (a card
 *    declined, a conflict), the `$inc` is undone too, so failures leave no gaps and no number is used twice.
 *  - `upsert: true` creates the year's counter on its first gift. Two FIRST gifts of a new year racing to create it
 *    can make one of them fail with a duplicate-key error (not retried automatically): we make sure the document
 *    exists OUTSIDE the transaction first (ensureCounter), the same pattern as @repo/db ensureLock.
 */
import "server-only";
import { Counter, type DbSession } from "@repo/db";
import { formatGiftRef, giftRefCounterKey } from "@repo/lib/gift-ref";

/** Counters known to exist in this server process (skip the extra round trip after the first gift of a year). */
const ensured = new Set<string>();

/**
 * Create the counter document if it is missing, OUTSIDE any transaction (no session on purpose). `$setOnInsert`
 * changes nothing when it already exists. A racer creating it at the same moment = duplicate key = fine.
 */
async function ensureCounter(key: string): Promise<void> {
  if (ensured.has(key)) return;
  await Counter.updateOne({ _id: key }, { $setOnInsert: { seq: 0 } }, { upsert: true }).catch((err: unknown) => {
    if ((err as { code?: number }).code !== 11000) throw err;
  });
  ensured.add(key);
}

/**
 * The next ref for a gift of `seasonYear` (the GIFT's season, not today's), inside `session`'s transaction.
 * Callers store it on the WishListItem in the same transaction and never overwrite an existing one.
 */
export async function nextGiftRef(seasonYear: number, session: DbSession): Promise<string> {
  const key = giftRefCounterKey(seasonYear);
  await ensureCounter(key);
  const doc = await Counter.findOneAndUpdate(
    { _id: key },
    { $inc: { seq: 1 } },
    // upsert stays as a second safety net (e.g. someone deleted the counter while this process had it cached).
    { upsert: true, returnDocument: "after", session },
  ).lean<{ seq: number }>();
  if (!doc || !Number.isSafeInteger(doc.seq) || doc.seq < 1) throw new Error("gift ref counter returned no number");
  return formatGiftRef(seasonYear, doc.seq);
}
