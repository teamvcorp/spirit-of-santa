/**
 * Database test for "Request from Santa" step E1 (docs/plans/browser-extension.md): switch, daily clean-up, data copy
 * and deletion. No browser, no dev server, no AI call.
 *
 *   node --conditions=react-server --env-file=apps/family/.env.local scripts/e2e/page-requests-data.ts
 *
 * *_dev database only; runs in any season phase. Makes and removes its own families; puts the settings back.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { hashSecret } from "@repo/auth/password";
import { AuditLog, connectDb, ExtensionDevice, ExtensionLinkCode, Family, Kid, Lock, PageRequest, PlatformSettings, User } from "@repo/db";
import { familyDataExport } from "@repo/families/data-export";
import { eraseFamily, eraseKid } from "@repo/families/erase";
import { cleanUpPageRequests } from "@repo/families/page-request-cleanup";
import { cleanPageProduct, PAGE_REQUESTS_CONSENT_VERSION, pageRequestsLock } from "@repo/lib/page-requests";
import { resolveSeason, startOfDayInZone } from "@repo/lib/season";
import { DAY_MS } from "@repo/lib/time";
import { pageRequestsSwitchOn, photoGiftsSwitchOn, setPageRequestsEnabled } from "@repo/payments/settings";
import { makeChecks } from "./lib.ts";

const { check, report } = makeChecks();
const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
const tag = randomBytes(4).toString("hex");
const madeUsers: string[] = [];
const madeFamilies: string[] = [];
const savedSettings = await PlatformSettings.collection.findOne({ key: "platform" });

const mkFamily = async (n: string) => {
  const user = await User.create({ email: `e2e-page-${n}-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(`page ${tag}`), role: "parent", status: "active" });
  madeUsers.push(String(user._id));
  const fam = await Family.create({ ownerUserId: user._id, familyName: `Page${n}${tag}`, consent: { version: "test", acceptedAt: new Date() } });
  madeFamilies.push(String(fam._id));
  await User.updateOne({ _id: user._id }, { $set: { familyId: fam._id } });
  return { id: String(user._id), familyId: String(fam._id) };
};
type P = Awaited<ReturnType<typeof mkFamily>>;
const mkKid = async (p: P, name: string) =>
  String((await Kid.create({ familyId: p.familyId, firstName: `${name}${tag}`, birthYear: 2016, displayName: `${name[0]}.`, registration: { status: "registered", registeredAt: new Date(), method: "card" }, pageRequests: { enabledAt: new Date(), consentVersion: PAGE_REQUESTS_CONSENT_VERSION, byUserId: p.id } }))._id);
const mkRequest = async (p: P, kidId: string, seasonYear: number, createdAt: Date, extra: Record<string, unknown> = {}) => {
  const page = cleanPageProduct({ url: "https://tinytoys.shop/train?id=7&q=secret+words", title: "Toy Train", price: "$19.99" });
  const doc = new PageRequest({ familyId: p.familyId, kidId, seasonYear, source: "extension", clientRequestId: randomUUID(), page, ...extra });
  await doc.validate();
  await PageRequest.collection.insertOne({ ...doc.toObject(), createdAt, updatedAt: createdAt } as never);
  return String(doc._id);
};
const mkDevice = (p: P, kidIds: string[]) =>
  ExtensionDevice.create({ familyId: p.familyId, linkedByUserId: p.id, kidIds, label: "family_computer", publicKey: { x: "a".repeat(43), y: "b".repeat(43) }, tokenHash: randomBytes(32).toString("hex"), expiresAt: new Date(Date.now() + DAY_MS) });
const mkCode = (p: P, kidIds: string[]) => ExtensionLinkCode.create({ familyId: p.familyId, createdByUserId: p.id, kidIds, label: "other", codeHash: randomBytes(32).toString("hex"), expiresAt: new Date(Date.now() + DAY_MS) });
const status = async (id: string) => (await PageRequest.findById(id).lean())?.status ?? "gone";

try {
  const A = await mkFamily("A");
  const B = await mkFamily("B"); // a second family: must never change
  const [ann, bob, zoe] = [await mkKid(A, "Ann"), await mkKid(A, "Bob"), await mkKid(B, "Zoe")];

  // ── Switch: off by default, separate from Snap a Gift, a stale click refused ──
  await PlatformSettings.collection.updateOne({ key: "platform" }, { $unset: { pageRequestsEnabled: 1 } }, { upsert: true });
  const snapBefore = await photoGiftsSwitchOn();
  check("switch: off by default", !(await pageRequestsSwitchOn()));
  check("switch: turns on", (await setPageRequestsEnabled(A.id, false, true)).ok && (await pageRequestsSwitchOn()));
  check("switch: a second admin's stale click is refused", !(await setPageRequestsEnabled(A.id, false, true)).ok);
  check("switch: Snap a Gift untouched", (await photoGiftsSwitchOn()) === snapBefore);
  check("switch: turns off again", (await setPageRequestsEnabled(A.id, true, false)).ok && !(await pageRequestsSwitchOn()));

  // ── Database rules ──
  const uuid = randomUUID();
  await PageRequest.createIndexes(); // outside `next dev` nothing builds them (production: npm run db:sync-indexes)
  await mkRequest(A, ann, 2027, new Date(), { clientRequestId: uuid, status: "cancelled", purgeAt: new Date(Date.now() + DAY_MS) });
  check("a double tap can't make two requests", await mkRequest(A, ann, 2027, new Date(), { clientRequestId: uuid }).then(() => false, (e: { code?: number }) => e.code === 11000));

  // ── Daily clean-up, on chosen dates in the open season of 2027 ──
  // The season is worked out from the calendar: the dev database may be waiting for its own Jan 1 reset.
  const at = (d: Date) => ({ familyIds: [A.familyId, B.familyId], seasonState: resolveSeason(d) });
  const june = startOfDayInZone("2027-06-20");
  const fresh = await mkRequest(A, ann, 2027, new Date(june.getTime() - 13 * DAY_MS));
  const old = await mkRequest(A, ann, 2027, new Date(june.getTime() - 15 * DAY_MS));
  const overdue = await mkRequest(A, ann, 2027, june, { status: "declined", closedAt: june, purgeAt: new Date(june.getTime() - 1) });
  const waitingZoe = await mkRequest(B, zoe, 2027, new Date(june.getTime() - DAY_MS));
  const run = await cleanUpPageRequests(june, at(june));
  check("clean-up: 15 days without an answer closes, 13 days stays", (await status(old)) === "expired" && (await status(fresh)) === "waiting");
  const oldRow = await PageRequest.findById(old).lean();
  check("clean-up: a closed request gets its deletion date (30 days)", oldRow?.purgeAt?.getTime() === june.getTime() + 30 * DAY_MS);
  check("clean-up: past its deletion date = deleted", (await status(overdue)) === "gone" && run.purged >= 1 && run.failed === 0);
  check("clean-up: one audit row, no page details in it", (await AuditLog.countDocuments({ action: "page_request.expire", targetId: old, details: null })) === 1);
  const again = await cleanUpPageRequests(june, at(june));
  check("clean-up: running twice changes nothing more", again.expired === 0);

  // Early request of Dec 26 for next Christmas: not closed for waiting through the closed week or on Jan 1.
  const early = await mkRequest(A, ann, 2028, startOfDayInZone("2027-12-26"));
  await cleanUpPageRequests(startOfDayInZone("2027-12-30"), at(startOfDayInZone("2027-12-30")));
  check("clean-up: an early request for next Christmas stays", (await status(early)) === "waiting");
  check("clean-up: this Christmas's requests close at the freeze", (await status(fresh)) === "expired" && (await status(waitingZoe)) === "expired");

  // ── The parent's copy ──
  const shared = await mkDevice(A, [ann, bob]);
  const annOnly = await mkDevice(A, [ann]);
  const zoeDevice = await mkDevice(B, [zoe]);
  await mkCode(A, [ann, bob]);
  await mkRequest(A, bob, 2028, new Date());
  const copy = await familyDataExport(A);
  const text = JSON.stringify(copy);
  const annCopy = copy?.children.find((c) => c.firstName.startsWith("Ann"));
  check("copy: every request with link, title and page price", annCopy?.webRequests.requests.length === (await PageRequest.countDocuments({ kidId: ann })) && annCopy.webRequests.requests.every((r) => r.link === "https://tinytoys.shop/train?id=7" && r.title === "Toy Train" && r.pagePriceCents === 1999));
  check("copy: the opt-in record and both linked browsers", annCopy?.webRequests.noticeVersion === PAGE_REQUESTS_CONSENT_VERSION && copy?.linkedBrowsers.length === 2);
  check("copy: no keys, no token codes, nothing of another family", !text.includes("a".repeat(43)) && !text.includes(String(shared.tokenHash)) && !text.includes(`Zoe${tag}`));

  // ── Deleting a child, then the family ──
  check("delete Ann: works", (await eraseKid(A, ann)).ok);
  check("delete Ann: her requests are gone, Bob's stays", (await PageRequest.countDocuments({ kidId: ann })) === 0 && (await PageRequest.countDocuments({ kidId: bob })) === 1);
  const left = await ExtensionDevice.findById(shared._id).lean();
  check("delete Ann: off the shared browser; her own browser is unlinked", left?.kidIds.length === 1 && String(left.kidIds[0]) === bob && !(await ExtensionDevice.exists({ _id: annOnly._id })));
  check("delete Ann: a code naming her is cancelled", (await ExtensionLinkCode.countDocuments({ familyId: A.familyId })) === 0);
  await mkCode(A, [bob]);
  check("delete family A: works", (await eraseFamily(A, { mode: "now" })).ok);
  const counts = [await PageRequest.countDocuments({ familyId: A.familyId }), await ExtensionDevice.countDocuments({ familyId: A.familyId }), await ExtensionLinkCode.countDocuments({ familyId: A.familyId })];
  check("delete family A: no request, browser or code left", counts.every((n) => n === 0));
  check("family B untouched", Boolean(await ExtensionDevice.exists({ _id: zoeDevice._id })) && Boolean(await Kid.exists({ _id: zoe })) && (await status(waitingZoe)) === "expired");
} finally {
  // Only what this run made, one id at a time.
  for (const f of madeFamilies) {
    const familyId = new mongoose.Types.ObjectId(f);
    for (const m of [PageRequest, ExtensionDevice, ExtensionLinkCode, Kid]) await m.collection.deleteMany({ familyId });
    await Family.collection.deleteOne({ _id: familyId });
    await Lock.collection.deleteOne({ _id: pageRequestsLock(f) as never });
  }
  for (const u of madeUsers) await User.collection.deleteOne({ _id: new mongoose.Types.ObjectId(u) });
  await PlatformSettings.collection.deleteOne({ key: "platform" });
  if (savedSettings) await PlatformSettings.collection.insertOne(savedSettings);
  await mongoose.disconnect();
}
process.exitCode = report();
