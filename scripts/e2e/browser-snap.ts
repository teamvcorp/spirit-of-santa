/**
 * E2E for Snap a Gift S4 (child photo + AI identify), docs/plans/photo-gifts.md. NO real AI call: the family dev
 * server must run with the DEV-ONLY fake vision client (SOS_FAKE_VISION=1; refused in production / on Vercel), which
 * answers by the JPEG's WIDTH (packages/vision/src/fake.ts). In-process calls inject the same fake directly.
 *
 *   cd apps/family && SOS_FAKE_VISION=1 NEXTAUTH_URL=http://localhost:3010 AUTH_URL=http://localhost:3010 npx next dev --port 3010
 *   node --conditions=react-server --env-file=apps/family/.env.local scripts/e2e/browser-snap.ts http://localhost:3010
 *
 * *_dev database only. Saves and RESTORES (in finally): this year's Season document (opened here: December is
 * frozen), the platform settings document (the Snap a Gift kill switch) and every `snap:*` rate-limit counter.
 * Creates and removes all its own users, family, children, requests and audit rows.
 */
import { randomBytes } from "node:crypto";
import sharp from "sharp";
import { chromium, type Page } from "playwright-core";
import { AuditLog, connectDb, Family, Item, Kid, PhotoGiftRequest, PlatformSettings, RateLimit, Season, User } from "@repo/db";
import { hashSecret } from "@repo/auth/password";
import { setSnapOptIn, submitSnap } from "@repo/families/photo-gifts";
import { giftDetail } from "@repo/wishlists/catalog";
import { DAY_MS } from "@repo/lib/time";
import { PHOTO_GIFTS_CONSENT_VERSION, snapWindow } from "@repo/lib/photo-gifts";
import { calendarDateIn, getSeasonYear, isoDay } from "@repo/lib/season";
import { setPhotoGiftsEnabled } from "@repo/payments/settings";
import { getSeasonState } from "@repo/stores/season";
import { fakeVisionClient, FAKE_VISION_WIDTHS as W, type VisionMessagesClient } from "@repo/vision";
import { makeChecks, noGiftWrap } from "./lib.ts";

const [base] = process.argv.slice(2);
if (!base) throw new Error("usage: browser-snap.ts <familyUrl>");
const { check, report } = makeChecks();
const tag = randomBytes(4).toString("hex");
const PW = `snap pass ${tag}`;
const PIN = "5173";
const year = getSeasonYear(new Date());
const fake = fakeVisionClient();
const IP = `203.0.113.${1 + (randomBytes(1)[0]! % 250)}`; // TEST-NET-3: never a real visitor's counter

const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
// Gift wrapping fee off for this run (its amounts are plain prices); put back last in `finally`. See lib.ts.
const restoreGiftWrap = await noGiftWrap();
const oid = () => new mongoose.Types.ObjectId();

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

// Open the season with snapping still allowed: the last snap day is 16 days before the freeze, so freeze in 20 days.
const inDays = (d: number) => isoDay(calendarDateIn(new Date(Date.now() + d * DAY_MS)));
await Season.collection.updateOne({ year }, { $set: { year, freezeDate: inDays(20), forceFrozen: false }, $unset: { closeDate: "" } }, { upsert: true });
await PlatformSettings.collection.updateOne({ key: "platform" }, { $set: { key: "platform", photoGiftsEnabled: false } }, { upsert: true });
const state = await getSeasonState();
if (state.phase !== "open" || !snapWindow(state).open) {
  await restore();
  throw new Error("could not open the season + snap window in the dev DB today");
}

// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────────────────────────
const user = await User.create({ email: `e2e-snap-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(PW), role: "parent", status: "active" });
const fam = await Family.create({ ownerUserId: user._id, familyName: `Snap${tag}`, parentPinHash: await hashSecret(PIN), consent: { version: "test", acceptedAt: new Date() } });
await User.updateOne({ _id: user._id }, { $set: { familyId: fam._id } });
const NAME = `Mia${tag}`;
const kid = await Kid.create({ familyId: fam._id, firstName: NAME, birthYear: 2017, displayName: "M.", itemCap: 5, availableCentipoints: 0, escrowedCentipoints: 0, registration: { status: "registered", registeredAt: new Date(), method: "card" } });
const K = String(kid._id);
const F = String(fam._id);
const parent = { id: String(user._id), familyId: F };
const adminId = String(oid()); // the kill switch is flipped through the SERVICE (the admin UI needs MFA; unit-covered)
const kidKey = `snap:kid:${K}`;
const famKey = `snap:family:${F}`;
const resetKidCounters = () => RateLimit.collection.deleteMany({ key: { $in: [kidKey, famKey] } });
const kidCount = async () => (await RateLimit.collection.find({ key: kidKey }).toArray()).reduce((n, d) => n + (d.count as number), 0);
const famCount = async () => (await RateLimit.collection.find({ key: famKey }).toArray()).reduce((n, d) => n + (d.count as number), 0);
/** The fake, but `during()` runs WHILE the "AI call" is in flight (a parent acting in another tab meanwhile). */
const racing = (during: () => Promise<unknown>): VisionMessagesClient => ({
  beta: { messages: { create: async (body) => (await during(), fake.beta.messages.create(body)) } },
});
const requests = () => PhotoGiftRequest.countDocuments({ kidId: K });

// A plain JPEG of the given WIDTH (the fake reads the width to pick its answer).
const jpegOf = (width: number) => sharp({ create: { width, height: 200, channels: 3, background: { r: 200, g: 30, b: 40 } } }).jpeg().toBuffer();
const blobOf = async (width: number) => new Blob([new Uint8Array(await jpegOf(width))], { type: "image/jpeg" });
const snapNow = async (width: number) => submitSnap(parent, K, await blobOf(width), { ip: IP, client: fake });

const browser = await chromium.launch({ channel: "msedge", headless: true });
const errors: string[] = [];
const hydrated = (p: Page) =>
  p.waitForFunction(() => {
    const b = [...document.querySelectorAll("main button[type=submit]")].filter((x) => x.checkVisibility());
    return b.length > 0 && b.every((x) => !(x as HTMLButtonElement).disabled);
  }, undefined, { timeout: 60_000 });
const snapReady = (p: Page) => p.waitForFunction(() => !(document.querySelector('main [data-testid="snap-input"]') as HTMLInputElement | null)?.disabled, undefined, { timeout: 60_000 });

try {
  const page = await (await browser.newContext()).newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${base}/signin`);
  await hydrated(page);
  await page.fill('[name="email"]', user.email);
  await page.fill('[name="password"]', PW);
  await page.click("main:visible button[type=submit]");
  await page.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });

  // 1. Kill switch OFF (the default): no link, the snap page explains, the action refuses, the parent sees nothing.
  await page.goto(`${base}/kids/${K}`);
  await page.locator('main:visible [data-testid="wish-count"]').waitFor({ timeout: 60_000 });
  check("switch off: no 'Snap a gift' link on the child's page", (await page.locator('main:visible [data-testid="snap-link"]').count()) === 0);
  await page.goto(`${base}/kids/${K}/snap`);
  await page.locator('main:visible [data-testid="snap-disclosure"]').waitFor({ timeout: 60_000 });
  check("switch off: snap page says it's off, no camera button", (await page.locator('main:visible [data-testid="snap-blocked"]').getAttribute("data-block")) === "off" && (await page.locator('main:visible [data-testid="snap-input"]').count()) === 0);
  check("the disclosure is always shown (owner wording)", (await page.locator('main:visible [data-testid="snap-disclosure"]').innerText()).includes("Not every present can be made with Christmas Magic"));
  const offTry = await snapNow(W.ok);
  check("switch off: the server refuses a snap (nothing stored, nothing counted)", !offTry.ok && offTry.error === "off" && (await requests()) === 0 && (await kidCount()) === 0, JSON.stringify(offTry));
  await page.goto(`${base}/parent/pin?next=${encodeURIComponent(`/parent/kids/${K}`)}`);
  await hydrated(page);
  await page.fill('[name="pin"]', PIN);
  await page.click("main:visible button[type=submit]");
  await page.waitForURL((u) => u.pathname.endsWith(`/parent/kids/${K}`), { timeout: 60_000 });
  await page.locator("main:visible h1").first().waitFor({ timeout: 60_000 });
  check("switch off: no Snap a Gift card for the parent", (await page.locator('main:visible [data-testid="snap-card"]').count()) === 0);

  // 2. Admin turns it on (compare-and-set: a stale second flip is refused).
  const on = await setPhotoGiftsEnabled(adminId, false, true);
  const stale = await setPhotoGiftsEnabled(adminId, false, true);
  check("kill switch on; a stale second flip says 'changed'", on.ok && !stale.ok && stale.error === "changed", JSON.stringify([on, stale]));
  const notOpted = await snapNow(W.ok);
  check("switch on but the parent hasn't opted in: refused", !notOpted.ok && notOpted.error === "off");

  // UX fix 2026-12-25: the parent dashboard says it is off and links straight to the switch.
  await page.goto(`${base}/parent`);
  const offer = page.locator(`main:visible [data-testid="snap-offer-${K}"]`);
  await offer.waitFor({ timeout: 60_000 });
  check("parent dashboard: 'Snap a Gift: off (turn on)' links to the switch on the child's page", (await offer.innerText()).includes("Snap a Gift: off") && ((await offer.getAttribute("href")) ?? "").endsWith(`/parent/kids/${K}#snap`));

  await offer.click();
  await page.waitForURL((u) => u.pathname.endsWith(`/parent/kids/${K}`) && u.hash === "#snap", { timeout: 60_000 });
  await page.locator('main:visible [data-testid="snap-card"]').waitFor({ timeout: 60_000 });
  await page.waitForFunction(() => { const r = document.querySelector('main [data-testid="snap-card"]')?.getBoundingClientRect(); return !!r && r.top >= 0 && r.top < window.innerHeight / 2; }, undefined, { timeout: 10_000 }).catch(() => {});
  check("…and the link scrolls the Snap a Gift card into view (it renders late, inside Suspense)", await page.evaluate(() => { const r = document.querySelector('main [data-testid="snap-card"]')?.getBoundingClientRect(); return !!r && r.top >= 0 && r.top < window.innerHeight / 2; }));

  // 3. Parent opts in (PIN area), with the consent text, and sets a highest price.
  await page.goto(`${base}/parent/kids/${K}`);
  const card = page.locator('main:visible [data-testid="snap-card"]');
  await card.waitFor({ timeout: 60_000 });
  check("parent sees the consent text naming the AI provider", (await card.locator('[data-testid="snap-consent"]').innerText()).includes("Anthropic"));
  check("parent: off until turned on", (await card.locator('[data-testid="snap-state"]').getAttribute("data-on")) === "false");
  await hydrated(page);
  await card.locator('[data-testid="snap-optin"] button[type=submit]').click();
  await card.locator('[data-testid="snap-state"][data-on="true"]').waitFor({ timeout: 60_000 });
  const opted = await Kid.findById(K).lean();
  check("opt-in stored with when / which wording / which parent", Boolean(opted?.photoGifts?.enabledAt) && opted?.photoGifts?.consentVersion === PHOTO_GIFTS_CONSENT_VERSION && String(opted?.photoGifts?.byUserId) === parent.id);
  check("opt-in audited", (await AuditLog.countDocuments({ action: "photo_gift.optin", targetId: K })) === 1);
  await hydrated(page);
  await card.locator('[data-testid="snap-max"] input[name="max"]').fill("abc");
  await card.locator('[data-testid="snap-max"] button[type=submit]').click();
  await card.locator('[data-testid="snap-max"] [role=alert]').waitFor({ timeout: 60_000 });
  check("a bad highest price is refused (nothing saved)", (await Kid.findById(K).lean())?.photoGiftMaxCents == null);
  await hydrated(page);
  await card.locator('[data-testid="snap-max"] input[name="max"]').fill("40");
  await card.locator('[data-testid="snap-max"] button[type=submit]').click();
  await card.locator('[data-testid="snap-max"] [role=status]').filter({ hasText: "Saved." }).waitFor({ timeout: 60_000 });
  check("highest price $40 saved as 4000 cents (server-side parse) and audited", (await Kid.findById(K).lean())?.photoGiftMaxCents === 4000 && (await AuditLog.countDocuments({ action: "photo_gift.max_price", targetId: K })) === 1);
  await page.goto(`${base}/parent`);
  await page.locator("main:visible h1").first().waitFor({ timeout: 60_000 });
  check("parent dashboard shows 'Snap a Gift: on' for the child", (await page.locator("main:visible").innerText()).includes("Snap a Gift: on"));

  // 4. The child snaps (real page, real upload, browser shrink → server re-encode → fake AI).
  await page.goto(`${base}/kids/${K}`);
  const link = page.locator('main:visible [data-testid="snap-link"]');
  await link.waitFor({ timeout: 60_000 });
  check("opted in: the 'Snap a gift' link shows under the wish list", true);
  await link.click();
  await page.waitForURL((u) => u.pathname.endsWith(`/kids/${K}/snap`), { timeout: 60_000 });
  const upload = async (width: number, input = "snap-input") => {
    await snapReady(page);
    const form = page.locator('main:visible [data-testid="snap-form"]');
    const before = (await form.getAttribute("data-nonce")) ?? "";
    await page.locator(`main:visible [data-testid="${input}"]`).setInputFiles({ name: `w${width}.jpg`, mimeType: "image/jpeg", buffer: await jpegOf(width) });
    // Wait for a NEW answer (the previous one stays on screen until then).
    await page.waitForFunction((b) => {
      const f = document.querySelector('main [data-testid="snap-form"]');
      return !!f && (f.getAttribute("data-nonce") ?? "") !== b && !!f.querySelector('[data-testid="snap-error"], [data-testid="snap-sent"]');
    }, before, { timeout: 60_000 });
    const err = page.locator('main:visible [data-testid="snap-error"]');
    return (await err.count()) ? { error: await err.getAttribute("data-error"), reason: await err.getAttribute("data-reason"), text: await err.innerText() } : { error: null, reason: null, text: "" };
  };
  // Barcode first (owner 2026-12-25): the barcode button comes BEFORE the "picture of the present" button.
  await page.locator('main:visible [data-testid="snap-barcode-hint"]').waitFor({ timeout: 60_000 });
  const order = await page.locator('main:visible [data-testid="snap-form"] input[type="file"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-testid")).join());
  check("barcode first: the scan button, then present / gallery / barcode picture, with the hint", order === "snap-input,snap-input-gallery,snap-input-barcode" && (await page.locator('main:visible [data-testid="snap-barcode-hint"]').innerText()).includes("stripes with numbers"), order + " | " + (await page.locator('main:visible [data-testid="snap-barcode-hint"]').count()));
  const person = await upload(W.person);
  check("photo with a person: retake message, nothing stored", person.error === "reject" && person.reason === "person" && person.text.includes("no people") && (await requests()) === 0, JSON.stringify(person));
  check("a reject DOES count as one of the child's daily snaps", (await kidCount()) === 1);
  await page.locator('main:visible [data-testid="snap-left"][data-left="2"]').waitFor({ timeout: 60_000 });
  check("the page now says 2 more pictures today", (await page.locator('main:visible [data-testid="snap-left"]').innerText()).includes("2 more pictures today"));
  const busy = await upload(W.busy);
  check("AI busy: 'The elves are busy, try again later', nothing stored", busy.error === "busy" && busy.text.includes("The elves are busy, try again later") && (await requests()) === 0, JSON.stringify(busy));
  check("AI busy does NOT count against the child", (await kidCount()) === 1);
  const good = await upload(W.ok);
  const req = await PhotoGiftRequest.findOne({ kidId: K }).lean();
  check("good photo: 'Santa's elves are checking your gift!'", good.error === null && (await page.locator('main:visible [data-testid="snap-sent"]').count()) === 1, JSON.stringify(good));
  check("one pending_admin request with the checked AI fields (no photo kept)", (await requests()) === 1 && req?.status === "pending_admin" && req.ai?.productName === "City Fire Station" && req.ai?.brand === "LEGO" && String(req.familyId) === F && !JSON.stringify(req).includes("base64"));
  check("submit audited (no AI text in the audit row)", (await AuditLog.countDocuments({ action: "photo_gift.submit", targetId: String(req?._id) })) === 1 && !JSON.stringify(await AuditLog.findOne({ action: "photo_gift.submit", targetId: String(req?._id) }).lean()).includes("Fire Station"));
  await page.goto(`${base}/kids/${K}`);
  await page.locator('main:visible [data-testid="wish-count"]').waitFor({ timeout: 60_000 });
  const tiles = page.locator('main:visible [data-testid="snap-tile"]');
  check("child's list shows a 'checking' tile", (await tiles.count()) === 1 && (await tiles.first().getAttribute("data-kind")) === "checking" && (await tiles.first().innerText()).includes("Santa's elves are checking your gift"));
  check("child's page HTML never contains the AI's product text", !(await page.content()).includes("City Fire Station"));

  // 5. Every other reject path (in-process, same fake): nothing stored. Counters reset between tries (test only).
  const expectReason: [number, string][] = [
    [W.personalText, "personal_text"],
    [W.notProduct, "not_product"],
    [W.unclear, "unsure"],
    [W.refusal, "refusal"],
    [W.maxTokens, "unsure"],
    [W.brokenJson, "unsure"],
  ];
  for (const [width, reason] of expectReason) {
    await resetKidCounters();
    const r = await snapNow(width);
    check(`reject (${reason}, width ${width}): fixed retake reason, nothing stored`, !r.ok && r.error === "reject" && r.reason === reason && (await requests()) === 1, JSON.stringify(r));
  }
  // 5a. A product the AI thinks is not allowed is NOT refused (owner 2026-12-26): stored with a flag, the admin decides.
  await resetKidCounters();
  const fl = await submitSnap(parent, K, await blobOf(W.blocked), { ip: IP, client: fake });
  const flReq = await PhotoGiftRequest.findOne({ kidId: K, "ai.flag": "weapon_or_replica" }).lean();
  check("AI 'not allowed' opinion: request saved for the admin with the flag", fl.ok && flReq?.status === "pending_admin");
  if (flReq) await PhotoGiftRequest.deleteOne({ _id: flReq._id }); // keep the counts the later steps expect
  // 5b. Barcode first. A good number alone is enough: stored with the CHECKED number under a neutral name.
  await resetKidCounters();
  const bcOk = await submitSnap(parent, K, await blobOf(W.barcodeOnly), { ip: IP, client: fake, mode: "barcode" });
  const bcReq = await PhotoGiftRequest.findOne({ kidId: K, "ai.productName": "UPC 036000291452" }).lean();
  check("barcode only (good number, no name): accepted, the checked number is stored", bcOk.ok && bcReq?.ai?.upc === "036000291452" && bcReq.ai.productName === "UPC 036000291452" && bcReq.status === "pending_admin", JSON.stringify(bcOk));
  const bcAudit = bcReq ? await AuditLog.findOne({ action: "photo_gift.submit", targetId: String(bcReq._id) }).lean() : null;
  check("barcode snap audited with the button used, never the number", (bcAudit?.details as { mode?: string; barcode?: boolean } | undefined)?.mode === "barcode" && (bcAudit?.details as { barcode?: boolean }).barcode === true && !JSON.stringify(bcAudit).includes("036000291452"));
  if (bcReq) await PhotoGiftRequest.deleteOne({ _id: bcReq._id }); // keep the counts the later steps expect
  await resetKidCounters();
  const bcBad = await submitSnap(parent, K, await blobOf(W.badBarcode), { ip: IP, client: fake, mode: "barcode" });
  check("barcode with a wrong check digit and no name: refused (unsure), nothing stored", !bcBad.ok && bcBad.error === "reject" && bcBad.reason === "unsure" && (await requests()) === 1, JSON.stringify(bcBad));
  // In the browser: the BARCODE button answers an unreadable barcode with its own friendly retake words.
  await resetKidCounters();
  await page.goto(`${base}/kids/${K}/snap`);
  const bcUi = await upload(W.badBarcode, "snap-input-barcode");
  check("barcode button + unreadable barcode: 'We couldn't read the barcode… or take a picture of the present'", bcUi.error === "reject" && bcUi.reason === "unsure" && bcUi.text.includes("couldn't read the barcode") && bcUi.text.includes("picture of the present"), JSON.stringify(bcUi));
  check("rejects audited anonymously (child id + reason only)", (await AuditLog.find({ action: "photo_gift.ai_reject", targetId: K }).lean()).every((a) => Object.keys((a.details as object) ?? {}).join() === "reason"));

  // 6. Daily limit: 3 per child; busy never uses one up.
  await resetKidCounters();
  const busies = [await snapNow(W.busy), await snapNow(W.busy), await snapNow(W.busy), await snapNow(W.busy)];
  check("4 busy answers in a row: all 'busy', none counted", busies.every((r) => !r.ok && r.error === "busy") && (await kidCount()) === 0);
  const three = [await snapNow(W.person), await snapNow(W.person), await snapNow(W.person)];
  const fourth = await snapNow(W.ok);
  check("3 snaps a day per child, the 4th is refused ('limit', nothing stored)", three.every((r) => !r.ok && r.error === "reject") && !fourth.ok && fourth.error === "limit" && (await requests()) === 1, JSON.stringify(fourth));
  await page.goto(`${base}/kids/${K}/snap`);
  // UX fix 2026-12-25: with today's pictures used up the page says so in friendly words and shows NO camera button
  // (before, the child found out only after taking a 4th picture). The server refusal is checked just above.
  const pausedLine = page.locator('main:visible [data-testid="snap-paused"]');
  await pausedLine.waitFor({ timeout: 60_000 });
  check("today's pictures used up: friendly line, no camera button, no error box", (await pausedLine.getAttribute("data-paused")) === "limit" && (await pausedLine.innerText()).includes("all your pictures for now") && (await page.locator('main:visible [data-testid="snap-input"]').count()) === 0 && (await page.locator('main:visible [data-testid="snap-blocked"]').count()) === 0);

  // Review 2026-12-25: the FAMILY's daily limit counts in "pictures left" too (child has all 3 left, family has 0).
  const dayStart = new Date(Math.floor(Date.now() / DAY_MS) * DAY_MS);
  await resetKidCounters();
  await RateLimit.collection.insertOne({ key: famKey, windowStart: dayStart, count: 10, expiresAt: new Date(dayStart.getTime() + DAY_MS) });
  await page.goto(`${base}/kids/${K}/snap`);
  await pausedLine.waitFor({ timeout: 60_000 });
  check("family's 10 a day used up: the child sees the friendly line, not '3 more' beside a button that refuses", (await pausedLine.getAttribute("data-paused")) === "limit" && (await page.locator('main:visible [data-testid="snap-input"]').count()) === 0);
  const famLimited = await snapNow(W.ok);
  check("…and the server still refuses with 'limit' (the child's own try is given back)", !famLimited.ok && famLimited.error === "limit" && (await kidCount()) === 0, JSON.stringify(famLimited));
  await resetKidCounters();

  // 7. At most 2 waiting per child: a second good one is saved, then the page says the elves are still checking.
  await resetKidCounters();
  const second = await snapNow(W.ok);
  check("a second good snap is saved (2 waiting)", second.ok && (await PhotoGiftRequest.countDocuments({ kidId: K, status: "pending_admin" })) === 2);
  await page.goto(`${base}/kids/${K}/snap`);
  await page.locator('main:visible [data-testid="snap-disclosure"]').waitFor({ timeout: 60_000 });
  check("2 waiting: the snap page says the elves are checking (friendly line, not an error box), no camera button", (await page.locator('main:visible [data-testid="snap-paused"]').getAttribute("data-paused")) === "tooMany" && (await page.locator('main:visible [data-testid="snap-blocked"]').count()) === 0 && (await page.locator('main:visible [data-testid="snap-input"]').count()) === 0);
  const third = await snapNow(W.ok);
  check("…and the server refuses a third", !third.ok && third.error === "tooMany");

  // 7b. S4 review: the add pages count WAITING requests like the engine does. 0 gifts + 2 waiting with a cap of 2 =
  // full: the kid's gift page and the parent's surprise page both say so and disable Add (before: Add was offered).
  let giftId: string | null = null;
  for (const c of await Item.find({ status: "active", privateForKidId: null }).select("_id").limit(60).lean<{ _id: unknown }[]>()) {
    const d = await giftDetail(String(c._id));
    if (d && !d.soldOut) {
      giftId = d.id;
      break;
    }
  }
  if (!giftId) check("found an active gift in the dev DB for the 'list full' page checks", false);
  else {
    await Kid.updateOne({ _id: K }, { $set: { itemCap: 2 } });
    await page.goto(`${base}/kids/${K}`);
    await page.locator('main:visible [data-testid="wish-count"]').waitFor({ timeout: 60_000 });
    check("kid's 'N of cap' counts the 2 waiting requests", (await page.locator('main:visible [data-testid="wish-count"]').innerText()).includes("2"));
    for (const [label, path] of [["kid gift page", `/kids/${K}/gifts/${giftId}`], ["parent surprise page", `/kids/${K}/surprise/${giftId}`]] as const) {
      await page.goto(`${base}${path}`);
      await page.locator('main:visible [data-testid="gift-cost"]').waitFor({ timeout: 60_000 });
      const main = await page.locator("main:visible").innerText();
      const add = page.locator("main:visible form button[type=submit]").last();
      check(`${label}: 2 waiting + cap 2 → 'The wish list is full (2 gifts)' and Add disabled`, main.includes("The wish list is full (2 gifts)") && (await add.isDisabled()), page.url());
    }
    await Kid.updateOne({ _id: K }, { $set: { itemCap: 5 } });
  }

  // 8. A request the elves couldn't get: the PARENT sees a note, the child sees nothing about it.
  const BRAND = `Brand${tag}`;
  await PhotoGiftRequest.create({
    familyId: F, kidId: K, seasonYear: state.year, status: "rejected", rejectReason: "not_found", closedAt: new Date(), purgeAt: new Date(Date.now() + 30 * DAY_MS),
    ai: { category: "toy", screenPhoto: false, brand: BRAND, productName: "Rocket Kit", visibleIdentifiers: [], ageGrade: "6_8", confidence: "high", model: "claude-opus-5-5" },
  });
  await page.goto(`${base}/parent`);
  const note = page.locator('main:visible [data-testid="snap-note"]');
  await note.first().waitFor({ timeout: 60_000 });
  check("parent note: 'We couldn't get this one for <name>: <product>'", (await note.count()) === 1 && (await note.innerText()).includes(`We couldn't get this one for ${NAME}`) && (await note.innerText()).includes(`${BRAND} Rocket Kit`), await note.innerText());
  await page.goto(`${base}/kids/${K}`);
  await page.locator('main:visible [data-testid="wish-count"]').waitFor({ timeout: 60_000 });
  check("child: no tile and no text for the rejected request (2 'checking' tiles only)", (await page.locator('main:visible [data-testid="snap-tile"]').count()) === 2 && !(await page.content()).includes(BRAND));
  // 8b. Soft prices rule 8 (owner 2026-12-25): a PRICED request with an OLD price (15 days) still tells the child what
  // it needs (no 14-day gate, no second manual pricing); never "Needs 0 more".
  const oneWaiting = await PhotoGiftRequest.findOne({ kidId: K, status: "pending_admin" }).select("_id").lean<{ _id: unknown }>();
  await PhotoGiftRequest.updateOne({ _id: String(oneWaiting!._id) }, { $set: { status: "ready_needs_magic", listing: { retailer: "lego", listPriceCents: 900, taxShipCents: 0, bufferBps: 1000, priceCents: 1000, exactMatch: true, displayName: "Tile", capturedAt: new Date(Date.now() - 15 * DAY_MS) } } });
  await page.goto(`${base}/kids/${K}`);
  await page.locator('main:visible [data-testid="wish-count"]').waitFor({ timeout: 60_000 });
  const kinds = await page.locator('main:visible [data-testid="snap-tile"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-kind")));
  check("a priced request with a 15-day-old price shows what it needs (1 'needs' tile, 1 'checking'), never 'Needs 0'", kinds.length === 2 && kinds.filter((k) => k === "needsMagic").length === 1 && kinds.filter((k) => k === "checking").length === 1 && !(await page.content()).includes("Needs 0"), JSON.stringify(kinds));
  // …and the PARENT area always says where a priced gift is (S5 review: no silent disappearing after "Yes").
  await page.goto(`${base}/parent`);
  const waitingItem = page.locator('main:visible [data-testid="snap-waiting-item"]');
  await waitingItem.first().waitFor({ timeout: 60_000 });
  check("parent sees 'Waiting for Christmas Magic: For <name>: Tile'", (await waitingItem.count()) === 1 && (await waitingItem.innerText()).includes(`For ${NAME}: Tile. Costs`), await waitingItem.innerText());

  // 9. Parent turns it off: waiting requests are cancelled, the link and tiles go away.
  await page.goto(`${base}/parent/kids/${K}`);
  const card2 = page.locator('main:visible [data-testid="snap-card"]');
  await card2.waitFor({ timeout: 60_000 });
  if (page.url().includes("/parent/pin")) throw new Error("PIN expired mid-test");
  await hydrated(page);
  await card2.locator('[data-testid="snap-optin"] button[type=submit]').click();
  await card2.locator('[data-testid="snap-state"][data-on="false"]').waitFor({ timeout: 60_000 });
  check("opt-out: consent record removed, both waiting requests cancelled, audited", (await Kid.findById(K).lean())?.photoGifts == null && (await PhotoGiftRequest.countDocuments({ kidId: K, status: "cancelled" })) === 2 && (await AuditLog.findOne({ action: "photo_gift.optout", targetId: K }).lean())?.details?.cancelled === 2);
  await page.goto(`${base}/kids/${K}`);
  await page.locator('main:visible [data-testid="wish-count"]').waitFor({ timeout: 60_000 });
  check("after opt-out: no link and no tiles for the child", (await page.locator('main:visible [data-testid="snap-link"]').count()) === 0 && (await page.locator('main:visible [data-testid="snap-tile"]').count()) === 0);

  // 10. S4 review: a REAL AI call always keeps the FAMILY's daily hit. (a) The parent opts out DURING the call →
  // "off", nothing saved, kid + family counters both keep it (no refund loop past the family cap).
  check("re-opt-in (service)", (await setSnapOptIn(parent, K, true)).ok);
  await resetKidCounters();
  const before10 = await requests();
  const optOutRace = await submitSnap(parent, K, await blobOf(W.ok), { ip: IP, client: racing(() => setSnapOptIn(parent, K, false)) });
  check("opt-out during the AI call: 'off', nothing saved", !optOutRace.ok && optOutRace.error === "off" && (await requests()) === before10, JSON.stringify(optOutRace));
  check("…and the kid + family counters KEEP the hit (a paid AI call happened)", (await kidCount()) === 1 && (await famCount()) === 1, `kid ${await kidCount()} family ${await famCount()}`);
  // (b) The list fills DURING the call → "full": only the child's own try comes back; the family hit stays.
  check("re-opt-in again (service)", (await setSnapOptIn(parent, K, true)).ok);
  await resetKidCounters();
  await Kid.updateOne({ _id: K }, { $set: { itemCap: 1 } });
  const fillRace = await submitSnap(parent, K, await blobOf(W.ok), {
    ip: IP,
    client: racing(() => PhotoGiftRequest.create({ familyId: F, kidId: K, seasonYear: state.year, status: "pending_admin", ai: { category: "toy", screenPhoto: false, brand: "B", productName: "Filler", visibleIdentifiers: [], ageGrade: "6_8", confidence: "high", model: "claude-opus-5-5" } })),
  });
  check("list filled during the AI call: 'full', nothing extra saved", !fillRace.ok && fillRace.error === "full" && (await PhotoGiftRequest.countDocuments({ kidId: K, status: "pending_admin" })) === 1, JSON.stringify(fillRace));
  check("…the child's try comes back, the family hit stays", (await kidCount()) === 0 && (await famCount()) === 1, `kid ${await kidCount()} family ${await famCount()}`);
  await Kid.updateOne({ _id: K }, { $set: { itemCap: 5 } });

  // 11. S4 review: consent to OLDER wording does not count. Simulate a bumped PHOTO_GIFTS_CONSENT_VERSION by making
  // the stored record older; one request is still waiting (from 10b) and must survive the re-consent.
  const OLD = "snap-e2e-older";
  await Kid.updateOne({ _id: K }, { $set: { "photoGifts.consentVersion": OLD } });
  await resetKidCounters();
  const staleTry = await snapNow(W.ok);
  check("stale consent: the server refuses a snap ('off'), nothing counted", !staleTry.ok && staleTry.error === "off" && (await kidCount()) === 0, JSON.stringify(staleTry));
  await page.goto(`${base}/kids/${K}`);
  await page.locator('main:visible [data-testid="wish-count"]').waitFor({ timeout: 60_000 });
  check("stale consent: no 'Snap a gift' link for the child", (await page.locator('main:visible [data-testid="snap-link"]').count()) === 0);
  await page.goto(`${base}/parent`);
  await page.locator("main:visible h1").first().waitFor({ timeout: 60_000 });
  check("parent dashboard: 'paused, please confirm the new notice'", (await page.locator(`main:visible [data-testid="snap-stale-${K}"]`).count()) === 1 && !(await page.locator("main:visible").innerText()).includes("Snap a Gift: on"));
  await page.goto(`${base}/parent/kids/${K}`);
  const card3 = page.locator('main:visible [data-testid="snap-card"]');
  await card3.waitFor({ timeout: 60_000 });
  if (page.url().includes("/parent/pin")) throw new Error("PIN expired mid-test");
  check("parent card: asks to confirm the new notice (not 'On since')", (await card3.locator('[data-testid="snap-state"]').getAttribute("data-on")) === "stale" && (await card3.locator('[data-testid="snap-optout"]').count()) === 1);
  await hydrated(page);
  await card3.locator('[data-testid="snap-optin"] button[type=submit]').click();
  await card3.locator('[data-testid="snap-state"][data-on="true"]').waitFor({ timeout: 60_000 });
  const reconsented = await Kid.findById(K).lean();
  const reAudit = await AuditLog.findOne({ action: "photo_gift.optin", targetId: K, "details.replaces": OLD }).lean();
  check("confirming replaces the record with the current wording, audited with the replaced version", reconsented?.photoGifts?.consentVersion === PHOTO_GIFTS_CONSENT_VERSION && reAudit?.details?.consentVersion === PHOTO_GIFTS_CONSENT_VERSION);
  check("re-consent does NOT cancel the waiting request", (await PhotoGiftRequest.countDocuments({ kidId: K, status: "pending_admin" })) === 1);
  const afterConfirm = await snapNow(W.ok);
  check("after confirming: snapping works again", afterConfirm.ok, JSON.stringify(afterConfirm));

  check("no browser errors", errors.length === 0);
  if (errors.length) console.log(errors);
} catch (e) {
  // Still print what passed so far (and clean up below).
  check("ran to the end", false, e instanceof Error ? e.message.split("\n")[0] : String(e));
} finally {
  await browser.close();
  const reqIds = (await PhotoGiftRequest.collection.find({ familyId: fam._id }).project({ _id: 1 }).toArray()).map((r) => r._id);
  await Promise.all([
    PhotoGiftRequest.collection.deleteMany({ familyId: fam._id }),
    AuditLog.collection.deleteMany({ $or: [{ actorUserId: { $in: [user._id, new mongoose.Types.ObjectId(adminId)] } }, { targetId: { $in: [kid._id, ...reqIds] } }] }),
    Kid.collection.deleteMany({ familyId: fam._id }),
    Family.collection.deleteOne({ _id: fam._id }),
    User.collection.deleteOne({ _id: user._id }),
  ]);
  await restore();
  await restoreGiftWrap();
  await mongoose.disconnect();
}
process.exitCode = report();
