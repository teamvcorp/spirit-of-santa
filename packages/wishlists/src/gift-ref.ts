/**
 * Hands out numbered gift refs ("26-0042"). SERVER-ONLY. Format + display rules: @repo/lib/gift-ref (giftRef, the
 * ONE display helper with the old-code fallback). Plan: docs/plans/warehouse-labels.md.
 *
 * WHEN: exactly once, inside the transaction that makes a gift fully funded (engine.ts allocateForKid →
 * assignGiftRef). That is the moment a gift becomes an order for BOTH kinds of store: a partner store is told to set
 * one aside, and a house-store gift (Snap a Gift) goes on Spirit of Santa's "to buy online" list. Never changed after.
 *
 * HOW (teaching note): `findOneAndUpdate` + `$inc` on ONE counter document per Christmas is atomic, so two servers
 * funding gifts at the same moment can never get the same number:
 *  - Same counter written by two open transactions → MongoDB lets the first one keep it; the second gets a "write
 *    conflict", the transaction helper retries the whole transaction, and the retry reads the NEW value.
 *  - The `$inc` is part of the caller's transaction (we pass its session): if that transaction aborts, the `$inc` is
 *    undone too, so failures leave no gaps and no number is used twice.
 *
 * A LOST OR STALE COUNTER (review 2026-12-15) must never restart at 0001 (duplicate labels) nor block funding:
 *  - The counter is created / repaired ONLY outside the transaction, by `syncCounter`: it SEEDS it from the highest
 *    ref already used that season (compared as NUMBERS: 26-10000 > 26-9999), with `$max` so a counter that is behind
 *    catches up and one that is ahead never goes back.
 *  - Inside the transaction we never upsert. If the counter is missing there (deleted, or created after this
 *    transaction's snapshot began, e.g. the first gift of a new Christmas), we repair it outside, then throw
 *    `TransactionRetry` (@repo/db): the driver re-runs the whole transaction with a fresh snapshot that sees it.
 *  - If the ref write still hits the unique index (E11000: the counter was restored to an older value), we re-sync
 *    with `$max` the same way and retry. Why retry instead of just failing: the caller is a payment webhook, a parent's
 *    tap or the daily sweep; one retry inside the same call fixes it for good, and if it never clears the driver gives
 *    up after 120 s and the error (named TransactionRetry, reason text) reaches the caller and the logs.
 */
import "server-only";
import { Counter, TransactionRetry, WishListItem, type DbSession } from "@repo/db";
import { formatGiftRef, giftRefCounterKey } from "@repo/lib/gift-ref";

/** Counters known to exist in this server process (skip the extra round trips after the first gift of a year). */
const synced = new Set<string>();

/** The highest ref NUMBER already stored for this season (0 if none). Numeric, so "26-10000" beats "26-9999". */
export async function highestGiftRefNumber(seasonYear: number): Promise<number> {
  const prefix = formatGiftRef(seasonYear, 1).slice(0, 3); // "26-"
  // Aggregation: an anchored prefix regex can use the `ref` index; the number part is compared as an integer.
  const [row] = await WishListItem.aggregate<{ max: number | null }>([
    { $match: { seasonYear, ref: { $regex: `^${prefix}\\d{4,}$` } } },
    { $group: { _id: null, max: { $max: { $toLong: { $substrCP: ["$ref", 3, 30] } } } } },
  ]);
  return Number(row?.max ?? 0);
}

/**
 * Create or catch up the season's counter OUTSIDE any transaction (no session on purpose): seq = max(seq, highest
 * ref used). A racer creating it at the same moment = duplicate key on the upsert → run the `$max` once more.
 */
export async function syncCounter(seasonYear: number): Promise<void> {
  const key = giftRefCounterKey(seasonYear);
  const highest = await highestGiftRefNumber(seasonYear);
  const bump = () => Counter.updateOne({ _id: key }, { $max: { seq: highest } }, { upsert: true, setDefaultsOnInsert: false });
  await bump().catch((err: unknown) => {
    if ((err as { code?: number }).code !== 11000) throw err;
    return bump();
  });
  synced.add(key);
}

/**
 * The next ref for a gift of `seasonYear` (the GIFT's season, not today's), inside `session`'s transaction.
 * Prefer assignGiftRef (which also stores it); exported for the DB test.
 */
export async function nextGiftRef(seasonYear: number, session: DbSession): Promise<string> {
  const key = giftRefCounterKey(seasonYear);
  if (!synced.has(key)) await syncCounter(seasonYear);
  const doc = await Counter.findOneAndUpdate({ _id: key }, { $inc: { seq: 1 } }, { returnDocument: "after", session }).lean<{ seq: number }>();
  if (!doc) {
    // Missing for THIS transaction: deleted since we cached it, or created after our snapshot. Repair outside (from
    // the highest ref used, never from 0) and run the transaction again. Logged: a deleted counter is worth knowing.
    synced.delete(key);
    await syncCounter(seasonYear);
    console.error("[gift-ref] counter not visible in the transaction; re-seeded from the highest ref, retrying:", key);
    throw new TransactionRetry("gift ref counter missing (re-seeded)");
  }
  if (!Number.isSafeInteger(doc.seq) || doc.seq < 1) throw new Error("gift ref counter returned no number");
  return formatGiftRef(seasonYear, doc.seq);
}

/**
 * Give a just-funded gift its ref, inside the funding transaction. `ref: null` in the filter = only while it has none
 * (also matches a missing field), so a ref is never overwritten; already set → throw (aborts: the +1 is undone).
 * E11000 = the number is already on another gift (counter behind) → re-sync outside + retry the transaction.
 */
export async function assignGiftRef(wishId: string, seasonYear: number, session: DbSession): Promise<string> {
  const ref = await nextGiftRef(seasonYear, session);
  let modified: number;
  try {
    modified = (await WishListItem.updateOne({ _id: wishId, ref: null }, { $set: { ref } }, { session, runValidators: true })).modifiedCount;
  } catch (err) {
    if ((err as { code?: number }).code !== 11000) throw err;
    synced.delete(giftRefCounterKey(seasonYear));
    await syncCounter(seasonYear);
    console.error("[gift-ref] counter was behind (duplicate ref refused by the index); re-synced, retrying:", giftRefCounterKey(seasonYear));
    throw new TransactionRetry("gift ref already used (counter re-synced)");
  }
  if (modified !== 1) throw new Error("gift ref already set during allocation");
  return ref;
}
