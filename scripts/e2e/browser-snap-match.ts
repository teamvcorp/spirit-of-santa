/**
 * Real-browser E2E (Edge) for the BARCODE MATCH (docs/plans/upc-match.md Part B). FAKE vision client only (no real
 * Anthropic call): the fake answers by the JPEG's WIDTH, and width 311 is "a barcode, good number, no name"
 * (packages/vision/src/fake.ts, FAKE_UPC.good).
 *
 * Owner's rule (2026-12-25): a snapped barcode that is already on a toy in the Elf Shop is an ORDINARY Elf Shop gift
 * for that child: same Christmas Magic, slot, parent-maximum, price and secure rules as tapping "Add" on that Kids'
 * favorite. No admin step, no request row, no private item.
 *
 * Covers:
 *  - added (browser + service): ONE wish row on the PUBLIC item, no PhotoGiftRequest, no private item, one
 *    `photo_gift.match` audit row without the number, the "gift added" email once, the daily counter keeps its hit;
 *  - added with an old price check: the gift waits for the price check ("checking the price");
 *  - already listed (second snap; and an open request with the same barcode): fixed line, nothing stored;
 *  - cannot be added right now (not enough backed Christmas Magic, over the parent's maximum, list full): nothing
 *    stored, the friendly line + a link to the toy's own gift page (which explains why);
 *  - NO match = today's pending_admin request, unchanged: no holder, two holders (also when one is un-shared),
 *    hidden, un-shared, sold out;
 *  - the "picture of the present" button NEVER matches; the early window NEVER matches;
 *  - kill switch off or the parent's consent stale (also when it changes DURING the AI call) = no add;
 *  - the child never sees the barcode number; Spanish line.
 *
 *   family dev server on :3010 started with SOS_FAKE_VISION=1:
 *   node --conditions=react-server --env-file=apps/family/.env.local --env-file=apps/admin/.env.local \
 *        scripts/e2e/browser-snap-match.ts http://localhost:3010
 *
 * *_dev database only. Saves and RESTORES in `finally`: this year's Season document, the platform settings document
 * and every `snap:*` rate-limit counter. Removes everything it created (items by this run's tag, wish rows, requests,
 * audit rows, the family). The fake barcode number is FIXED and other snap scripts use it on the same dev database,
 * so it is taken off every item at the start AND in `finally`.
 *
 * THE SEASON: this script opens the season by writing BOTH the freeze date and the close date into the future. The
 * older snap scripts only move the freeze date, which is enough in December but not from December 26 on (the season is
 * then "closed" by its close date, whatever the freeze date says). The early-window case then closes it again on
 * purpose (close date = today).
 */
import { randomBytes } from "node:crypto";
import mongooseLib from "mongoose";
import sharp from "sharp";
import { chromium, type Page } from "playwright-core";
import { hashSecret } from "@repo/auth/password";
import { AuditLog, connectDb, Family, Item, Kid, Payment, PhotoGiftRequest, PlatformSettings, RateLimit, Season, Store, Transaction, User, WishListItem } from "@repo/db";
import { addToShop, findShopItemByBarcode } from "@repo/families/elf-shop";
import { submitSnap } from "@repo/families/photo-gifts";
import { snapMatchGate } from "@repo/families/snap-match";
import { PHOTO_GIFTS_CONSENT_VERSION } from "@repo/lib/photo-gifts";
import { calendarDateIn, getSeasonYear, isoDay } from "@repo/lib/season";
import { DAY_MS } from "@repo/lib/time";
import { ensureHouseStore, getHouseStoreId } from "@repo/stores/house-store";
import { getSeasonState } from "@repo/stores/season";
import { FAKE_UPC, fakeVisionClient, FAKE_VISION_WIDTHS as W, type VisionMessagesClient } from "@repo/vision";
import { addToList } from "@repo/wishlists/engine";
import { makeChecks, noGiftWrap } from "./lib.ts";

const [base] = process.argv.slice(2);
if (!base) throw new Error("usage: browser-snap-match.ts <familyUrl>");
const { check, report } = makeChecks();
// Starts with a letter: an all-digit tag at the end of a LEGO link would read as a set number (productKey).
const tag = `m${randomBytes(4).toString("hex")}`;
const year = getSeasonYear(new Date());
const oid = (s?: string) => new mongooseLib.Types.ObjectId(s);
const PW = `e2e match ${randomBytes(6).toString("hex")}`;
const UPC = FAKE_UPC.good;
const fake = fakeVisionClient();

const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
const restoreGiftWrap = await noGiftWrap(); // amounts below are plain prices; put back last in `finally`
await Store.init();
await Item.init();

// ── Save what we change (restored in finally) ────────────────────────────────────────────────────────────────────
const savedSeason = await Season.collection.findOne({ year });
const savedSettings = await PlatformSettings.collection.findOne({ key: "platform" });
const savedSnapLimits = await RateLimit.collection.find({ key: { $regex: "^snap:" } }).toArray();
const restore = async () => {
  await Season.collection.deleteOne({ year });
  if (savedSeason) await Season.collection.insertOne(savedSeason);
  await PlatformSettings.collection.deleteOne({ key: "platform" });
  if (savedSettings) await PlatformSettings.collection.insertOne(savedSettings);
  await RateLimit.collection.deleteMany({ key: { $regex: "^snap:" } });
  if (savedSnapLimits.length) await RateLimit.collection.insertMany(savedSnapLimits);
};
/** The fixed fake number must never stay on an item: other snap scripts expect "no match" for width 311. */
const unbindFake = () => Item.collection.updateMany({ upc: UPC }, { $unset: { upc: "" } });
const inDays = (d: number) => isoDay(calendarDateIn(new Date(Date.now() + d * DAY_MS)));
const switchTo = (on: boolean) => PlatformSettings.collection.updateOne({ key: "platform" }, { $set: { key: "platform", photoGiftsEnabled: on } }, { upsert: true });
const openSeason = () => Season.collection.updateOne({ year }, { $set: { year, freezeDate: inDays(20), closeDate: inDays(30), forceFrozen: false } }, { upsert: true });
const closeSeason = () => Season.collection.updateOne({ year }, { $set: { year, freezeDate: inDays(-25), closeDate: inDays(0), forceFrozen: false } }, { upsert: true });
await openSeason();
await switchTo(true);
await RateLimit.collection.deleteMany({ key: { $regex: "^snap:" } }); // fresh daily counters for this run (put back in finally)
await unbindFake();
if ((await getSeasonState()).phase !== "open") {
  await restore();
  await restoreGiftWrap();
  throw new Error("could not open the season in the dev DB (freeze + close date in the future did not give phase 'open')");
}

// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────────────────────────
const houseBefore = await getHouseStoreId();
const houseId = (await ensureHouseStore()).storeId;
const adminId = String(oid()); // addToShop only needs an id for its audit rows (the admin pages have their own E2E)
const user = await User.create({ email: `e2e-match-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(PW), role: "parent", status: "active" });
const fam = await Family.create({ ownerUserId: user._id, familyName: `Match${tag}`, consent: { version: "test", acceptedAt: new Date() } });
await User.updateOne({ _id: user._id }, { $set: { familyId: fam._id } });
const parent = { id: String(user._id), familyId: String(fam._id) };
const kids: mongooseLib.Types.ObjectId[] = [];
const piIds: string[] = [];
const CONSENT = { enabledAt: new Date(), consentVersion: PHOTO_GIFTS_CONSENT_VERSION, byUserId: user._id };
const mkKid = async (name: string, extra: Record<string, unknown> = {}) => {
  const k = await Kid.create({ familyId: fam._id, firstName: `${name}${tag}`, birthYear: 2017, displayName: `${name[0]}.`, itemCap: 5, registration: { status: "registered", registeredAt: new Date(), method: "card" }, photoGifts: CONSENT, ...extra });
  kids.push(k._id);
  return String(k._id);
};
/** Backed Christmas Magic: a tip 10 days old (past the 7-day hold), ledger row + balance (snap-money.ts pattern). */
const credit = async (kidId: string, cp: number) => {
  const at = new Date(Date.now() - 10 * DAY_MS);
  const pi = `pi_e2ematch${randomBytes(6).toString("hex")}`;
  piIds.push(pi);
  const cents = Math.ceil((cp * 150) / 100);
  await Payment.collection.insertOne({ stripePaymentIntentId: pi, livemode: false, purpose: "tip", status: "succeeded", seasonYear: year, kidId: oid(kidId), familyId: fam._id, fulfilment: "credited", pointsCreditedCentipoints: cp, amountCents: cents, currency: "usd", refundedCents: 0, succeededAt: at, createdAt: at, updatedAt: at });
  await Transaction.collection.insertOne({ kidId: oid(kidId), familyId: fam._id, seasonYear: year, type: "earn_tip", amountCentipoints: cp, cents, stripePaymentIntentId: pi, idempotencyKey: `stripe:pi:${pi}`, createdAt: at });
  await Kid.updateOne({ _id: kidId }, { $inc: { availableCentipoints: cp } });
};
const rich = async (name: string, extra: Record<string, unknown> = {}) => {
  const k = await mkKid(name, extra);
  await credit(k, 15_000);
  return k;
};

const TODAY = isoDay(calendarDateIn(new Date()));
const lego = (slug: string) => `https://www.lego.com/en-us/product/${slug}-${tag}`;
const shopInput = (over: Record<string, unknown>) => ({ retailer: "lego", taxShipCents: 0, imageUrl: "", notBlocked: true, inStock: true, recallCheckedOn: TODAY, ageGrade: "6_8", ...over });
const TOY = `Match Robot ${tag}`;
const TOY_ES = `Robot igual ${tag}`;
// T1 = the toy that carries the barcode (saved by the admin's "Add to shop" box, Part A). T2 = another toy, no number.
const ad1 = await addToShop(adminId, shopInput({ productUrl: lego("match-robot"), title: TOY, titleEs: TOY_ES, listPriceCents: 2000, upc: UPC }));
const ad2 = await addToShop(adminId, shopInput({ productUrl: lego("other-kit"), title: `Other Kit ${tag}`, titleEs: "", listPriceCents: 900 }));
const T1 = ad1.ok ? ad1.itemId : "";
const T2 = ad2.ok ? ad2.itemId : "";

// One child per story, so no case inherits another one's gifts or Christmas Magic.
const kAdd = await rich("Ada"); // browser: added, then already listed
const kPoor = await mkKid("Bo"); // no Christmas Magic: "in the Elf Shop" + link
const kSvc = await rich("Cy"); // service: added + email + audit
const kOld = await rich("Di"); // added while the price check is old
const kMax = await rich("Eli", { photoGiftMaxCents: 100 }); // parent's maximum $1
const kFull = await rich("Fay", { itemCap: 1 }); // list fills during the AI call
const kNorm = await rich("Gus"); // every "no match → normal request" case
const kRace = await rich("Hal"); // switch / consent change during the AI call
const kEarly = await rich("Ivy"); // the early window
const kNoConsent = await rich("Jo", { photoGifts: undefined }); // never opted in (gate check)

const jpegOf = (width: number) => sharp({ create: { width, height: 200, channels: 3, background: { r: 200, g: 30, b: 40 } } }).jpeg().toBuffer();
const blobOf = async (width: number) => new Blob([new Uint8Array(await jpegOf(width))], { type: "image/jpeg" });
/** A TEST-NET-3 address per call: never a real visitor's counter, and the per-IP daily limit is never the reason. */
const ip = () => `203.0.113.${1 + (randomBytes(1)[0]! % 250)}`;
const resetCounters = () => RateLimit.collection.deleteMany({ key: { $regex: "^snap:(kid|family):" } });
const kidCount = async (k: string) => (await RateLimit.collection.find({ key: `snap:kid:${k}` }).toArray()).reduce((n, d) => n + (d.count as number), 0);
const snap = async (k: string, mode: "barcode" | "product", client: VisionMessagesClient = fake) => {
  await resetCounters();
  return submitSnap(parent, k, await blobOf(W.barcodeOnly), { ip: ip(), client, mode });
};
/** The fake, but `during()` runs WHILE the "AI call" is in flight (a parent or an admin acting meanwhile). */
const racing = (during: () => Promise<unknown>): VisionMessagesClient => ({
  beta: { messages: { create: async (body) => (await during(), fake.beta.messages.create(body)) } },
});
const wishes = (k: string) => WishListItem.find({ kidId: k }).lean<{ _id: unknown; itemId: unknown; status: string; soft?: boolean; photoRequestId?: unknown; priceCheckSince?: Date | null; fundedCentipoints: number; costCentipoints: number }[]>();
const requests = (k: string) => PhotoGiftRequest.find({ kidId: k }).lean<{ _id: unknown; status: string; seasonYear: number; ai?: { upc?: string } }[]>();
const privateItems = (k: string) => Item.countDocuments({ privateForKidId: k });
const matchAudits = (k: string) => AuditLog.find({ action: "photo_gift.match", targetId: k }).lean<{ details?: Record<string, unknown> }[]>();
const clearRequests = (k: string) => PhotoGiftRequest.deleteMany({ kidId: k });
/** "Nothing stored": no wish row, no request, no private item, no match audit row. */
const nothingStored = async (k: string) => (await wishes(k)).length === 0 && (await requests(k)).length === 0 && (await privateItems(k)) === 0 && (await matchAudits(k)).length === 0;
/** Today's normal path: exactly one pending_admin request holding the checked number, and NO gift. */
const normalRequest = async (k: string, r: Awaited<ReturnType<typeof submitSnap>>) => {
  const reqs = await requests(k);
  return r.ok && !r.match && reqs.length === 1 && reqs[0]!.status === "pending_admin" && reqs[0]!.ai?.upc === UPC && (await wishes(k)).length === 0 && (await matchAudits(k)).length === 0;
};
const itemSet = (id: string, set: Record<string, unknown>) => Item.collection.updateOne({ _id: oid(id) }, { $set: set });

const browser = await chromium.launch({ channel: "msedge", headless: true });
const errors: string[] = [];
const hydrated = (p: Page) =>
  p.waitForFunction(() => {
    const b = [...document.querySelectorAll("main button[type=submit]")].filter((x) => x.checkVisibility());
    return b.length > 0 && b.every((x) => !(x as HTMLButtonElement).disabled);
  }, undefined, { timeout: 60_000 });

try {
  check("setup: two Elf Shop toys, the first one carries the barcode (saved by an admin)", ad1.ok && ad2.ok && !!T1 && !!T2, JSON.stringify([ad1, ad2]));
  const t1 = await Item.findById(T1).lean<{ priceCents: number; upc?: string; privateForKidId?: unknown; seasonYear: number }>();
  check("setup: the holder is a PUBLIC item of this season", t1?.upc === UPC && t1.privateForKidId == null && t1.seasonYear === year);
  check("lookup: exactly one holder on sale → that item, with its public names", ((f) => f?.id === T1 && f.name === TOY && f.nameEs === TOY_ES)(await findShopItemByBarcode(houseId, year, UPC)));

  const page = await (await browser.newContext()).newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${base}/signin`);
  await hydrated(page);
  await page.fill('[name="email"]', user.email);
  await page.fill('[name="password"]', PW);
  await page.click("main:visible button[type=submit]");
  await page.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });

  const snapReady = () => page.waitForFunction(() => !(document.querySelector('main [data-testid="snap-input-barcode"]') as HTMLInputElement | null)?.disabled, undefined, { timeout: 60_000 });
  /** Upload a picture with one of the two camera buttons and wait for a NEW answer. */
  const upload = async (kid: string, input: "snap-input-barcode" | "snap-input", es = false) => {
    await resetCounters();
    await page.goto(`${base}${es ? "/es" : ""}/kids/${kid}/snap`);
    await page.locator(`main:visible [data-testid="${input}"]`).waitFor({ state: "attached", timeout: 60_000 });
    await snapReady();
    const form = page.locator('main:visible [data-testid="snap-form"]');
    const before = (await form.getAttribute("data-nonce")) ?? "";
    await page.locator(`main:visible [data-testid="${input}"]`).setInputFiles({ name: "w311.jpg", mimeType: "image/jpeg", buffer: await jpegOf(W.barcodeOnly) });
    await page.waitForFunction((b) => {
      const f = document.querySelector('main [data-testid="snap-form"]');
      return !!f && (f.getAttribute("data-nonce") ?? "") !== b && !!f.querySelector('[data-testid="snap-error"], [data-testid="snap-sent"]');
    }, before, { timeout: 60_000 });
    const sent = page.locator('main:visible [data-testid="snap-sent"]');
    const has = (await sent.count()) > 0;
    return { match: has ? await sent.getAttribute("data-match") : null, text: has ? await sent.innerText() : await page.locator('main:visible [data-testid="snap-error"]').innerText(), html: await page.content() };
  };

  // ── 1. ADDED, in the browser: the barcode button, the real page, the real upload ───────────────────────────────
  const b1 = await upload(kAdd, "snap-input-barcode");
  check("browser, barcode button + a bound toy: the answer is 'added' with the toy's public name", b1.match === "added" && b1.text.includes("Santa's elves know this present") && b1.text.includes(TOY) && b1.text.includes("on your wish list"), JSON.stringify([b1.match, b1.text]));
  check("…and the page never shows the barcode number", !b1.html.includes(UPC));
  const w1 = await wishes(kAdd);
  check("ONE wish row, for the PUBLIC item, an ordinary Kids' favorite row (soft price, no request link), secured at once", w1.length === 1 && String(w1[0]!.itemId) === T1 && w1[0]!.soft === true && w1[0]!.photoRequestId == null && w1[0]!.status === "fully_funded" && w1[0]!.fundedCentipoints === w1[0]!.costCentipoints, JSON.stringify(w1));
  check("NO PhotoGiftRequest and NO private item for the child", (await requests(kAdd)).length === 0 && (await privateItems(kAdd)) === 0);
  const a1 = await matchAudits(kAdd);
  check("one photo_gift.match audit row: outcome, item, wish row, season, button; ids/enums/booleans only", a1.length === 1 && a1[0]!.details?.outcome === "added" && a1[0]!.details.itemId === T1 && a1[0]!.details.wishListItemId === String(w1[0]?._id) && a1[0]!.details.seasonYear === year && a1[0]!.details.mode === "barcode" && a1[0]!.details.barcode === true && a1[0]!.details.waitingForPrice === false, JSON.stringify(a1));
  check("…the audit row never holds the barcode number, and no 'submit' row was written (no request)", !JSON.stringify(a1).includes(UPC) && (await AuditLog.countDocuments({ action: "photo_gift.submit", "details.kidId": kAdd })) === 0);
  check("the daily picture limit counts the matched snap exactly like any other (1 of the child's 3)", (await kidCount(kAdd)) === 1, String(await kidCount(kAdd)));
  await page.goto(`${base}/kids/${kAdd}`);
  await page.locator('main:visible [data-testid="wish-count"]').waitFor({ timeout: 60_000 });
  check("the child's wish list shows the toy, and no 'elves are checking' tile", (await page.locator("main:visible").innerText()).includes(TOY) && (await page.locator('main:visible [data-testid="snap-tile"]').count()) === 0);

  // ── 2. ALREADY LISTED: the same barcode again ──────────────────────────────────────────────────────────────────
  const b2 = await upload(kAdd, "snap-input-barcode");
  check("browser, same barcode again: 'already on your wish list or on its way', nothing more stored", b2.match === "listed" && b2.text.includes("already on your wish list") && (await wishes(kAdd)).length === 1 && (await requests(kAdd)).length === 0 && (await matchAudits(kAdd)).length === 1, JSON.stringify([b2.match, b2.text]));

  // ── 3. CANNOT BE ADDED RIGHT NOW: not enough backed Christmas Magic ────────────────────────────────────────────
  const b3 = await upload(kPoor, "snap-input-barcode");
  const link = page.locator('main:visible [data-testid="snap-match-link"]');
  check("browser, no Christmas Magic: the friendly 'in the Elf Shop' line with the toy's name", b3.match === "inShop" && b3.text.includes(TOY) && b3.text.includes("can't go on your wish list right now"), JSON.stringify([b3.match, b3.text]));
  check("…a link to that toy's own gift page", (await link.count()) === 1 && ((await link.getAttribute("href")) ?? "").endsWith(`/kids/${kPoor}/gifts/${T1}`));
  check("…and NOTHING stored (no wish row, no request, no private item, no audit row)", await nothingStored(kPoor));
  await link.click();
  await page.waitForURL((u) => u.pathname.endsWith(`/kids/${kPoor}/gifts/${T1}`), { timeout: 60_000 });
  await page.locator('main:visible [data-testid="gift-cost"]').waitFor({ timeout: 60_000 });
  check("the gift page explains why (needs more Christmas Magic that is ready to use)", (await page.locator("main:visible").innerText()).includes("needs more Christmas Magic that is ready to use"));
  check("the gift page never shows the barcode number either", !(await page.content()).includes(UPC));

  // ── 4. The "picture of the present" button NEVER matches (browser) ─────────────────────────────────────────────
  const b4 = await upload(kPoor, "snap-input");
  check("browser, the PRESENT button with the same picture: the normal 'elves are checking' answer, a normal request", b4.match === "" && b4.text.includes("Santa's elves are checking your gift") && (await normalRequest(kPoor, { ok: true })), JSON.stringify([b4.match, b4.text]));
  // …and while that request waits, the barcode button answers "on its way" (same number): nothing is added twice.
  const b4b = await snap(kPoor, "barcode");
  check("an open request with the SAME barcode → 'listed', nothing more stored", b4b.ok && b4b.match?.kind === "listed" && (await requests(kPoor)).length === 1 && (await wishes(kPoor)).length === 0, JSON.stringify(b4b));
  await clearRequests(kPoor);

  // ── 5. Spanish (last browser step: /es sets the locale cookie) ─────────────────────────────────────────────────
  const b5 = await upload(kPoor, "snap-input-barcode", true);
  check("Spanish: the line uses the toy's Spanish name and the glossary terms", b5.match === "inShop" && b5.text.includes(TOY_ES) && b5.text.includes("Tienda de los duendes") && b5.text.includes("lista de deseos") && !b5.html.includes(UPC), JSON.stringify([b5.match, b5.text]));
  check("no page errors in the browser", errors.length === 0, errors.join(" | "));

  // ── 6. ADDED, service: the parent's email (printed outside production, never sent) ─────────────────────────────
  const printed: string[] = [];
  const realInfo = console.info;
  console.info = (...a: unknown[]) => void printed.push(a.map(String).join(" "));
  let s6: Awaited<ReturnType<typeof submitSnap>>;
  try {
    s6 = await snap(kSvc, "barcode");
  } finally {
    console.info = realInfo;
  }
  const mails = printed.filter((x) => x.includes("template=photoGiftAdded"));
  check("service: added (the item's public names travel with the answer, never AI text)", s6.ok && s6.match?.kind === "added" && s6.match.itemId === T1 && s6.match.name === TOY && s6.match.nameEs === TOY_ES && s6.match.waitingForPrice === false, JSON.stringify(s6));
  check("the parent gets the existing 'gift added' email ONCE, naming the toy, not the number", mails.length === 1 && mails[0]!.includes(TOY) && !mails[0]!.includes(UPC), `${mails.length} email(s)`);
  check("…one wish row on the public item, no request, one audit row", ((w) => w.length === 1 && String(w[0]!.itemId) === T1)(await wishes(kSvc)) && (await requests(kSvc)).length === 0 && (await matchAudits(kSvc)).length === 1);

  // ── 7. ADDED while the item's price check is old: the gift waits for the check (soft prices rule 7) ────────────
  const old = new Date(Date.now() - 3 * DAY_MS);
  await itemSet(T1, { "soft.checkedAt": old, "favorite.checkedAt": old });
  const s7 = await snap(kOld, "barcode");
  const w7 = await wishes(kOld);
  check("old price check: added with ALL its Christmas Magic but NOT secured yet ('checking the price')", s7.ok && s7.match?.kind === "added" && s7.match.waitingForPrice === true && w7.length === 1 && w7[0]!.status === "active" && !!w7[0]!.priceCheckSince && w7[0]!.fundedCentipoints === w7[0]!.costCentipoints, JSON.stringify([s7, w7]));
  check("…and the audit row says so", (await matchAudits(kOld))[0]?.details?.waitingForPrice === true);
  await itemSet(T1, { "soft.checkedAt": new Date(), "favorite.checkedAt": new Date() });

  // ── 8. CANNOT BE ADDED RIGHT NOW: the parent's maximum; a list that filled during the AI call ──────────────────
  const s8 = await snap(kMax, "barcode");
  check("over the parent's maximum: 'in the Elf Shop' + the item id for the link, nothing stored", s8.ok && s8.match?.kind === "inShop" && s8.match.itemId === T1 && (await nothingStored(kMax)), JSON.stringify(s8));
  const s8b = await snap(kFull, "barcode", racing(() => WishListItem.collection.insertOne({ kidId: oid(kFull), familyId: fam._id, itemId: oid(T2), storeId: oid(houseId), seasonYear: year, costCentipoints: 990, fundedCentipoints: 0, status: "active", surprise: false, createdAt: new Date(), updatedAt: new Date() })));
  check("list full (it filled during the AI call): 'in the Elf Shop', no gift added, no request", s8b.ok && s8b.match?.kind === "inShop" && ((w) => w.length === 1 && String(w[0]!.itemId) === T2)(await wishes(kFull)) && (await requests(kFull)).length === 0 && (await matchAudits(kFull)).length === 0, JSON.stringify(s8b));

  // ── 9. NO MATCH = today's pending_admin request, unchanged ─────────────────────────────────────────────────────
  const normal = async (label: string) => {
    const r = await snap(kNorm, "barcode");
    check(`${label} → a normal pending_admin request, no gift`, await normalRequest(kNorm, r), JSON.stringify(r));
    await clearRequests(kNorm);
  };
  const s9 = await snap(kNorm, "product");
  check("the PRESENT button (service) with the same picture → a normal pending_admin request, no gift", await normalRequest(kNorm, s9), JSON.stringify(s9));
  await clearRequests(kNorm);
  await itemSet(T2, { upc: UPC });
  check("lookup: two holders → null", (await findShopItemByBarcode(houseId, year, UPC)) === null);
  await normal("TWO holders");
  await itemSet(T2, { status: "archived" });
  await normal("two holders, one of them un-shared (still two: a person must sort it out)");
  await itemSet(T2, { status: "active" });
  await Item.collection.updateOne({ _id: oid(T2) }, { $unset: { upc: "" } });
  await itemSet(T1, { status: "hidden" });
  await normal("the holder is HIDDEN (flagged price)");
  await itemSet(T1, { status: "archived" });
  await normal("the holder is UN-SHARED (archived)");
  await itemSet(T1, { status: "active", inventory: 0 });
  await normal("the holder is SOLD OUT");
  await itemSet(T1, { inventory: 5 });
  await Item.collection.updateOne({ _id: oid(T1) }, { $unset: { upc: "" } });
  await normal("NO holder (the admin removed the number)");
  await itemSet(T1, { upc: UPC });
  check("…and with the number back on one toy on sale the lookup finds it again", (await findShopItemByBarcode(houseId, year, UPC))?.id === T1);

  // ── 10. Kill switch / consent: no add ──────────────────────────────────────────────────────────────────────────
  await switchTo(false);
  const s10 = await snap(kRace, "barcode");
  check("kill switch off: refused ('off'), nothing stored", !s10.ok && s10.error === "off" && (await nothingStored(kRace)), JSON.stringify(s10));
  await switchTo(true);
  const s10b = await snap(kRace, "barcode", racing(() => switchTo(false)));
  check("kill switch goes off DURING the AI call: the gate refuses the add; 'off', nothing stored", !s10b.ok && s10b.error === "off" && (await nothingStored(kRace)), JSON.stringify(s10b));
  await switchTo(true);
  const s10c = await snap(kRace, "barcode", racing(() => Kid.updateOne({ _id: kRace }, { $set: { "photoGifts.consentVersion": "snap-e2e-older" } })));
  check("the parent's consent goes stale DURING the AI call: the gate refuses the add; 'off', nothing stored", !s10c.ok && s10c.error === "off" && (await nothingStored(kRace)), JSON.stringify(s10c));
  const s10d = await snap(kRace, "barcode");
  check("stale consent: refused ('off'), nothing stored", !s10d.ok && s10d.error === "off" && (await nothingStored(kRace)), JSON.stringify(s10d));
  // The gate itself, through the engine's ordinary add (the same call the match makes).
  const g1 = await addToList(parent, kNoConsent, T1, new Date(), { favoriteGate: snapMatchGate(UPC) });
  check("gate: a child WITHOUT the Snap a Gift opt-in is refused by the matched add (itemUnavailable), nothing added", !g1.ok && g1.error === "itemUnavailable" && (await wishes(kNoConsent)).length === 0, JSON.stringify(g1));
  const g2 = await addToList(parent, kRace, T1, new Date(), { favoriteGate: snapMatchGate(UPC) });
  check("gate: stale consent is refused the same way", !g2.ok && g2.error === "itemUnavailable" && (await wishes(kRace)).length === 0, JSON.stringify(g2));
  await Kid.updateOne({ _id: kRace }, { $set: { photoGifts: CONSENT } });
  const g3 = await addToList(parent, kRace, T2, new Date(), { favoriteGate: snapMatchGate(UPC) });
  check("gate: an item that does NOT carry this barcode is refused (itemUnavailable)", !g3.ok && g3.error === "itemUnavailable" && (await wishes(kRace)).length === 0, JSON.stringify(g3));

  // ── 11. The EARLY window never matches (the snap is for NEXT Christmas; nothing is added, no Magic moves) ───────
  await closeSeason();
  const closed = await getSeasonState();
  check("setup: the season is closed (early window)", closed.phase === "closed", closed.phase);
  const magicBefore = (await Kid.findById(kEarly).lean<{ availableCentipoints: number }>())?.availableCentipoints;
  const s11 = await snap(kEarly, "barcode");
  const r11 = await requests(kEarly);
  check("early window + a bound toy: a normal request for NEXT Christmas, no gift, no match", s11.ok && !s11.match && r11.length === 1 && r11[0]!.status === "pending_admin" && r11[0]!.seasonYear === year + 1 && (await wishes(kEarly)).length === 0 && (await matchAudits(kEarly)).length === 0, JSON.stringify([s11, r11]));
  check("…and no Christmas Magic moved", (await Kid.findById(kEarly).lean<{ availableCentipoints: number }>())?.availableCentipoints === magicBefore);
  await clearRequests(kEarly);
  // Even if next season's shop already holds the number (the Jan 1 copy ran early, or an admin added the toy there).
  await itemSet(T1, { seasonYear: year + 1 });
  const s11b = await snap(kEarly, "barcode");
  check("early window, the number is on a toy of NEXT season's shop: still a normal request, no gift", s11b.ok && !s11b.match && (await requests(kEarly)).length === 1 && (await wishes(kEarly)).length === 0 && (await matchAudits(kEarly)).length === 0, JSON.stringify(s11b));
  await itemSet(T1, { seasonYear: year });
  await openSeason();
} catch (e) {
  check("ran to the end", false, e instanceof Error ? e.message.split("\n")[0] : String(e));
} finally {
  await browser.close();
  const itemIds = (await Item.collection.find({ $or: [{ productKey: { $regex: tag } }, { privateForKidId: { $in: kids } }] }).project({ _id: 1 }).toArray()).map((r) => r._id);
  const reqIds = (await PhotoGiftRequest.collection.find({ familyId: fam._id }).project({ _id: 1 }).toArray()).map((r) => r._id);
  await WishListItem.collection.deleteMany({ $or: [{ kidId: { $in: kids } }, { itemId: { $in: itemIds } }] });
  await Transaction.collection.deleteMany({ kidId: { $in: kids } });
  await Payment.collection.deleteMany({ stripePaymentIntentId: { $in: piIds } });
  await Item.collection.deleteMany({ _id: { $in: itemIds } });
  await PhotoGiftRequest.collection.deleteMany({ familyId: fam._id });
  await AuditLog.collection.deleteMany({ $or: [{ actorUserId: { $in: [user._id, oid(adminId)] } }, { targetId: { $in: [...kids, ...reqIds, ...itemIds, user._id].flatMap((x) => [x, String(x)]) } }] });
  if (!houseBefore) await Store.collection.deleteOne({ _id: oid(houseId) });
  await Kid.collection.deleteMany({ _id: { $in: kids } });
  await Family.collection.deleteOne({ _id: fam._id });
  await User.collection.deleteOne({ _id: user._id });
  await unbindFake();
  await restore();
  await restoreGiftWrap();
  await mongoose.disconnect();
}
process.exit(report());
