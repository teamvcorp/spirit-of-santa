/**
 * DB test for numbered gift refs (owner 2026-12-15, docs/plans/warehouse-labels.md): the per-Christmas counter is
 * UNIQUE under concurrent assignment, against the real MongoDB (transactions, write conflicts, retries). No server.
 *
 *   node --conditions=react-server --env-file=apps/admin/.env.local scripts/e2e/gift-ref-counter.ts
 *
 *  A. 25 parallel transactions on a brand-new counter (first-use race: the counter document doesn't exist yet) →
 *     25 different refs, exactly 1..25.
 *  B. A transaction that takes a number and then ABORTS leaves no gap (its +1 rolls back).
 *  C. The real path: 6 kids' gifts become fully funded at the same moment (allocateForKid in 6 parallel transactions)
 *     → 6 different consecutive refs of the gift's season; a second allocation never changes a ref.
 * A/B use a TEST-ONLY counter (season 2099, deleted before and after). C uses this season's real counter on *_dev
 * (numbers are never reused, so the run just advances it). Season must be open or frozen (funding allowed).
 * *_dev database only. Removes everything it created.
 */
import { randomBytes } from "node:crypto";
import mongooseLib from "mongoose";
import { connectDb, Counter, Item, Kid, Transaction, trusted, WishListItem, withTransaction } from "@repo/db";
import { GIFT_REF_RE, giftRefCounterKey } from "@repo/lib/gift-ref";
import { getSeasonState } from "@repo/stores/season";
import { allocateForKid } from "@repo/wishlists/engine";
import { nextGiftRef } from "@repo/wishlists/gift-ref";
import { makeChecks } from "./lib.ts";

const { check, report } = makeChecks();
const tag = randomBytes(4).toString("hex");
const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
const season = await getSeasonState();
if (season.phase !== "open" && season.phase !== "frozen") throw new Error(`refusing: gifts can't be funded now (phase ${season.phase})`);
// autoIndex is off outside `next dev`: build the declared indexes (incl. the unique partial one on `ref`) on *_dev.
await WishListItem.createIndexes();
const TEST_YEAR = 2099;
const testKey = giftRefCounterKey(TEST_YEAR);
const oid = () => new mongooseLib.Types.ObjectId();
const kidIds: mongooseLib.Types.ObjectId[] = [];
const itemIds: mongooseLib.Types.ObjectId[] = [];

try {
  await Counter.deleteOne({ _id: testKey });

  // A. First-use race: nobody created the 2099 counter yet; 25 transactions ask at once.
  const N = 25;
  const refs = await Promise.all(Array.from({ length: N }, () => withTransaction((s) => nextGiftRef(TEST_YEAR, s))));
  const nums = refs.map((r) => Number(r.split("-")[1])).sort((a, b) => a - b);
  check(`A: ${N} parallel transactions → ${N} DIFFERENT refs`, new Set(refs).size === N, refs.slice(0, 5).join(","));
  check("A: exactly 1..N, no gaps, format 99-NNNN", nums.every((n, i) => n === i + 1) && refs.every((r) => /^99-\d{4}$/.test(r)), nums.join(","));
  check("A: counter document holds N", (await Counter.findById(testKey).lean())?.seq === N);

  // B. A transaction that takes a number then aborts: the number is NOT used up.
  await withTransaction(async (s) => {
    await nextGiftRef(TEST_YEAR, s);
    throw new Error("abort on purpose");
  }).catch(() => undefined);
  const after = await withTransaction((s) => nextGiftRef(TEST_YEAR, s));
  check("B: an aborted transaction leaves no gap (next is N+1)", after === `99-${String(N + 1).padStart(4, "0")}`, after);

  // C. Real path: 6 kids, one gift each, all funded at the same moment.
  const K = 6;
  const year = season.year;
  const storeId = oid();
  const wishIds: string[] = [];
  for (let i = 0; i < K; i++) {
    const familyId = oid();
    const kid = await Kid.create({ familyId, firstName: `Ref${tag}${i}`, birthYear: 2017, displayName: "R.", availableCentipoints: 500, registration: { status: "registered", registeredAt: new Date(), method: "card" } });
    kidIds.push(kid._id);
    const itemId = oid();
    await Item.collection.insertOne({ _id: itemId, storeId, seasonYear: year, name: `Ref item ${tag} ${i}`, priceCents: 500, inventory: 1, status: "active", createdAt: new Date(), updatedAt: new Date() });
    itemIds.push(itemId);
    const w = await WishListItem.create({ kidId: kid._id, familyId, itemId, storeId, seasonYear: year, costCentipoints: 500 });
    wishIds.push(String(w._id));
  }
  const before = (await Counter.findById(giftRefCounterKey(year)).lean())?.seq ?? 0;
  await Promise.all(kidIds.map((k) => withTransaction((s) => allocateForKid(String(k), s))));
  const gifts = await WishListItem.find({ _id: trusted({ $in: wishIds }) }).select("status ref").lean<{ status: string; ref?: string }[]>();
  const realRefs = gifts.map((g) => g.ref ?? "");
  const realNums = realRefs.map((r) => Number(r.split("-")[1])).sort((a, b) => a - b);
  const yy = String(year % 100).padStart(2, "0");
  check(`C: ${K} gifts funded at once are all fully funded with a ref`, gifts.length === K && gifts.every((g) => g.status === "fully_funded" && GIFT_REF_RE.test(g.ref ?? "")), JSON.stringify(gifts.map((g) => [g.status, g.ref])));
  check(`C: ${K} DIFFERENT refs of the gift's season (${yy}-)`, new Set(realRefs).size === K && realRefs.every((r) => r.startsWith(`${yy}-`)));
  check("C: consecutive numbers right after the counter's old value (no gaps from retried conflicts)", realNums.every((n, i) => n === before + i + 1), `${before} → ${realNums.join(",")}`);

  // Never reassigned: another allocation (more points, nothing to fund) leaves every ref alone.
  await Kid.updateMany({ _id: trusted({ $in: kidIds }) }, { $inc: { availableCentipoints: 100 } });
  await Promise.all(kidIds.map((k) => withTransaction((s) => allocateForKid(String(k), s))));
  const again = await WishListItem.find({ _id: trusted({ $in: wishIds }) }).select("ref").lean<{ ref?: string }[]>();
  check("C: a later allocation never changes a ref", JSON.stringify(again.map((g) => g.ref).sort()) === JSON.stringify([...realRefs].sort()));

  // Safety net: the database itself refuses a second gift with the same ref (unique partial index).
  const dup = await WishListItem.updateOne({ _id: wishIds[1] }, { $set: { ref: realRefs[0] } }).then(() => "accepted", (e: { code?: number }) => String(e.code));
  check("unique index refuses a duplicate ref (E11000)", dup === "11000", dup);
} finally {
  await Counter.deleteOne({ _id: testKey });
  await WishListItem.deleteMany({ kidId: trusted({ $in: kidIds }) });
  await Transaction.collection.deleteMany({ kidId: { $in: kidIds } }); // raw: the model refuses deletes (append-only ledger)
  await Kid.deleteMany({ _id: trusted({ $in: kidIds }) });
  await Item.deleteMany({ _id: trusted({ $in: itemIds }) });
}
const code = report();
await mongoose.disconnect();
process.exit(code);
