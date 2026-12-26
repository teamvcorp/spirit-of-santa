/**
 * Real-browser E2E (Edge) for EARLY Snap a Gift (owner 2026-12-25, docs/plans/snap-early-open.md): from Dec 26 a child
 * may snap gifts for NEXT Christmas; everything else waits for January 1. NO real AI call: the family dev server must
 * run with the DEV-ONLY fake vision client (SOS_FAKE_VISION=1), and in-process calls inject the same fake.
 *
 *   cd apps/family && SOS_FAKE_VISION=1 NEXTAUTH_URL=http://localhost:3010 AUTH_URL=http://localhost:3010 npx next dev --port 3010
 *   (optional, for the admin page checks) cd apps/admin && FAMILY_APP_URL=http://localhost:3010 SOS_FAKE_VISION=1 npm run dev
 *   node --conditions=react-server --env-file=apps/admin/.env.local --env-file=apps/family/.env.local \
 *        scripts/e2e/browser-snap-early.ts http://localhost:3010 [http://localhost:3002]
 *
 * HOW THE CALENDAR IS SIMULATED (the dev servers use the real clock):
 *  - "closed week" for the BROWSER: this season's first closed day is set to TODAY in the Season document (the same
 *    trick as browser-family-closed.ts). The pages then behave exactly as on Dec 26 - 31.
 *  - exact dates (Dec 25 23:59, Dec 27, Dec 28, Jan 1, Jan 6, Jan 9, Jan 15, Feb 1) for the SERVICES: every service
 *    takes an injectable `now`. "The reset is done" = a SeasonReset record for the ended season (made by the real
 *    runSeasonReset here, see SAFETY).
 *  - the wish-list engine also looks at the REAL clock once (a freeze landing mid-add), so for the "after the season
 *    opens" steps the Season document is switched to open (freeze date in the future), as browser-snap-admin.ts does.
 *
 * SAFETY (*_dev database only): saves and RESTORES in `finally` the Season document, the platform settings (kill
 * switch), every `snap:*` rate-limit counter and the gift-ref counter of next year. The Jan 1 reset zeroes EVERY
 * child's unspent magic, so (like season-reset.ts) every other child's balance is saved first and restored exactly,
 * the ledger rows the reset made for them are removed, and the SeasonReset record is deleted. Refuses to run if a real
 * reset record exists or real held donations would be retained. Creates and removes all its own data.
 */
import { randomBytes } from "node:crypto";
import mongooseLib from "mongoose";
import sharp from "sharp";
import { chromium, type Page } from "playwright-core";
import { hashSecret } from "@repo/auth/password";
import { AuditLog, connectDb, Counter, Family, Item, Kid, Payment, PhotoGiftRequest, PlatformSettings, RateLimit, Season, SeasonReset, Store, Transaction, trusted, User, WishListItem } from "@repo/db";
import { recordDeed } from "@repo/deeds/deeds";
import { createHelperOffer } from "@repo/deeds/offers";
import { startBonus } from "@repo/families/bonus";
import { startPayUp } from "@repo/families/payup";
import { adminPhotoGiftQueue, approvePhotoGift, expirePhotoGifts, parentConfirmPhotoGift, retryPhotoGift, retryReadyPhotoGifts } from "@repo/families/photo-gift-admin";
import { earlySnapKids, kidSnapTiles, parentSnapView, snapStatus, submitSnap } from "@repo/families/photo-gifts";
import { runPriceChecks } from "@repo/families/soft-price";
import { PHOTO_GIFT_PENDING_DAYS, PHOTO_GIFT_READY_DAYS } from "@repo/lib/limits";
import { PHOTO_GIFTS_CONSENT_VERSION, productKey } from "@repo/lib/photo-gifts";
import { calendarDateIn, getSeasonYear, isoDay } from "@repo/lib/season";
import { DAY_MS } from "@repo/lib/time";
import { runSeasonReset } from "@repo/payments/season-end";
import { copyElfShopCatalog } from "@repo/stores/catalog-rollover";
import { ensureHouseStore, getHouseStoreId } from "@repo/stores/house-store";
import { getSeasonState } from "@repo/stores/season";
import { FAKE_FIND, fakeVisionClient, FAKE_VISION_WIDTHS as W } from "@repo/vision";
import { addToList } from "@repo/wishlists/engine";
import { slotUse } from "@repo/wishlists/slots";
import { createMfaAdmin, makeChecks, noGiftWrap } from "./lib.ts";

const [base, adminBase] = process.argv.slice(2);
if (!base) throw new Error("usage: browser-snap-early.ts <familyUrl> [adminUrl]");
const { check, report } = makeChecks();
const tag = randomBytes(4).toString("hex");
const PW = `early pass ${tag}`;
const PIN = "6274";
const fake = fakeVisionClient();
const IP = `203.0.113.${1 + (randomBytes(1)[0]! % 250)}`; // TEST-NET-3: never a real visitor's counter
const oid = (s?: string) => new mongooseLib.Types.ObjectId(s);

const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
// Gift wrapping fee off for this run (its amounts are plain prices); put back last in `finally`. See lib.ts.
const restoreGiftWrap = await noGiftWrap();
await Store.init();

const Y = getSeasonYear(new Date()); // the season that is ending
const N = Y + 1; // next Christmas
const real = await getSeasonState();
if (real.phase !== "open" && real.phase !== "frozen") throw new Error("refusing: run this while the season is open or frozen (it simulates the closed week)");
if (await SeasonReset.exists({ seasonYear: Y })) throw new Error(`refusing: a season-end record for ${Y} already exists`);
if (await SeasonReset.exists({ seasonYear: Y - 1, status: trusted({ $ne: "done" }) })) throw new Error("refusing: a real reset is waiting");
if ((await Payment.countDocuments({ purpose: "donation", fulfilment: "held", seasonYear: Y })) > 0) throw new Error("refusing: real held gifts would be retained by the simulated reset");

// Fixed instants (Central Time is UTC-6 in winter).
const DEC25_2359 = new Date(`${Y}-12-26T05:59:00Z`);
const DEC26_0000 = new Date(`${Y}-12-26T06:00:00Z`);
const DEC27 = new Date(`${Y}-12-27T18:00:00Z`);
const DEC28 = new Date(`${Y}-12-28T18:00:00Z`);
const JAN1 = new Date(`${N}-01-01T12:00:00Z`);
const JAN6 = new Date(`${N}-01-06T18:00:00Z`);
const JAN9 = new Date(`${N}-01-09T18:00:00Z`);

// ── Save what we change (restored in finally) ────────────────────────────────────────────────────────────────────
const savedSeason = await Season.collection.findOne({ year: Y });
const savedSettings = await PlatformSettings.collection.findOne({ key: "platform" });
const savedSnapLimits = await RateLimit.collection.find({ key: { $regex: "^snap:" } }).toArray();
const refKey = `giftRef:${N}`;
const savedCounter = await Counter.collection.findOne({ _id: refKey as never });
const savedBalances = await Kid.find({ availableCentipoints: trusted({ $gt: 0 }) }).select("_id availableCentipoints").lean<{ _id: mongooseLib.Types.ObjectId; availableCentipoints: number }[]>();
console.log(`(saving ${savedBalances.length} existing kid balance(s) to restore after the simulated reset)`);
const restore = async () => {
  await Season.collection.deleteOne({ year: Y });
  if (savedSeason) await Season.collection.insertOne(savedSeason);
  await PlatformSettings.collection.deleteOne({ key: "platform" });
  if (savedSettings) await PlatformSettings.collection.insertOne(savedSettings);
  await RateLimit.collection.deleteMany({ key: { $regex: "^snap:" } });
  if (savedSnapLimits.length) await RateLimit.collection.insertMany(savedSnapLimits);
  await Counter.collection.deleteOne({ _id: refKey as never });
  if (savedCounter) await Counter.collection.insertOne(savedCounter);
  for (const s of savedBalances) {
    await Kid.collection.updateOne({ _id: s._id }, { $set: { availableCentipoints: s.availableCentipoints } });
    await Transaction.collection.deleteMany({ kidId: s._id, type: "season_reset", seasonYear: Y });
  }
  await SeasonReset.collection.deleteOne({ seasonYear: Y });
};
const today = isoDay(calendarDateIn(new Date()));
const inDays = (d: number) => isoDay(calendarDateIn(new Date(Date.now() + d * DAY_MS)));
/** The real clock's phase, through the Season document (see the header). */
const realClock = {
  frozen: () => Season.collection.updateOne({ year: Y }, { $set: { year: Y, freezeDate: inDays(-1), forceFrozen: false }, $unset: { closeDate: "" } }, { upsert: true }),
  closed: () => Season.collection.updateOne({ year: Y }, { $set: { year: Y, closeDate: today, forceFrozen: false }, $unset: { freezeDate: "" } }, { upsert: true }),
  open: () => Season.collection.updateOne({ year: Y }, { $set: { year: Y, freezeDate: inDays(20), forceFrozen: false }, $unset: { closeDate: "" } }, { upsert: true }),
};
const switchTo = (on: boolean) => PlatformSettings.collection.updateOne({ key: "platform" }, { $set: { key: "platform", photoGiftsEnabled: on } }, { upsert: true });

// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────────────────────────
const startedAt = new Date();
const houseBefore = await getHouseStoreId();
const houseId = (await ensureHouseStore()).storeId;
const mkFamily = async (label: string) => {
  const user = await User.create({ email: `e2e-early-${label}-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(PW), role: "parent", status: "active" });
  const fam = await Family.create({ ownerUserId: user._id, familyName: `Early${label}${tag}`, parentPinHash: await hashSecret(PIN), consent: { version: "test", acceptedAt: new Date() } });
  await User.updateOne({ _id: user._id }, { $set: { familyId: fam._id } });
  return { user, fam, parent: { id: String(user._id), familyId: String(fam._id) } };
};
const A = await mkFamily("a"); // has opted-in children
const B = await mkFamily("b"); // no opt-in at all
const kids: mongooseLib.Types.ObjectId[] = [];
const piIds: string[] = [];
const mkKid = async (f: typeof A, name: string, optedIn: boolean, extra: Record<string, unknown> = {}) => {
  const consent = { enabledAt: new Date(), consentVersion: PHOTO_GIFTS_CONSENT_VERSION, byUserId: f.user._id };
  const k = await Kid.create({ familyId: f.fam._id, firstName: `${name}${tag}`, birthYear: 2017, displayName: `${name[0]}.`, itemCap: 5, registration: { status: "registered", registeredAt: new Date(), method: "card" }, ...(optedIn ? { photoGifts: consent } : {}), ...extra });
  kids.push(k._id);
  return String(k._id);
};
/** A tip that arrived at `at` (ledger row + Payment + balance), in the season of `at` (snap-money.ts pattern). */
const credit = async (f: typeof A, kidId: string, cp: number, at: Date) => {
  const pi = `pi_e2eearly${randomBytes(6).toString("hex")}`;
  piIds.push(pi);
  const cents = Math.ceil((cp * 150) / 100);
  const seasonYear = getSeasonYear(at);
  await Payment.collection.insertOne({ stripePaymentIntentId: pi, livemode: false, purpose: "tip", status: "succeeded", seasonYear, kidId: oid(kidId), familyId: f.fam._id, fulfilment: "credited", pointsCreditedCentipoints: cp, amountCents: cents, currency: "usd", refundedCents: 0, succeededAt: at, createdAt: at, updatedAt: at });
  await Transaction.collection.insertOne({ kidId: oid(kidId), familyId: f.fam._id, seasonYear, type: "earn_tip", amountCentipoints: cp, cents, stripePaymentIntentId: pi, idempotencyKey: `stripe:pi:${pi}`, createdAt: at });
  await Kid.updateOne({ _id: kidId }, { $inc: { availableCentipoints: cp } });
};
const kMain = await mkKid(A, "Mia", true); // browser: early page + snap; then priced, parked, added after the season opens
const kSib = await mkKid(A, "Sam", false); // same family, NOT opted in: closed card
const kYes = await mkKid(A, "Yan", true); // close match → parent's Yes in the closed week → parked
const kMax = await mkKid(A, "Max", true); // the parent's max is checked at ADD time
const kTime = await mkKid(A, "Tia", true); // timers count from Jan 1
const kSlot = await mkKid(A, "Sol", true, { itemCap: 1 }); // slots count in the snap's own season
const kOther = await mkKid(B, "Bo", false); // a family without any opt-in
const OLD_MAGIC = 23_457; // shows as "234.57": a number that can't appear on a page by accident
await credit(A, kMain, OLD_MAGIC, new Date(`${Y}-12-10T18:00:00Z`)); // last season's magic: MORE than the gift costs
await credit(A, kMax, OLD_MAGIC, new Date(`${Y}-12-10T18:00:00Z`));
// Last season's gift on kSlot's list (fills its ONE slot of season Y). Raw insert: only the slot count reads it.
await WishListItem.collection.insertOne({ kidId: oid(kSlot), familyId: A.fam._id, itemId: oid(), storeId: oid(houseId), seasonYear: Y, status: "locked", costCentipoints: 1000, fundedCentipoints: 1000, createdAt: new Date(), updatedAt: new Date() });

const PRICE = 11879; // ceil((9999 + 800) x 1.10)
const input = (day: string, over: Record<string, unknown> = {}) => ({
  mode: "approve",
  ageSuitable: true,
  notBlocked: true,
  recallCheckedOn: day,
  retailer: "lego",
  productUrl: FAKE_FIND.good[0].url,
  title: `Early Fire Station ${tag}`,
  titleEs: "",
  listPriceCents: 9999,
  taxShipCents: 800,
  imageUrl: "",
  exactMatch: true,
  shareFavorite: false, // no public Kids' favorite from this test
  ...over,
});
const dayOf = (d: Date) => isoDay(calendarDateIn(d));
const jpegOf = (width: number) => sharp({ create: { width, height: 200, channels: 3, background: { r: 30, g: 120, b: 40 } } }).jpeg().toBuffer();
const blobOf = async (width: number) => new Blob([new Uint8Array(await jpegOf(width))], { type: "image/jpeg" });
const resetCounters = () => RateLimit.collection.deleteMany({ key: { $regex: "^snap:" } });
const snapAt = async (f: typeof A, kidId: string, now: Date) => {
  await resetCounters();
  return submitSnap(f.parent, kidId, await blobOf(W.ok), { ip: IP, client: fake, now });
};
const req = (id: string) => PhotoGiftRequest.findById(id).lean();
const reqsOf = (kidId: string) => PhotoGiftRequest.find({ kidId }).sort({ createdAt: 1, _id: 1 }).lean();
const wishesOf = (kidId: string, year: number) => WishListItem.countDocuments({ kidId, seasonYear: year });
const balance = async (kidId: string) => (await Kid.findById(kidId).lean())?.availableCentipoints ?? -1;
const stateAt = async (d: Date) => (await getSeasonState(d)).phase;

const browser = await chromium.launch({ channel: "msedge", headless: true });
const errors: string[] = [];
const hydrated = (p: Page) =>
  p.waitForFunction(() => {
    const b = [...document.querySelectorAll("main button[type=submit]")].filter((x) => x.checkVisibility());
    return b.length > 0 && b.every((x) => !(x as HTMLButtonElement).disabled);
  }, undefined, { timeout: 60_000 });
const closedCard = (p: Page) => p.locator('main:visible [data-testid="season-closed"]');
/** Open a page, wait for the gate to settle, and say what it shows: "closed" / "resetting" (the card) or "open". */
async function gate(p: Page, path: string): Promise<string> {
  await p.goto(`${base}${path}`);
  await p.locator("main").first().waitFor({ timeout: 60_000 });
  await p.waitForFunction(() => !document.querySelector('main [aria-busy="true"]'), undefined, { timeout: 60_000 }).catch(() => {});
  await p.waitForLoadState("networkidle").catch(() => {});
  return (await closedCard(p).count()) ? ((await closedCard(p).first().getAttribute("data-reason")) ?? "closed") : "open";
}
async function signIn(email: string): Promise<Page> {
  const p = await (await browser.newContext()).newPage();
  p.on("pageerror", (e) => errors.push(e.message));
  await p.goto(`${base}/signin`);
  await hydrated(p);
  await p.fill('[name="email"]', email);
  await p.fill('[name="password"]', PW);
  await p.click("main:visible button[type=submit]");
  await p.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });
  return p;
}

try {
  // ── 1. Dec 25 (frozen): unchanged, a snap is still refused ───────────────────────────────────────────────────────
  await switchTo(true);
  await realClock.frozen();
  check("Dec 25 23:59 Central is still the freeze; Dec 26 00:00 is closed", (await stateAt(DEC25_2359)) === "frozen" && (await stateAt(DEC26_0000)) === "closed");
  const frozenSnap = await snapAt(A, kMain, DEC25_2359);
  check("a Dec 25 (frozen) snap is still refused ('closed'), nothing stored", !frozenSnap.ok && frozenSnap.error === "closed" && (await reqsOf(kMain)).length === 0, JSON.stringify(frozenSnap));
  const frozenStatus = await snapStatus(A.parent, kMain, DEC25_2359);
  check("frozen: no snap link, not 'early'", frozenStatus?.linkVisible === false && frozenStatus.early === false);
  check("frozen: no early-snap note for the family", (await earlySnapKids(A.parent, DEC25_2359)).length === 0);

  // ── 2. The closed week in the BROWSER (first closed day = today) ────────────────────────────────────────────────
  await realClock.closed();
  check("simulated closed week is in effect", (await getSeasonState()).phase === "closed");
  const page = await signIn(A.user.email);

  // 2a. Home (the kid selector) still lists the children and says Snap a Gift is open for next Christmas.
  await page.goto(`${base}/`);
  await page.locator('main:visible [data-testid="season-notice"]').waitFor({ timeout: 60_000 });
  const note = page.locator('main:visible [data-testid="early-snap-note"]');
  await note.waitFor({ timeout: 60_000 });
  check("home: closed banner + 'Snap a Gift is already open for next Christmas'", (await note.innerText()).includes("Snap a Gift is already open for next Christmas"));
  const noteLinks = await note.locator('[data-testid="early-snap-link"]').evaluateAll((els) => els.map((e) => e.getAttribute("href") ?? ""));
  check("the note links ONLY the opted-in children (not the sibling without opt-in)", noteLinks.some((h) => h.endsWith(`/kids/${kMain}/snap`)) && !noteLinks.some((h) => h.includes(kSib)), JSON.stringify(noteLinks));
  check("home still lists the children (kid selector)", (await page.locator(`main:visible a[href$="/kids/${kMain}"]`).count()) > 0);

  // 2b. The child's page: the WHOLE normal page, with the snap button under the wish list (owner 2026-12-26: "snap a
  //     gift should just be a button below the wish list component, everything should be visible").
  check("closed week: the opted-in child's page is NOT the closed card", (await gate(page, `/kids/${kMain}`)) === "open");
  const early = page.locator('main:visible [data-testid="snap-block"]');
  await early.waitFor({ timeout: 60_000 });
  check("closed week: one snap button + the 'for next Christmas' line", (await early.locator('[data-testid="snap-link"]').count()) === 1 && (await early.getAttribute("data-early")) === "1" && (await early.innerText()).includes("This picture is for next Christmas"));
  check("closed week: the wish list and the Christmas Magic are visible", (await page.locator('main:visible [data-testid="wish-count"]').count()) === 1 && (await page.locator("main:visible").innerText()).includes("234.57"));
  check(
    "the snap button comes right AFTER the wish list card (not inside it)",
    await page.evaluate(() => {
      const main = [...document.querySelectorAll("main")].find((m) => (m as HTMLElement).offsetParent !== null) ?? document;
      const list = main.querySelector("#wishlist"), btn = main.querySelector('[data-testid="snap-block"]');
      return !!list && !!btn && !list.closest("div.mb-6, section, article")?.contains(btn) && !!(list.compareDocumentPosition(btn) & Node.DOCUMENT_POSITION_FOLLOWING);
    }),
  );
  // Optional phone-sized picture of the page for a human to look at (SOS_SHOT=<file.png>).
  if (process.env.SOS_SHOT) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: process.env.SOS_SHOT, fullPage: true });
    await page.setViewportSize({ width: 1280, height: 720 });
  }
  check("the kid page banner does not repeat the snap note", (await page.locator('main:visible [data-testid="early-snap-note"]').count()) === 0);

  // 2c. The snap page: early words, no "last day", a real upload stored for NEXT Christmas.
  await early.locator('[data-testid="snap-link"]').click();
  await page.waitForURL((u) => u.pathname.endsWith(`/kids/${kMain}/snap`), { timeout: 60_000 });
  await page.locator('main:visible [data-testid="snap-early-note"]').waitFor({ timeout: 60_000 });
  const snapText = await page.locator("main:visible").innerText();
  check("snap page: 'for next Christmas ... after January 1', no 'You can send pictures until'", snapText.includes("This picture is for next Christmas") && snapText.includes("after January 1") && !snapText.includes("You can send pictures until"));
  check("snap page keeps the owner's disclosure", snapText.includes("Not every present can be made with Christmas Magic"));
  await resetCounters();
  await page.waitForFunction(() => !(document.querySelector('main [data-testid="snap-input"]') as HTMLInputElement | null)?.disabled, undefined, { timeout: 60_000 });
  await page.locator('main:visible [data-testid="snap-input"]').setInputFiles({ name: "w.jpg", mimeType: "image/jpeg", buffer: await jpegOf(W.ok) });
  await page.locator('main:visible [data-testid="snap-sent"]').waitFor({ timeout: 90_000 });
  const first = (await reqsOf(kMain))[0];
  check(`the browser snap is stored for next Christmas (seasonYear ${N}, pending_admin)`, !!first && first.seasonYear === N && first.status === "pending_admin", JSON.stringify(first && { y: first.seasonYear, s: first.status }));
  const subAudit = await AuditLog.findOne({ action: "photo_gift.submit", targetId: String(first?._id) }).lean<{ details: Record<string, unknown> }>();
  check("submit audited with the season year + early flag (no AI text)", subAudit?.details.seasonYear === N && subAudit.details.early === true && !JSON.stringify(subAudit).includes("Fire Station"));
  const rMain = String(first!._id);
  await gate(page, `/kids/${kMain}`);
  const tile = page.locator('main:visible [data-testid="snap-tile"]');
  await tile.first().waitFor({ timeout: 60_000 });
  check("the child's page shows the picture as a 'checking' tile (fixed words, no AI text)", (await tile.count()) === 1 && (await tile.first().getAttribute("data-kind")) === "checking" && !(await page.content()).includes("City Fire Station"));

  // 2d. Everything else keeps the closed card, for this very family.
  for (const path of [`/kids/${kMain}/gifts`, `/kids/${kMain}/deed`, `/kids/${kMain}/surprise`, "/parent/bonus", "/parent/payup", "/parent/register", "/k/not-a-real-token", "/d/not-a-real-token", "/partners"])
    check(`closed week: ${path} still shows the closed card`, (await gate(page, path)) === "closed");
  check("the closed card carries the early-snap note for this family", (await closedCard(page).locator('[data-testid="early-snap-note"]').count()) === 1);
  // The sibling without opt-in: closed card on both pages.
  check("sibling without opt-in: the kid page is the closed card", (await gate(page, `/kids/${kSib}`)) === "closed");
  check("sibling without opt-in: the snap page is the closed card", (await gate(page, `/kids/${kSib}/snap`)) === "closed");
  // Another family's child id: closed card (never the early page).
  check("another family's child: closed card, not the early page", (await gate(page, `/kids/${kOther}`)) === "closed" && (await gate(page, `/kids/${kOther}/snap`)) === "closed");
  check("a made-up child id: closed card", (await gate(page, `/kids/${String(oid())}/snap`)) === "closed");

  // 2e. Server side (a Server Action is a public POST): the services still refuse in the closed week.
  const lp = (p: string) => p;
  const deed = await recordDeed(A.parent, kMain, { other: "Raked leaves" }, "en");
  check("closed week: recording a deed is refused (seasonClosed)", !deed.ok && deed.error === "seasonClosed", JSON.stringify(deed));
  const anyItem = await Item.findOne({ status: "active", privateForKidId: null }).select("_id").lean<{ _id: unknown }>();
  const add = await addToList(A.parent, kMain, String(anyItem?._id ?? oid()));
  check("closed week: adding to the wish list is refused (seasonNotOpen)", !add.ok && add.error === "seasonNotOpen", JSON.stringify(add));
  const bonus = await startBonus(A.parent, kMain, 500, base, lp);
  check("closed week: bonus magic is refused (seasonClosed)", !bonus.ok && bonus.error === "seasonClosed", JSON.stringify(bonus));
  const payup = await startPayUp(A.parent, String(oid()), base, lp);
  check("closed week: pay-up is refused (windowClosed)", !payup.ok && payup.error === "windowClosed", JSON.stringify(payup));
  const offer = await createHelperOffer({ id: String(oid()), familyId: A.parent.familyId, kidIds: [kMain], linkVersion: 1 }, { deed: { other: "Walk the dog" }, when: { day: today, part: "morning" }, where: "Front porch", kidIds: [kMain] });
  check("closed week: a helper's good-deed offer is refused (seasonClosed)", !offer.ok && offer.error === "seasonClosed", JSON.stringify(offer));
  check("nothing earned or spent: balance and wish rows unchanged", (await balance(kMain)) === OLD_MAGIC && (await wishesOf(kMain, Y)) === 0 && (await wishesOf(kMain, N)) === 0);

  // 2f. A family WITHOUT opt-in sees only the closed page.
  const pageB = await signIn(B.user.email);
  check("family without opt-in: kid page = closed card", (await gate(pageB, `/kids/${kOther}`)) === "closed");
  check("family without opt-in: no early-snap note on the card", (await closedCard(pageB).locator('[data-testid="early-snap-note"]').count()) === 0);
  check("family without opt-in: snap page = closed card", (await gate(pageB, `/kids/${kOther}/snap`)) === "closed");
  await pageB.goto(`${base}/`);
  await pageB.locator('main:visible [data-testid="season-notice"]').waitFor({ timeout: 60_000 });
  await pageB.waitForLoadState("networkidle").catch(() => {});
  check("family without opt-in: home banner has no snap note", (await pageB.locator('main:visible [data-testid="early-snap-note"]').count()) === 0);
  const noOpt = await snapAt(B, kOther, DEC27);
  check("family without opt-in: the server refuses a snap ('off')", !noOpt.ok && noOpt.error === "off");
  // Signed out: the closed card, never a sign-in redirect or the early page.
  const anon = await (await browser.newContext()).newPage();
  check("signed out: the child's page is the closed card", (await gate(anon, `/kids/${kMain}`)) === "closed" && !anon.url().includes("signin"));
  check("signed out: the snap page is the closed card", (await gate(anon, `/kids/${kMain}/snap`)) === "closed" && (await closedCard(anon).locator('[data-testid="early-snap-note"]').count()) === 0);
  // Spanish (separate context: visiting /es sets the language cookie).
  const es = await signIn(A.user.email);
  await gate(es, `/es/kids/${kMain}`);
  await es.locator('main:visible [data-testid="snap-block"]').waitFor({ timeout: 60_000 });
  check("Spanish child page: the snap button + the next-Christmas line", (await es.locator('main:visible [data-testid="snap-block"]').innerText()).includes("Esta foto es para la próxima Navidad"));
  await gate(es, `/es/kids/${kSib}`);
  check("Spanish closed card note", (await closedCard(es).innerText()).includes("Foto de un regalo ya está abierta para la próxima Navidad"));

  // 2g. Kill switch OFF: the opted-in family is back to the closed page everywhere, and the server refuses.
  await switchTo(false);
  check("switch off: the child's page is the closed card", (await gate(page, `/kids/${kMain}`)) === "closed");
  check("switch off: no early-snap note", (await closedCard(page).locator('[data-testid="early-snap-note"]').count()) === 0);
  check("switch off: the snap page is the closed card", (await gate(page, `/kids/${kMain}/snap`)) === "closed");
  const offSnap = await snapAt(A, kMain, DEC27);
  check("switch off: the server refuses a snap ('off')", !offSnap.ok && offSnap.error === "off");
  await switchTo(true);

  // ── 3. Dec 27 (services): season year + slots ───────────────────────────────────────────────────────────────────
  const d27 = await snapAt(A, kYes, DEC27);
  const rYes = String((await reqsOf(kYes))[0]?._id);
  check(`Dec 27 snap (service) is stored for ${N}`, d27.ok && (await req(rYes))?.seasonYear === N, JSON.stringify(d27));
  // Slots: last season's gift fills kSlot's ONE slot of season Y, but the early snap counts in season N.
  const slotBefore = await snapStatus(A.parent, kSlot, DEC27);
  check(`slots: last season's full list (${Y}) does not block an early snap`, slotBefore?.block === null && (await slotUse(kSlot, Y)).gifts === 1 && (await slotUse(kSlot, N)).gifts === 0);
  const s1 = await snapAt(A, kSlot, DEC27);
  const s2 = await snapAt(A, kSlot, DEC27);
  const useN = await slotUse(kSlot, N);
  const useY = await slotUse(kSlot, Y);
  check(`slots: the early snap takes a slot of ${N}, none of ${Y}`, s1.ok && useN.waiting === 1 && useY.waiting === 0, JSON.stringify({ useN, useY }));
  check(`slots: next year's list (cap 1) is now full: a second early snap is refused ('full')`, !s2.ok && s2.error === "full", JSON.stringify(s2));

  // ── 4. The admin prices early snaps in the closed week: parked, never added ────────────────────────────────────
  const adminUser = await createMfaAdmin(`e2e-early-admin-${tag}@spiritofsanta.test`);
  const q = await adminPhotoGiftQueue(DEC28);
  const qRow = q.rows.find((r) => r.id === rMain);
  check("admin queue (Dec 28): early window, the row is marked early, age = next Christmas's", q.earlyWindow && !q.seasonOpen && qRow?.early === true && qRow.kidAge === N - 2017, JSON.stringify({ w: q.earlyWindow, e: qRow?.early, a: qRow?.kidAge }));
  check("the child has MORE magic than the price right now (last season's)", (await balance(kMain)) >= PRICE);
  check("admin queue: an early row shows NO backed-magic figure (it is last season's) and 0 days waiting", qRow?.backedCentipoints === null && qRow.ageDays === 0, JSON.stringify({ b: qRow?.backedCentipoints, d: qRow?.ageDays }));
  // The link carries the fake page check's reading ("price-9999" = the retail price the admin typed), for the price
  // check that runs when this gift is added in January (soft prices).
  const ap = await approvePhotoGift(adminUser.id, rMain, input(dayOf(DEC28), { productUrl: `https://www.lego.com/en-us/product/early-main-${tag}-price-9999` }), { now: DEC28 });
  check("approve (exact match) in the closed week → 'parked'", ap.ok && ap.outcome === "parked" && ap.priceCents === PRICE, JSON.stringify(ap));
  const parked = await req(rMain);
  const parkedItem = await Item.findById(String(parked?.itemId)).lean<{ seasonYear: number; privateForKidId: unknown; status: string; priceCents: number; inventory: number }>();
  check("parked = ready_needs_magic with the server price; nothing closed", parked?.status === "ready_needs_magic" && parked.listing?.priceCents === PRICE && !parked.closedAt && !parked.purgeAt);
  check(`its private item belongs to season ${N} (unreserved, active)`, parkedItem?.seasonYear === N && String(parkedItem.privateForKidId) === kMain && parkedItem.status === "active" && parkedItem.inventory === 1);
  check("NOT added: no wish row in either season, no magic moved, no add audit", (await wishesOf(kMain, Y)) === 0 && (await wishesOf(kMain, N)) === 0 && (await balance(kMain)) === OLD_MAGIC && (await AuditLog.countDocuments({ targetId: rMain, action: "photo_gift.add" })) === 0);
  check("approve audited", (await AuditLog.countDocuments({ targetId: rMain, action: "photo_gift.approve" })) === 1);
  check("admin 'Try adding now' in the closed week → 'parked' (still waiting, not rejected)", (await retryPhotoGift(adminUser.id, rMain, DEC28)) === "parked" && (await req(rMain))?.status === "ready_needs_magic");
  check("daily retry in the closed week does nothing", (await retryReadyPhotoGifts(DEC28, { kidIds: [kMain] })).tried === 0);
  const tilesClosed = await kidSnapTiles(A.parent, kMain, DEC28);
  check("child's tile for a parked gift: fixed 'after January 1' words, never 'Needs N more'", tilesClosed.length === 1 && tilesClosed[0]!.kind === "nextChristmas", JSON.stringify(tilesClosed));
  // Close match → the parent's Yes in the closed week → parked (NOT rejected as "season closed").
  const apYes = await approvePhotoGift(adminUser.id, rYes, input(dayOf(DEC28), { exactMatch: false }), { now: DEC28 });
  check("close match in the closed week → asks the parent", apYes.ok && apYes.outcome === "askParent" && (await req(rYes))?.status === "pending_parent");
  const yes = await parentConfirmPhotoGift(A.parent, rYes, true, DEC28);
  check("the parent's Yes in the closed week → 'parked', nothing added, not rejected", yes.ok && yes.outcome === "parked" && (await req(rYes))?.status === "ready_needs_magic" && (await wishesOf(kYes, N)) === 0, JSON.stringify(yes));
  const pv = await parentSnapView(A.parent, DEC28);
  check("parent area: both gifts under 'Waiting', flagged 'for next Christmas'", pv.waiting.filter((w) => w.early && [rMain, rYes].includes(w.id)).length === 2, JSON.stringify(pv.waiting));
  // A request of the season that just ENDED can't be priced in the closed week.
  const [oldReq] = await PhotoGiftRequest.create([{ familyId: A.fam._id, kidId: kTime, seasonYear: Y, status: "pending_admin", ai: { category: "toy", screenPhoto: false, brand: "B", productName: "Old one", visibleIdentifiers: [], ageGrade: "6_8", confidence: "high" } }]);
  const rOld = String(oldReq!._id);
  check(`a leftover request of ${Y} can't be priced in the closed week (seasonClosed)`, ((r) => !r.ok && r.error === "seasonClosed")(await approvePhotoGift(adminUser.id, rOld, input(dayOf(DEC28)), { now: DEC28 })));

  // ── 4c. "Share as a Kids' favorite" on an early snap (review fix): the PUBLIC listing goes into the CALENDAR
  // season (Y, like "Add to shop"), the private item stays in the request's season (N). (a) no listing in Y,
  // (b) an active listing in Y, (c) a listing an admin UN-SHARED in Y. Then the Jan copy (limited to these items).
  const shareUrl = (x: string) => `https://www.lego.com/en-us/product/e2e-early-${tag}-${x}`;
  const pubOf = (x: string, year: number) => Item.find({ storeId: houseId, seasonYear: year, productKey: productKey(shareUrl(x)), privateForKidId: null }).lean<{ _id: unknown; status: string; priceCents: number; name: string; productKey: string; favorite?: { source?: string } }[]>();
  const seedPub = async (x: string, status: "active" | "archived") =>
    String(
      (
        await Item.create({ storeId: houseId, seasonYear: Y, name: `Early Share ${x} ${tag}`, priceCents: 5000, inventory: 1000, status, retailer: "lego", productUrl: shareUrl(x), productKey: productKey(shareUrl(x)), favorite: { source: "request", checkedAt: new Date(DEC27.getTime() - 30 * DAY_MS), listPriceCents: 4500, taxShipCents: 300, bufferBps: 0, failCount: 0, addedBy: adminUser.id } })
      )._id,
    );
  const seedB = await seedPub("b", "active");
  const seedC = await seedPub("c", "archived");
  const shared: Record<string, { itemId: string; outcome: string } | undefined> = {};
  for (const x of ["a", "b", "c"]) {
    const kid = await mkKid(A, `Sh${x}`, true);
    await snapAt(A, kid, DEC27);
    const rid = String((await reqsOf(kid))[0]?._id);
    const r = await approvePhotoGift(adminUser.id, rid, input(dayOf(DEC28), { shareFavorite: true, productUrl: shareUrl(x), title: `Early Share ${x} ${tag}` }), { now: DEC28 });
    shared[x] = r.ok ? r.favorite : undefined;
    const priv = await Item.findById(String((await req(rid))?.itemId)).lean<{ seasonYear: number; privateForKidId: unknown }>();
    check(`share (${x}): the approval parks, and the PRIVATE item stays in the request's season ${N}`, r.ok && r.outcome === "parked" && priv?.seasonYear === N && String(priv.privateForKidId) === kid, JSON.stringify(r));
  }
  const [aY, bY, cY] = [await pubOf("a", Y), await pubOf("b", Y), await pubOf("c", Y)];
  check(`share (a) no listing yet: ONE new public listing in the calendar season ${Y} (shows on admin /shop at once)`, shared.a?.outcome === "created" && aY.length === 1 && String(aY[0]!._id) === shared.a.itemId && aY[0]!.status === "active" && aY[0]!.priceCents === PRICE, JSON.stringify(shared.a));
  check(`share (b) active listing in ${Y}: refreshed with the admin-checked price, still one listing`, shared.b?.outcome === "refreshed" && shared.b.itemId === seedB && bY.length === 1 && bY[0]!.priceCents === PRICE && bY[0]!.status === "active", JSON.stringify(shared.b));
  check(`share (c) listing an admin UN-SHARED in ${Y}: kept un-shared (the admin's decision wins)`, shared.c?.outcome === "kept_unshared" && shared.c.itemId === seedC && cY.length === 1 && cY[0]!.status === "archived" && cY[0]!.priceCents === 5000, JSON.stringify(shared.c));
  check(`share: NOTHING public was written into next season ${N}`, (await pubOf("a", N)).length + (await pubOf("b", N)).length + (await pubOf("c", N)).length === 0);
  const shareCopy = await copyElfShopCatalog(new Date(`${N}-01-02T18:00:00Z`), { itemIds: [shared.a?.itemId ?? "", seedB, seedC] });
  const [aN, bN, cN] = [await pubOf("a", N), await pubOf("b", N), await pubOf("c", N)];
  check(`Jan copy: (a) and (b) arrive in ${N} exactly once, with price + product + favorite fields`, shareCopy.status === "done" && [aN, bN].every((l) => l.length === 1 && l[0]!.priceCents === PRICE && l[0]!.status === "active" && l[0]!.favorite?.source === "request" && l[0]!.name.includes(tag)), JSON.stringify(shareCopy));
  check(`Jan copy: the un-shared (c) is NOT carried into ${N}`, cN.length === 0);
  await copyElfShopCatalog(new Date(`${N}-01-02T18:00:00Z`), { itemIds: [shared.a?.itemId ?? "", seedB, seedC] });
  check("Jan copy again: still exactly one each (no duplicates)", (await pubOf("a", N)).length === 1 && (await pubOf("b", N)).length === 1 && (await pubOf("c", N)).length === 0);

  // The parent area in the browser (real clock = closed week): the waiting gift says it is for next Christmas.
  await page.goto(`${base}/parent`);
  await page.waitForURL((u) => u.pathname.endsWith("/parent/pin"), { timeout: 60_000 }); // behind the PIN, closed week or not
  await hydrated(page);
  await page.fill('[name="pin"]', PIN);
  await page.click("main:visible button[type=submit]");
  await page.waitForURL((u) => u.pathname.endsWith("/parent"), { timeout: 60_000 });
  const w = page.locator(`main:visible [data-testid="snap-waiting-item"][data-id="${rMain}"]`);
  await w.waitFor({ timeout: 60_000 }).catch(() => {});
  check("parent area (browser): waiting gift says 'This one is for next Christmas'", (await w.count()) === 1 && (await w.innerText()).includes("This one is for next Christmas"));
  // The opt-in / highest-price page stays reachable in the closed week (it was never gated).
  check("parent's Snap a Gift permission page opens in the closed week", (await gate(page, `/parent/kids/${kMain}`)) === "open" && (await page.locator('main:visible [data-testid="snap-card"]').count()) === 1);

  // ── 4b. The admin PAGE (optional: needs the admin dev server) ───────────────────────────────────────────────────
  if (adminBase) {
    const s3 = await snapAt(A, kTime, DEC27); // one more waiting request to price through the page
    const rUi = String((await PhotoGiftRequest.findOne({ kidId: kTime, seasonYear: N }).lean())?._id);
    const ap3 = await (await browser.newContext()).newPage();
    ap3.on("pageerror", (e) => errors.push(e.message));
    await ap3.goto(`${adminBase}/signin`);
    const adminHydrated = () =>
      ap3.waitForFunction(() => {
        const b = [...document.querySelectorAll("main button")].filter((x) => x.checkVisibility());
        return b.length > 0 && b.every((x) => !(x as HTMLButtonElement).disabled);
      }, undefined, { timeout: 60_000 });
    await adminHydrated();
    await ap3.fill('[name="email"]', adminUser.email);
    await ap3.fill('[name="password"]', adminUser.password);
    await ap3.fill('[name="code"]', await adminUser.nextCode());
    await ap3.click("main:visible button[type=submit]");
    await ap3.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });
    await ap3.goto(`${adminBase}/photo-gifts`);
    await ap3.locator('main:visible [data-testid="early-window"]').waitFor({ timeout: 60_000 });
    check("admin page: says early snaps can be priced now (not the 'season shut' error)", s3.ok && (await ap3.locator('main:visible [data-testid="early-window"]').innerText()).includes("Children can already snap gifts for next Christmas"));
    const row = ap3.locator(`main:visible li[data-testid="photo-request"][data-id="${rUi}"]`);
    check("admin page: the row is marked 'For next Christmas'", (await row.locator('[data-testid="early-snap"]').innerText()).includes("For next Christmas"));
    const form = row.locator('[data-testid="approve-form"]');
    await adminHydrated();
    await row.locator('[data-testid="manual"] summary').click(); // the long form (2026-12-26: folded away)
    await form.locator('[name="retailer"]').selectOption("lego");
    await form.locator('[name="productUrl"]').fill(FAKE_FIND.good[0].url);
    await form.locator('[name="title"]').fill(`Early UI ${tag}`);
    await form.locator('[name="listPrice"]').fill("20.00");
    await form.locator('[name="exactMatch"]').check();
    await form.locator('[name="shareFavorite"]').uncheck();
    await form.locator('[name="ageSuitable"]').check();
    await form.locator('[name="notBlocked"]').check();
    await form.locator('[name="recallCheckedOn"]').fill(today);
    await form.getByRole("button", { name: "Approve and price" }).click();
    const readyRow = ap3.locator(`main:visible [data-testid="ready"] li[data-id="${rUi}"]`);
    await readyRow.waitFor({ timeout: 90_000 });
    check("admin page: approved → the row moves to 'Priced, waiting' (parked), not to 'Added'", (await req(rUi))?.status === "ready_needs_magic" && (await wishesOf(kTime, N)) === 0);
    check("admin page: the parked row keeps the 'For next Christmas' mark", (await readyRow.locator('[data-testid="early-snap"]').count()) === 1);
    await ap3.goto(`${adminBase}/es/photo-gifts`);
    await ap3.locator(`main:visible li[data-id="${rUi}"] [data-testid="early-snap"]`).waitFor({ timeout: 60_000 });
    check("admin page (Spanish): 'Para la próxima Navidad'", (await ap3.locator(`main:visible li[data-id="${rUi}"] [data-testid="early-snap"]`).innerText()).includes("Para la próxima Navidad"));
    await PhotoGiftRequest.collection.deleteOne({ _id: oid(rUi) }); // keep kTime's timer checks below simple
    await Item.collection.deleteMany({ privateForKidId: oid(kTime) });
  }

  // ── 5. The daily expiry in the closed week and on Jan 1 keeps early snaps ───────────────────────────────────────
  const ex28 = await expirePhotoGifts(DEC28, { kidIds: kids.map(String) });
  check(`expiry on Dec 28: only the ${Y} leftover closes; every early snap stays`, ex28.expired === 1 && (await req(rOld))?.status === "expired" && (await PhotoGiftRequest.countDocuments({ kidId: trusted({ $in: kids }), seasonYear: N, status: trusted({ $in: ["expired", "rejected", "cancelled"] }) })) === 0, JSON.stringify(ex28));
  check("Jan 1 before the reset: the new season waits ('resetting')", (await stateAt(JAN1)) === "resetting");
  const exJan1 = await expirePhotoGifts(JAN1, { kidIds: kids.map(String) });
  check("expiry on Jan 1 (resetting): nothing closes", exJan1.expired === 0 && (await req(rMain))?.status === "ready_needs_magic" && (await req(rYes))?.status === "ready_needs_magic", JSON.stringify(exJan1));
  check("Jan 1 (resetting): 'Try adding now' is still 'parked'", (await retryPhotoGift(adminUser.id, rMain, JAN1)) === "parked");
  // Decision: snapping stays allowed while the reset runs; the request belongs to the new year (no year jump).
  const jan1Snap = await snapAt(A, kTime, JAN1);
  const rTime = String((await PhotoGiftRequest.findOne({ kidId: kTime, seasonYear: N }).lean())?._id);
  check(`Jan 1 while resetting: a snap is accepted and stored for ${N}`, jan1Snap.ok && (await req(rTime))?.seasonYear === N, JSON.stringify(jan1Snap));
  check("Jan 1 while resetting: approval still parks", ((r) => r.ok && r.outcome === "parked")(await approvePhotoGift(adminUser.id, rTime, input(dayOf(JAN1)), { now: JAN1 })));

  // ── 6. The Jan 1 reset leaves early snaps alone ─────────────────────────────────────────────────────────────────
  const beforeReset = JSON.stringify([await req(rMain), await Item.findById(String(parked?.itemId)).lean()]);
  const reset = await runSeasonReset(JAN1);
  check("the Jan 1 reset ran and finished", reset.ok && reset.seasonYear === Y && reset.done, JSON.stringify(reset));
  check("reset: last season's magic is gone (0), with its ledger row", (await balance(kMain)) === 0 && (await Transaction.countDocuments({ kidId: kMain, type: "season_reset", seasonYear: Y })) === 1);
  check("reset: the early request and its private item are byte-for-byte unchanged", JSON.stringify([await req(rMain), await Item.findById(String(parked?.itemId)).lean()]) === beforeReset);
  check("after the reset the new season is open", (await stateAt(JAN1)) === "open");
  check(`reset: every early request is still waiting`, (await PhotoGiftRequest.countDocuments({ kidId: trusted({ $in: kids }), seasonYear: N, status: trusted({ $in: ["pending_admin", "pending_parent", "ready_needs_magic"] }) })) === (await PhotoGiftRequest.countDocuments({ kidId: trusted({ $in: kids }), seasonYear: N })));

  // ── 7. The season is open: every money rule is checked at ADD time ──────────────────────────────────────────────
  await realClock.open(); // the engine also checks the real clock once (see the header)
  check("real clock: open (for the engine's own check)", (await getSeasonState()).phase === "open");
  const r0 = await retryReadyPhotoGifts(JAN6, { kidIds: [kMain] });
  check("Jan 6, no Christmas Magic yet: the daily retry tries it and adds nothing", r0.tried === 1 && r0.added === 0 && r0.rejected === 0 && (await req(rMain))?.status === "ready_needs_magic", JSON.stringify(r0));
  const tilesOpen = await kidSnapTiles(A.parent, kMain, JAN6);
  check("open season: the tile now says how much Christmas Magic is needed (the whole price)", tilesOpen[0]?.kind === "needsMagic" && tilesOpen[0].needCentipoints === PRICE, JSON.stringify(tilesOpen));
  await credit(A, kMain, 15_000, new Date(`${N}-01-01T18:00:00Z`)); // a tip on Jan 1
  const r1 = await retryReadyPhotoGifts(JAN6, { kidIds: [kMain] });
  check("Jan 6: the Jan 1 tip is only 5 days old (7-day hold) → still not added", r1.added === 0 && (await req(rMain))?.status === "ready_needs_magic", JSON.stringify(r1));
  const r2 = await retryReadyPhotoGifts(JAN9, { kidIds: [kMain] });
  const added = await req(rMain);
  check("Jan 9: enough BACKED magic → the daily retry adds it", r2.added === 1 && added?.status === "added", JSON.stringify(r2));
  // Soft prices (owner 2026-12-25, rules 7 + 8): the price was typed in December, two weeks ago. No second manual
  // pricing is needed, but the gift is not secured blind either: it holds all its Magic and waits for a price check.
  type WishLite = { seasonYear: number; status: string; fundedCentipoints: number; costCentipoints: number; itemId: unknown; priceCheckSince?: Date };
  const wishOf = () => WishListItem.findById(String(added?.wishListItemId)).lean<WishLite>();
  const waitingWish = await wishOf();
  check(`the gift is on the ${N} list with all its Magic at the server price, waiting for a price check (the December price is 2 weeks old)`, waitingWish?.seasonYear === N && waitingWish.status === "active" && waitingWish.fundedCentipoints === PRICE && waitingWish.costCentipoints === PRICE && !!waitingWish.priceCheckSince, JSON.stringify(waitingWish));
  const earlyCheck = await runPriceChecks(JAN9, { client: fakeVisionClient(), itemIds: [String(waitingWish?.itemId)] });
  const wish = await wishOf();
  check("the priority price check runs (no admin work) and the gift is fully funded at the validated price", earlyCheck.priority === 1 && earlyCheck.same === 1 && wish?.status === "fully_funded" && wish.fundedCentipoints === PRICE && wish.costCentipoints === PRICE, JSON.stringify({ earlyCheck, wish }));
  check("magic was taken only now: 150 - 118.79", (await balance(kMain)) === 15_000 - PRICE);
  check("added by the daily job (no actor)", !!(await AuditLog.findOne({ targetId: rMain, action: "photo_gift.add", actorUserId: null }).lean()));
  // The parent's max, set AFTER parking, is enforced at add time.
  const dMax = await snapAt(A, kMax, JAN6);
  const rMax = String((await reqsOf(kMax))[0]?._id);
  check("(a request for the parent's-max check)", dMax.ok && (await req(rMax))?.seasonYear === N);
  await PhotoGiftRequest.collection.updateOne({ _id: oid(rMax) }, { $set: { createdAt: DEC27 } });
  // Priced while the season is open but with too little magic → waits; then the parent sets a max below the price.
  const apMax = await approvePhotoGift(adminUser.id, rMax, input(dayOf(JAN6)), { now: JAN6 });
  check("open season, no backed magic: priced and waiting (needsMagic)", apMax.ok && apMax.outcome === "needsMagic", JSON.stringify(apMax));
  await credit(A, kMax, 15_000, new Date(`${N}-01-01T18:00:00Z`));
  await Kid.updateOne({ _id: kMax }, { $set: { photoGiftMaxCents: 5000 } });
  const rMaxTry = await retryReadyPhotoGifts(JAN9, { kidIds: [kMax] });
  check("parent's max is checked at add time → rejected (over_parent_max), nothing spent", rMaxTry.rejected === 1 && (await req(rMax))?.rejectReason === "over_parent_max" && (await balance(kMax)) === 15_000 && (await wishesOf(kMax, N)) === 0, JSON.stringify(rMaxTry));
  // The parent's Yes from the closed week is an ordinary waiting gift now.
  check("the closed-week Yes is tried by the daily retry like any other (no magic: waits)", ((t) => t.tried === 1 && t.added === 0)(await retryReadyPhotoGifts(JAN9, { kidIds: [kYes] })) && (await req(rYes))?.status === "ready_needs_magic");

  // ── 8. Timers of an early snap count from Jan 1 ─────────────────────────────────────────────────────────────────
  // kTime: one request priced on Jan 1 (ready). Add a pending one snapped on Dec 27.
  const [pend] = await PhotoGiftRequest.create([{ familyId: A.fam._id, kidId: kTime, seasonYear: N, status: "pending_admin", ai: { category: "toy", screenPhoto: false, brand: "B", productName: "Timer", visibleIdentifiers: [], ageGrade: "6_8", confidence: "high" } }]);
  const rPend = String(pend!._id);
  await PhotoGiftRequest.collection.updateOne({ _id: pend!._id }, { $set: { createdAt: DEC27 } });
  await PhotoGiftRequest.collection.updateOne({ _id: oid(rTime) }, { $set: { "listing.capturedAt": DEC28 } }); // as if priced on Dec 28
  const jan1Start = new Date(`${N}-01-01T06:00:00Z`).getTime();
  const pendDue = new Date(jan1Start + PHOTO_GIFT_PENDING_DAYS * DAY_MS);
  const readyDue = new Date(jan1Start + PHOTO_GIFT_READY_DAYS * DAY_MS);
  const only = { kidIds: [kTime] };
  const e1 = await expirePhotoGifts(new Date(DEC27.getTime() + (PHOTO_GIFT_PENDING_DAYS + 1) * DAY_MS), only); // Jan 11: 15 days after the snap
  check(`Jan 11 (${PHOTO_GIFT_PENDING_DAYS + 1} days after the Dec 27 snap, 10 after Jan 1): NOT expired`, e1.expired === 0 && (await req(rPend))?.status === "pending_admin", JSON.stringify(e1));
  const e2 = await expirePhotoGifts(pendDue, only);
  check(`exactly ${PHOTO_GIFT_PENDING_DAYS} days after Jan 1 00:00 Central: still waiting`, e2.expired === 0, JSON.stringify(e2));
  const e3 = await expirePhotoGifts(new Date(pendDue.getTime() + 1000), only);
  check(`just past ${PHOTO_GIFT_PENDING_DAYS} days after Jan 1: the pending early snap expires`, e3.expired === 1 && (await req(rPend))?.status === "expired" && (await req(rTime))?.status === "ready_needs_magic", JSON.stringify(e3));
  const e4 = await expirePhotoGifts(new Date(DEC28.getTime() + (PHOTO_GIFT_READY_DAYS + 1) * DAY_MS), only); // 31 days after pricing, 27 after Jan 1
  check(`${PHOTO_GIFT_READY_DAYS + 1} days after the Dec 28 pricing (27 after Jan 1): the priced one is NOT expired`, e4.expired === 0, JSON.stringify(e4));
  const e5 = await expirePhotoGifts(new Date(readyDue.getTime() + 1000), only);
  check(`just past ${PHOTO_GIFT_READY_DAYS} days after Jan 1: the priced early snap expires`, e5.expired === 1 && (await req(rTime))?.status === "expired", JSON.stringify(e5));

  // ── 9. Odd data (review fix): a request dated in a FUTURE season is not retried and is closed by the expiry ─────
  const [odd] = await PhotoGiftRequest.create([{ familyId: A.fam._id, kidId: kTime, seasonYear: N + 1, status: "ready_needs_magic", ai: { category: "toy", screenPhoto: false, brand: "B", productName: "Future one", visibleIdentifiers: [], ageGrade: "6_8", confidence: "high" } }]);
  const oddTry = await retryReadyPhotoGifts(JAN9, only);
  check(`open season ${N}: a request dated ${N + 1} is NOT tried by the daily retry`, oddTry.tried === 0 && (await req(String(odd!._id)))?.status === "ready_needs_magic", JSON.stringify(oddTry));
  const oddEx = await expirePhotoGifts(JAN9, only);
  check(`open season ${N}: the expiry closes the request dated ${N + 1}`, oddEx.expired === 1 && (await req(String(odd!._id)))?.status === "expired", JSON.stringify(oddEx));

  check("no browser errors", errors.length === 0, errors.slice(0, 3).join(" || "));
  await AuditLog.collection.deleteMany({ actorUserId: oid(adminUser.id) });
  await User.collection.deleteOne({ _id: oid(adminUser.id) });
} catch (e) {
  check("ran to the end", false, e instanceof Error ? (e.stack ?? e.message).split("\n").slice(0, 4).join(" | ") : String(e));
} finally {
  await browser.close();
  const reqIds = (await PhotoGiftRequest.collection.find({ kidId: { $in: kids } }).project({ _id: 1 }).toArray()).map((r) => r._id);
  await WishListItem.collection.deleteMany({ kidId: { $in: kids } });
  await Transaction.collection.deleteMany({ kidId: { $in: kids } });
  await Payment.collection.deleteMany({ stripePaymentIntentId: { $in: piIds } });
  await Item.collection.deleteMany({ privateForKidId: { $in: kids } });
  await Item.collection.deleteMany({ storeId: oid(houseId), privateForKidId: null, "favorite.source": "request", createdAt: { $gte: startedAt }, name: { $regex: tag } });
  await PhotoGiftRequest.collection.deleteMany({ kidId: { $in: kids } });
  await AuditLog.collection.deleteMany({ $or: [{ actorUserId: { $in: [A.user._id, B.user._id] } }, { targetId: { $in: [...kids, ...reqIds] } }] });
  await User.collection.deleteMany({ email: { $regex: `^e2e-early-admin-${tag}@` } });
  if (!houseBefore) await Store.collection.deleteOne({ _id: oid(houseId) });
  await Kid.collection.deleteMany({ _id: { $in: kids } });
  await Family.collection.deleteMany({ _id: { $in: [A.fam._id, B.fam._id] } });
  await User.collection.deleteMany({ _id: { $in: [A.user._id, B.user._id] } });
  await RateLimit.collection.deleteMany({ key: { $regex: `^bonus-start:(${A.parent.id}|${B.parent.id})|^payup-start:(${A.parent.id}|${B.parent.id})` } });
  await restore();
  const back = await Kid.find({ _id: trusted({ $in: savedBalances.map((s) => s._id) }) }).select("availableCentipoints").lean<{ _id: unknown; availableCentipoints: number }[]>();
  console.log(`(restored ${back.filter((b) => b.availableCentipoints === savedBalances.find((s) => String(s._id) === String(b._id))?.availableCentipoints).length}/${savedBalances.length} saved balance(s))`);
  await restoreGiftWrap();
  await mongoose.disconnect();
}
process.exit(report());
