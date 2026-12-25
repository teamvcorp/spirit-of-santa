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
 *  D. A LOST or STALE counter (review 2026-12-15) never restarts at 0001 and never blocks funding:
 *     D1 refs 99-9999 + 99-10000 exist, counter deleted → next is 99-10001 (seeded from the highest, compared as numbers;
 *        the transaction that finds no counter re-seeds it outside and is retried by the driver);
 *     D2 this season's counter deleted while refs exist → the next funded gift continues after the highest ref;
 *     D3 this season's counter set BACK so its next number is already used → the duplicate is refused by the unique index, the counter re-syncs with
 *        $max, the transaction retries → highest + 1; no duplicate ref anywhere in the season.
 * A/B/D1 use a TEST-ONLY counter (season 2099, deleted before and after). C uses this season's real counter on *_dev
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
import { makeChecks, noGiftWrap } from "./lib.ts";

const { check, report } = makeChecks();
const tag = randomBytes(4).toString("hex");
const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
// Gift wrapping fee off for this run (its amounts are plain prices); put back last in `finally`. See lib.ts.
const restoreGiftWrap = await noGiftWrap();
const season = await getSeasonState();
if (season.phase !== "open" && season.phase !== "frozen") throw new Error(`refusing: gifts can't be funded now (phase ${season.phase})`);
// autoIndex is off outside `next dev`: build the declared indexes (incl. the unique partial one on `ref`) on *_dev.
await WishListItem.createIndexes();
const TEST_YEAR = 2099;
const testKey = giftRefCounterKey(TEST_YEAR);
const oid = () => new mongooseLib.Types.ObjectId();
const kidIds: mongooseLib.Types.ObjectId[] = [];
const itemIds: mongooseLib.Types.ObjectId[] = [];
const seeded: mongooseLib.Types.ObjectId[] = []; // raw test-year gifts (D1)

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
  for (let i = 0; i < K; i++) await mkKidGift(i);
  async function mkKidGift(i: number): Promise<{ kidId: string; wishId: string }> {
    const familyId = oid();
    const kid = await Kid.create({ familyId, firstName: `Ref${tag}${i}`, birthYear: 2017, displayName: "R.", availableCentipoints: 500, registration: { status: "registered", registeredAt: new Date(), method: "card" } });
    kidIds.push(kid._id);
    const itemId = oid();
    await Item.collection.insertOne({ _id: itemId, storeId, seasonYear: year, name: `Ref item ${tag} ${i}`, priceCents: 500, inventory: 1, status: "active", createdAt: new Date(), updatedAt: new Date() });
    itemIds.push(itemId);
    const w = await WishListItem.create({ kidId: kid._id, familyId, itemId, storeId, seasonYear: year, costCentipoints: 500 });
    wishIds.push(String(w._id));
    return { kidId: String(kid._id), wishId: String(w._id) };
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

  // D1. Numeric seeding on the test counter: 99-9999 and 99-10000 exist, the counter is deleted under a warm cache.
  for (const ref of ["99-9999", "99-10000"]) {
    const _id = oid();
    await WishListItem.collection.insertOne({ _id, kidId: oid(), familyId: oid(), itemId: oid(), storeId, seasonYear: TEST_YEAR, costCentipoints: 1, fundedCentipoints: 1, status: "fully_funded", ref, createdAt: new Date(), updatedAt: new Date() });
    seeded.push(_id);
  }
  await Counter.deleteOne({ _id: testKey });
  const d1 = await withTransaction((s) => nextGiftRef(TEST_YEAR, s));
  check("D1: counter lost → seeded from the highest ref AS A NUMBER (99-10000 > 99-9999) → 99-10001, not 99-0001", d1 === "99-10001", d1);

  // D2 / D3 on this season's real counter.
  const prefix = `${yy}-`;
  const highest = async () => Math.max(0, ...(await WishListItem.find({ seasonYear: year, ref: trusted({ $regex: `^${prefix}` }) }).select("ref").lean<{ ref: string }[]>()).map((g) => Number(g.ref.split("-")[1])));
  const noDuplicates = async () => (await WishListItem.aggregate([{ $match: { seasonYear: year, ref: { $type: "string" } } }, { $group: { _id: "$ref", n: { $sum: 1 } } }, { $match: { n: { $gt: 1 } } }])).length === 0;
  const fundNew = async (i: number) => {
    const g = await mkKidGift(i);
    await withTransaction((s) => allocateForKid(g.kidId, s));
    return (await WishListItem.findById(g.wishId).select("ref status").lean<{ ref?: string; status: string }>()) ?? { status: "" };
  };
  const h2 = await highest();
  await Counter.deleteOne({ _id: giftRefCounterKey(year) });
  const d2 = await fundNew(100);
  check("D2: season counter deleted while refs exist → funding still works, next ref = highest + 1 (not 0001)", d2.status === "fully_funded" && d2.ref === `${prefix}${String(h2 + 1).padStart(4, "0")}`, `${h2} → ${d2.ref}`);
  const h3 = await highest();
  // Restored from an old backup, say: the next number it hands out (= highest) is ALREADY on a gift.
  await Counter.updateOne({ _id: giftRefCounterKey(year) }, { $set: { seq: h3 - 1 } });
  const d3 = await fundNew(101);
  check("D3: counter set back (next number already used) → duplicate refused, counter re-synced, retried → highest + 1", d3.status === "fully_funded" && d3.ref === `${prefix}${String(h3 + 1).padStart(4, "0")}`, `${h3} → ${d3.ref}`);
  check("D3: counter caught up (never left behind)", ((await Counter.findById(giftRefCounterKey(year)).lean())?.seq ?? 0) >= h3 + 1);
  check("D: no duplicate ref anywhere in the season", await noDuplicates());
} finally {
  await Counter.deleteOne({ _id: testKey });
  await WishListItem.deleteMany({ kidId: trusted({ $in: kidIds }) });
  await WishListItem.collection.deleteMany({ _id: { $in: seeded } });
  await Transaction.collection.deleteMany({ kidId: { $in: kidIds } }); // raw: the model refuses deletes (append-only ledger)
  await Kid.deleteMany({ _id: trusted({ $in: kidIds }) });
  await Item.deleteMany({ _id: trusted({ $in: itemIds }) });
}
const code = report();
await restoreGiftWrap();
await mongoose.disconnect();
process.exit(code);
