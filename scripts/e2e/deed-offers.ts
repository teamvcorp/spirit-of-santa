/**
 * E2E for deed helpers H1 (docs/plans/deed-helpers.md): the offer engine against the DEV database. Service level: no
 * browser and no dev server (the engine is called directly, as the H2/H3 pages and the /parent action will).
 *
 *   node --conditions=react-server --env-file=apps/family/.env.local scripts/e2e/deed-offers.ts
 *
 * Covers: helper offer → parent queue (place + who, parent only) → Yes / No (double click, another family, wrong
 * status all refused) → kid board (approved only, NEVER the place or a requester's contact) → public request
 * (unconfirmed, hidden from the parent until the email is confirmed) → switched-off helper refused → daily cap →
 * expiry job (+ audit rows for every change) → linkOfferToDeed (approved → done) → purge of past-due closed rows.
 *
 * Refuses any database whose name doesn't end in _dev. Needs the season open or frozen (creating an offer is allowed
 * then, like recording a deed); if it isn't, the script OPENS it in the dev DB and restores the saved document in
 * `finally`. Removes everything it creates.
 */
import { randomBytes } from "node:crypto";
import mongooseLib from "mongoose";
import { AuditLog, connectDb, DeedOffer, Family, FamilyHelper, Kid, Lock, Season, User, withTransaction } from "@repo/db";
import { donationLink } from "@repo/deeds/donate";
import { confirmRequestEmail, createHelperOffer, createPublicRequest, expireOffers, linkOfferToDeed, listKidBoard, listParentQueue, parentDecideOffer } from "@repo/deeds/offers";
import { DEED_OFFERS_PER_HELPER_PER_DAY } from "@repo/lib/limits";
import { calendarDateIn, getSeasonYear, isoDay } from "@repo/lib/season";
import { DAY_MS } from "@repo/lib/time";
import { getSeasonState } from "@repo/stores/season";
import { makeChecks } from "./lib.ts";

const { check, report } = makeChecks();
const tag = randomBytes(4).toString("hex");
const year = getSeasonYear(new Date());

const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");

// ── Season: open or frozen is enough; otherwise open it (dev DB only, restored in finally) ───────────────────────────
const savedSeason = await Season.collection.findOne({ year });
let seasonChanged = false;
const restoreSeason = async () => {
  if (!seasonChanged) return;
  await Season.collection.deleteOne({ year });
  if (savedSeason) await Season.collection.insertOne(savedSeason);
};
const phase = (await getSeasonState()).phase;
if (phase !== "open" && phase !== "frozen") {
  const inDays = (d: number) => isoDay(calendarDateIn(new Date(Date.now() + d * DAY_MS)));
  seasonChanged = true;
  await Season.collection.updateOne({ year }, { $set: { year, freezeDate: inDays(5), forceFrozen: false }, $unset: { closeDate: "" } }, { upsert: true });
  if ((await getSeasonState()).phase !== "open") {
    await restoreSeason();
    throw new Error("could not open the season in the dev DB today");
  }
}
const today = isoDay(calendarDateIn(new Date()));
console.log(`season phase: ${(await getSeasonState()).phase}; proposed day: ${today}`);

// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────────────────────────────
const users: mongooseLib.Types.ObjectId[] = [];
const fams: mongooseLib.Types.ObjectId[] = [];
const kids: mongooseLib.Types.ObjectId[] = [];
const helperIds: mongooseLib.Types.ObjectId[] = [];
const registered = { status: "registered", registeredAt: new Date(), method: "card" } as const;

const mkFamily = async (name: string) => {
  const user = await User.create({ email: `e2e-offers-${name}-${tag}@spiritofsanta.test`, passwordHash: "x".repeat(60), role: "parent", status: "active" });
  const family = await Family.create({ ownerUserId: user._id, familyName: `Offers${name}${tag}`, consent: { version: "test", acceptedAt: new Date() } });
  await User.updateOne({ _id: user._id }, { $set: { familyId: family._id } });
  users.push(user._id);
  fams.push(family._id);
  return { familyId: String(family._id), parent: { id: String(user._id), familyId: String(family._id) } };
};
const mkKid = async (familyId: string, name: string) => {
  const k = await Kid.create({ familyId, firstName: name, birthYear: 2017, displayName: `${name[0]}.`, itemCap: 5, registration: registered });
  kids.push(k._id);
  return String(k._id);
};
const mkHelper = async (familyId: string, kidIds: string[], name: string) => {
  const h = await FamilyHelper.create({ familyId, displayName: name, email: `e2e-helper-${name.replace(/\W/g, "")}-${tag}@spiritofsanta.test`, status: "active", kidIds, acceptedAt: new Date() });
  helperIds.push(h._id);
  return { id: String(h._id), familyId, kidIds, linkVersion: 1 };
};

const offerInput = (kidIds: string[], extra: Record<string, unknown> = {}) => ({
  kidIds,
  deed: { other: `Help carry groceries ${tag}` },
  when: { day: today, part: "afternoon" },
  where: `SECRET-PLACE-${tag}`,
  suggestedTipCents: 500,
  ...extra,
});
const audits = async (offerId: string, action: string) => AuditLog.countDocuments({ targetType: "deed_offer", targetId: offerId, action });

try {
  const a = await mkFamily("a");
  const b = await mkFamily("b");
  const kidA1 = await mkKid(a.familyId, "Ava");
  const kidA2 = await mkKid(a.familyId, "Ben");
  const kidB = await mkKid(b.familyId, "Cal");
  const helper = await mkHelper(a.familyId, [kidA1], "Grandma Rose");

  // 1. Helper offers: only allowed kids, only own family, valid input.
  const notAllowed = await createHelperOffer(helper, offerInput([kidA2]));
  check("helper can't post for a child the parent didn't allow", !notAllowed.ok && notAllowed.error === "notFound");
  const otherFamily = await createHelperOffer({ ...helper, kidIds: [kidA1, kidB] }, offerInput([kidB]));
  check("helper can't post for another family's child (even if passed in)", !otherFamily.ok && otherFamily.error === "notFound");
  const badTip = await createHelperOffer(helper, offerInput([kidA1], { suggestedTipCents: 123 }));
  check("a non-preset tip is refused (Zod)", !badTip.ok && badTip.error === "invalid");
  const past = await createHelperOffer(helper, offerInput([kidA1], { when: { day: "2020-01-01", part: "morning" } }));
  check("a day in the past is refused", !past.ok && past.error === "past");

  const o1 = await createHelperOffer(helper, offerInput([kidA1]));
  const o2 = await createHelperOffer(helper, offerInput([kidA1]));
  check("helper offer created (pending_parent)", o1.ok && o2.ok);
  if (!o1.ok || !o2.ok) throw new Error("cannot continue");
  check("create is audited", (await audits(o1.offerId, "deed_offer.create")) === 1);
  const plain = await DeedOffer.findById(o1.offerId).lean<Record<string, unknown>>();
  check("a default query never loads the place (select:false)", plain !== null && !("where" in plain) && plain.status === "pending_parent");

  // 2. Parent queue: own family only, shows place + who.
  const queueA = await listParentQueue(a.parent, "en");
  const row1 = queueA.find((r) => r.id === o1.offerId);
  check("parent queue lists the offer with the place and the helper's name", !!row1 && row1.where === `SECRET-PLACE-${tag}` && row1.from.kind === "helper" && row1.from.name === "Grandma Rose" && row1.kidNames.join() === "Ava");
  check("parent queue shows the suggested tip", row1?.suggestedTipCents === 500);
  check("another family's queue is empty", (await listParentQueue(b.parent, "en")).length === 0);

  // 3. Decide: wrong family, bad answer, yes, double click, no.
  const wrongFam = await parentDecideOffer(b.parent, o1.offerId, "yes");
  check("another family's parent can't decide", !wrongFam.ok && wrongFam.error === "notFound");
  const badAnswer = await parentDecideOffer(a.parent, o1.offerId, "maybe");
  check("an answer other than yes/no is refused", !badAnswer.ok && badAnswer.error === "invalid");
  const [yes, yesAgain] = await Promise.all([parentDecideOffer(a.parent, o1.offerId, "yes"), parentDecideOffer(a.parent, o1.offerId, "yes")]);
  check("two simultaneous Yes clicks: exactly one wins", [yes, yesAgain].filter((r) => r.ok).length === 1);
  const noAfterYes = await parentDecideOffer(a.parent, o1.offerId, "no");
  check("No after Yes is refused (compare-and-set)", !noAfterYes.ok);
  check("decide audited exactly once", (await audits(o1.offerId, "deed_offer.decide")) === 1);
  const no = await parentDecideOffer(a.parent, o2.offerId, "no");
  const declined = await DeedOffer.findById(o2.offerId).lean();
  check("No → declined with closedAt + purgeAt (+90 days)", no.ok && no.outcome === "declined" && declined?.status === "declined" && !!declined.purgeAt && declined.purgeAt.getTime() - declined.closedAt!.getTime() === 90 * DAY_MS);
  check("answered offers leave the parent queue", (await listParentQueue(a.parent, "en")).length === 0);

  // 4. Kid board: approved only, never the place.
  const board = await listKidBoard(a.parent, kidA1, "en");
  check("kid board shows the approved offer (from the helper's name)", board?.length === 1 && board[0]!.id === o1.offerId && board[0]!.from.kind === "helper" && board[0]!.deed === `Help carry groceries ${tag}`);
  check("kid board never carries the place", !JSON.stringify(board).includes("SECRET-PLACE"));
  check("another child's board doesn't show it", (await listKidBoard(a.parent, kidA2, "en"))?.length === 0);
  check("another family can't read this child's board", (await listKidBoard(b.parent, kidA1, "en")) === null);

  // 5. Public request: unconfirmed (hidden) → confirm → queue with contacts → Yes → board says "a neighbor".
  const link = await donationLink(a.parent, kidA2, "http://localhost:3010");
  const kidToken = link ? new URL(link).pathname.split("/").pop() : null;
  const pubInput = { deed: { other: `Shovel snow ${tag}` }, when: { day: today, part: "morning" }, where: `PUBLIC-PLACE-${tag}`, requester: { name: "Pat Neighbor", email: `E2E-Pat-${tag}@SpiritOfSanta.test`, phone: "(555) 234-5678" }, agree: true, adult: true };
  const noTick = await createPublicRequest(kidToken, { ...pubInput, agree: false });
  check("public request without the consent tick is refused", !noTick.ok && noTick.error === "invalid");
  check("public request with a bad link is refused", !(await createPublicRequest("x".repeat(43), pubInput)).ok);
  const pub = await createPublicRequest(kidToken, pubInput);
  check("public request created, email lower-cased for the confirm mail", pub.ok && pub.email === `e2e-pat-${tag}@spiritofsanta.test`);
  if (!pub.ok) throw new Error("cannot continue");
  check("an UNCONFIRMED request is hidden from the parent", (await listParentQueue(a.parent, "en")).length === 0);
  check("confirm with the wrong email is refused", !(await confirmRequestEmail(pub.offerId, "someone@else.test")).ok);
  const conf = await confirmRequestEmail(pub.offerId, pub.email);
  check("confirm → pending_parent (returns the family to notify)", conf.ok && conf.familyId === a.familyId);
  check("confirm twice is refused", !(await confirmRequestEmail(pub.offerId, pub.email)).ok);
  const pubRow = (await listParentQueue(a.parent, "en")).find((r) => r.id === pub.offerId);
  check("parent sees the requester's name, email and phone", pubRow?.from.kind === "public" && pubRow.from.email === pub.email && pubRow.from.phoneE164 === "+15552345678");
  await parentDecideOffer(a.parent, pub.offerId, "yes");
  const board2 = await listKidBoard(a.parent, kidA2, "en");
  const pubText = JSON.stringify(board2);
  check("kid board: a public requester is 'a neighbor', no name/email/phone/place", board2?.length === 1 && board2[0]!.from.kind === "neighbor" && !/Pat|e2e-pat|5552345678|PUBLIC-PLACE/i.test(pubText));

  // 6. linkOfferToDeed (H4 hook): approved → done, only for the right family + child.
  const fakeDeed = new mongooseLib.Types.ObjectId().toString();
  const wrongKid = await withTransaction((s) => linkOfferToDeed(s, o1.offerId, fakeDeed, { familyId: a.familyId, kidId: kidA2, actorUserId: a.parent.id }));
  check("link refused for a child the offer doesn't name", wrongKid === false);
  const linked = await withTransaction((s) => linkOfferToDeed(s, o1.offerId, fakeDeed, { familyId: a.familyId, kidId: kidA1, actorUserId: a.parent.id }));
  const done = await DeedOffer.findById(o1.offerId).lean();
  check("link: approved → done with the deed id + audit", linked && done?.status === "done" && String(done.deedId) === fakeDeed && (await audits(o1.offerId, "deed_offer.done")) === 1);
  check("a done offer leaves the kid board", (await listKidBoard(a.parent, kidA1, "en"))?.length === 0);

  // 7. Switched-off helper and the daily cap.
  await FamilyHelper.updateOne({ _id: helper.id }, { $set: { status: "off", offAt: new Date() }, $inc: { linkVersion: 1 } });
  const off = await createHelperOffer(helper, offerInput([kidA1]));
  check("a switched-off helper (old link version) can't post", !off.ok && off.error === "notFound");
  const busy = await mkHelper(a.familyId, [kidA1, kidA2], "Coach Sam");
  const made: boolean[] = [];
  for (let i = 0; i < DEED_OFFERS_PER_HELPER_PER_DAY + 1; i += 1) made.push((await createHelperOffer(busy, offerInput([kidA1, kidA2]))).ok);
  check(`daily cap: ${DEED_OFFERS_PER_HELPER_PER_DAY} a day, then refused`, made.filter(Boolean).length === DEED_OFFERS_PER_HELPER_PER_DAY && made.at(-1) === false);
  // Review H1: the allowed-children list is re-read INSIDE the transaction. The page resolved the helper with both
  // kids; the parent then took Ben off the list (same link version): posting for Ben must be refused.
  const uncle = await mkHelper(a.familyId, [kidA1, kidA2], "Uncle Lee");
  await FamilyHelper.updateOne({ _id: uncle.id }, { $set: { kidIds: [kidA1] } });
  const staleKid = await createHelperOffer(uncle, offerInput([kidA2]));
  check("a child taken off the helper's list since the page loaded is refused", !staleKid.ok && staleKid.error === "notFound");
  const stillOk = await createHelperOffer(uncle, offerInput([kidA1]));
  check("the helper can still post for a child that is on the list", stillOk.ok);

  // 8. Expiry job: overdue open offers expire (audited), a stale unconfirmed request expires, others untouched.
  const busyOffers = await DeedOffer.find({ helperId: busy.id }).select("_id").lean();
  const overdue = String(busyOffers[0]!._id);
  const fresh = String(busyOffers[1]!._id);
  await DeedOffer.collection.updateOne({ _id: new mongooseLib.Types.ObjectId(overdue) }, { $set: { expiresAt: new Date(Date.now() - 60_000) } });
  const stale = await createPublicRequest(kidToken, { ...pubInput, requester: { ...pubInput.requester, email: `e2e-stale-${tag}@spiritofsanta.test` } });
  if (stale.ok) await DeedOffer.collection.updateOne({ _id: new mongooseLib.Types.ObjectId(stale.offerId) }, { $set: { createdAt: new Date(Date.now() - 49 * 3_600_000) } });
  const approvedBefore = await parentDecideOffer(a.parent, overdue, "yes");
  check("an overdue offer can't be approved", !approvedBefore.ok);
  // Review H1: out of time → stops cleanly (incomplete), touches nothing; the next run does the work.
  const noTime = await expireOffers(new Date(), { budgetMs: 0 });
  check("expiry with no time left: incomplete, nothing moved", noTime.incomplete && noTime.expired === 0 && (await DeedOffer.findById(overdue).lean())?.status === "pending_parent");
  const exp = await expireOffers();
  const [ov, fr, st] = await Promise.all([DeedOffer.findById(overdue).lean(), DeedOffer.findById(fresh).lean(), stale.ok ? DeedOffer.findById(stale.offerId).lean() : null]);
  check("expiry: overdue offer → expired with purgeAt + audit", exp.failed === 0 && ov?.status === "expired" && !!ov.purgeAt && (await audits(overdue, "deed_offer.expire")) === 1);
  check("expiry: unconfirmed request older than 48 h → expired", st?.status === "expired");
  check("expiry: a fresh offer is untouched", fr?.status === "pending_parent");
  check("confirming an expired request is refused", stale.ok && !(await confirmRequestEmail(stale.offerId, `e2e-stale-${tag}@spiritofsanta.test`)).ok);

  // 9. Purge backup: a closed offer past purgeAt is deleted by the job.
  await DeedOffer.collection.updateOne({ _id: new mongooseLib.Types.ObjectId(o2.offerId) }, { $set: { purgeAt: new Date(Date.now() - 60_000) } });
  const exp2 = await expireOffers();
  check("purge: closed offer past its purge date deleted", exp2.purged >= 1 && !(await DeedOffer.exists({ _id: o2.offerId })));
} finally {
  const offerIds = (await DeedOffer.collection.find({ familyId: { $in: fams } }, { projection: { _id: 1 } }).toArray()).map((o) => o._id);
  // Audit rows are append-only through Mongoose, so test clean-up goes through the raw collection (dev DB only).
  await AuditLog.collection.deleteMany({ targetId: { $in: [...offerIds, ...kids] } });
  await DeedOffer.collection.deleteMany({ familyId: { $in: fams } });
  await FamilyHelper.collection.deleteMany({ _id: { $in: helperIds } });
  await Lock.collection.deleteMany({ _id: { $in: [...helperIds.map((h) => `helper-offers:${h}`), ...kids.map((k) => `kid-requests:${k}`)] } as never });
  await Kid.collection.deleteMany({ _id: { $in: kids } });
  await Family.collection.deleteMany({ _id: { $in: fams } });
  await User.collection.deleteMany({ _id: { $in: users } });
  await restoreSeason();
  await mongoose.disconnect();
}
process.exit(report());
