/**
 * UX WALKTHROUGH of Snap a Gift (owner 2026-12-25: "make sure it's intuitive"). NOT a pass/fail test: it walks the
 * real pages the way a family does, on a PHONE-sized screen, and saves a screenshot of every step plus a few
 * measurements (button sizes, taps, wait time) so a person can judge the screens. Function is proven elsewhere
 * (browser-snap.ts, browser-snap-admin.ts, browser-snap-early.ts).
 *
 *   node --conditions=react-server --env-file=apps/family/.env.local --env-file=apps/admin/.env.local \
 *     scripts/e2e/ux-snap-walk.ts http://localhost:3010 http://localhost:3002 <folder for the screenshots>
 *
 * Both dev servers must run with SOS_FAKE_VISION=1 (no real AI call). The walk CHECKS this with its first picture
 * (the fake answers by picture width) and stops sending pictures if the answer isn't the fake's.
 * *_dev database only. Saves and RESTORES the Season document, the platform settings and every snap:* / snapfind:*
 * counter; creates and removes its own users, family, child, requests, items and audit rows.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import mongooseLib from "mongoose";
import sharp from "sharp";
import { chromium, type Page } from "playwright-core";
import { AuditLog, connectDb, Family, Item, Kid, Payment, PhotoGiftRequest, PlatformSettings, RateLimit, Season, Store, Transaction, User, WishListItem } from "@repo/db";
import { hashSecret } from "@repo/auth/password";
import { calendarDateIn, getSeasonYear, isoDay } from "@repo/lib/season";
import { DAY_MS } from "@repo/lib/time";
import { ensureHouseStore, getHouseStoreId } from "@repo/stores/house-store";
import { getSeasonState } from "@repo/stores/season";
import { FAKE_VISION_WIDTHS as W } from "@repo/vision";
import { createMfaAdmin } from "./lib.ts";

const [familyUrl, adminUrl, outDir] = process.argv.slice(2);
if (!familyUrl || !adminUrl || !outDir) throw new Error("usage: ux-snap-walk.ts <familyUrl> <adminUrl> <outDir>");
mkdirSync(outDir, { recursive: true });
const tag = randomBytes(4).toString("hex");
const PW = `ux pass ${tag}`;
const PIN = "5173";
const year = getSeasonYear(new Date());
const notes: string[] = [];
const note = (s: string) => {
  notes.push(s);
  console.log(s);
};

const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
await Store.init();

// ── Save what we change (restored in finally) ────────────────────────────────────────────────────────────────────
const savedSeason = await Season.collection.findOne({ year });
const savedSettings = await PlatformSettings.collection.findOne({ key: "platform" });
const savedLimits = await RateLimit.collection.find({ key: { $regex: "^snap(find)?:" } }).toArray();
const restore = async () => {
  await Season.collection.deleteOne({ year });
  if (savedSeason) await Season.collection.insertOne(savedSeason);
  // Only the Snap a Gift switch is ours: put that one field back (another run may have changed other settings).
  const was = savedSettings?.photoGiftsEnabled;
  await PlatformSettings.collection.updateOne({ key: "platform" }, was === undefined ? { $unset: { photoGiftsEnabled: "" } } : { $set: { photoGiftsEnabled: was } });
  await RateLimit.collection.deleteMany({ key: { $regex: "^snap(find)?:" } });
  if (savedLimits.length) await RateLimit.collection.insertMany(savedLimits);
};
const today = isoDay(calendarDateIn(new Date()));
const inDays = (d: number) => isoDay(calendarDateIn(new Date(Date.now() + d * DAY_MS)));
const season = {
  open: () => Season.collection.updateOne({ year }, { $set: { year, freezeDate: inDays(20), forceFrozen: false }, $unset: { closeDate: "" } }, { upsert: true }),
  closed: () => Season.collection.updateOne({ year }, { $set: { year, closeDate: today, forceFrozen: false }, $unset: { freezeDate: "" } }, { upsert: true }),
};
await season.open();
await PlatformSettings.collection.updateOne({ key: "platform" }, { $set: { key: "platform", photoGiftsEnabled: true } }, { upsert: true });
if ((await getSeasonState()).phase !== "open") {
  await restore();
  throw new Error("could not open the season in the dev DB today");
}

// ── Fixtures: one family, one child with 150 Christmas Magic (backed: paid 10 days ago) ──────────────────────────
const startedAt = new Date();
const houseBefore = await getHouseStoreId();
const house = await ensureHouseStore();
const admin = await createMfaAdmin(`e2e-uxsnap-admin-${tag}@spiritofsanta.test`);
const user = await User.create({ email: `e2e-uxsnap-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(PW), role: "parent", status: "active" });
const fam = await Family.create({ ownerUserId: user._id, familyName: `Walk${tag}`, parentPinHash: await hashSecret(PIN), consent: { version: "test", acceptedAt: new Date() } });
await User.updateOne({ _id: user._id }, { $set: { familyId: fam._id } });
const kid = await Kid.create({ familyId: fam._id, firstName: "Mia", birthYear: 2017, displayName: "M.", itemCap: 5, availableCentipoints: 0, escrowedCentipoints: 0, registration: { status: "registered", registeredAt: new Date(), method: "card" } });
const K = String(kid._id);
const pi = `pi_e2euxsnap${randomBytes(6).toString("hex")}`;
{
  const at = new Date(Date.now() - 10 * DAY_MS);
  const cp = 15_000;
  const cents = Math.ceil((cp * 150) / 100);
  await Payment.collection.insertOne({ stripePaymentIntentId: pi, livemode: false, purpose: "tip", status: "succeeded", seasonYear: year, kidId: kid._id, familyId: fam._id, fulfilment: "credited", pointsCreditedCentipoints: cp, amountCents: cents, currency: "usd", refundedCents: 0, succeededAt: at, createdAt: at, updatedAt: at });
  await Transaction.collection.insertOne({ kidId: kid._id, familyId: fam._id, seasonYear: year, type: "earn_tip", amountCentipoints: cp, cents, stripePaymentIntentId: pi, idempotencyKey: `stripe:pi:${pi}`, createdAt: at });
  await Kid.updateOne({ _id: kid._id }, { $inc: { availableCentipoints: cp } });
}
const resetDaily = () => RateLimit.collection.deleteMany({ key: { $regex: "^snap:" } });
const jpegOf = (width: number) => sharp({ create: { width, height: 200, channels: 3, background: { r: 200, g: 30, b: 40 } } }).jpeg().toBuffer();

const browser = await chromium.launch({ channel: "msedge", headless: true });
// A phone (iPhone 14 size) for the family pages; a laptop for the admin.
const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const desk = await browser.newContext({ viewport: { width: 1280, height: 900 } });
let n = 0;
const shot = async (p: Page, name: string, fullPage = true) => {
  n += 1;
  const file = `${String(n).padStart(2, "0")}-${name}.png`;
  await p.screenshot({ path: join(outDir, file), fullPage });
  note(`SHOT ${file}  (${new URL(p.url()).pathname})`);
};
/** Size of a tap target + its text size, and whether it is on the first screen without scrolling. */
const measure = async (p: Page, label: string, selector: string) => {
  const m = await p.evaluate((sel) => {
    const el = document.querySelector(sel) as HTMLElement | null;
    if (!el) return null;
    const box = (el.closest("label") ?? el).getBoundingClientRect();
    const target = el.closest("label") ?? el;
    return { w: Math.round(box.width), h: Math.round(box.height), top: Math.round(box.top + window.scrollY), font: getComputedStyle(target).fontSize, vh: window.innerHeight, docH: document.documentElement.scrollHeight };
  }, selector);
  note(`MEASURE ${label}: ${m ? `${m.w}x${m.h}px, text ${m.font}, top at ${m.top}px of page ${m.docH}px (screen ${m.vh}px): ${m.top + m.h <= m.vh ? "visible without scrolling" : "NEEDS SCROLLING"}` : "NOT FOUND"}`);
};
const hydrated = (p: Page) =>
  p.waitForFunction(() => {
    const b = [...document.querySelectorAll("main button[type=submit]")].filter((x) => x.checkVisibility());
    return b.length > 0 && b.every((x) => !(x as HTMLButtonElement).disabled);
  }, undefined, { timeout: 60_000 });
const step = async (name: string, fn: () => Promise<void>) => {
  try {
    await fn();
  } catch (e) {
    note(`STEP FAILED ${name}: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
  }
};

try {
  const page = await phone.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${familyUrl}/signin`);
  await hydrated(page);
  await page.fill('[name="email"]', user.email);
  await page.fill('[name="password"]', PW);
  await page.click("main:visible button[type=submit]");
  await page.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });
  const unlock = async (next: string) => {
    await page.goto(`${familyUrl}/parent/pin?next=${encodeURIComponent(next)}`);
    if (!page.url().includes("/parent/pin")) return;
    await hydrated(page);
    await page.fill('[name="pin"]', PIN);
    await page.click("main:visible button[type=submit]");
    await page.waitForURL((u) => !u.pathname.includes("/parent/pin"), { timeout: 60_000 });
  };
  const kidPage = async () => {
    await page.goto(`${familyUrl}/kids/${K}`);
    await page.locator('main:visible [data-testid="wish-count"]').waitFor({ timeout: 60_000 });
  };

  // ── A. Before the parent says yes: what does the child see? ─────────────────────────────────────────────────────
  await step("A child before opt-in", async () => {
    await kidPage();
    note(`A. Child page before the parent turns it on: snap link shown = ${(await page.locator('main:visible [data-testid="snap-link"]').count()) > 0}`);
    await shot(page, "child-page-before-parent-turns-on");
    await page.goto(`${familyUrl}/kids/${K}/snap`);
    await page.locator('main:visible [data-testid="snap-disclosure"]').waitFor({ timeout: 60_000 });
    await shot(page, "snap-page-not-turned-on");
  });

  // ── B. The parent turns it on ───────────────────────────────────────────────────────────────────────────────────
  await step("B parent opt-in", async () => {
    await unlock("/parent");
    await page.locator("main:visible h1").first().waitFor({ timeout: 60_000 });
    await shot(page, "parent-dashboard-before");
    const hint = await page.locator("main:visible").innerText();
    note(`B. Parent dashboard mentions Snap a Gift before opt-in = ${/snap a gift/i.test(hint)}`);
    await page.goto(`${familyUrl}/parent/kids/${K}`);
    const card = page.locator('main:visible [data-testid="snap-card"]');
    await card.waitFor({ timeout: 60_000 });
    await measure(page, "parent Snap a Gift card (how far down the child's settings page)", '[data-testid="snap-card"]');
    await shot(page, "parent-child-settings-full-page");
    await card.scrollIntoViewIfNeeded();
    await card.screenshot({ path: join(outDir, `${String(++n).padStart(2, "0")}-parent-snap-card-before.png`) });
    note(`B. Consent text length: ${(await card.locator('[data-testid="snap-consent"]').innerText()).split(/\s+/).length} words`);
    await hydrated(page);
    await card.locator('[data-testid="snap-optin"] button[type=submit]').click();
    await card.locator('[data-testid="snap-state"][data-on="true"]').waitFor({ timeout: 60_000 });
    await card.screenshot({ path: join(outDir, `${String(++n).padStart(2, "0")}-parent-snap-card-on.png`) });
    await page.goto(`${familyUrl}/parent`);
    await page.locator("main:visible h1").first().waitFor({ timeout: 60_000 });
    await shot(page, "parent-dashboard-after-turning-on");
  });

  // ── C. The child snaps ──────────────────────────────────────────────────────────────────────────────────────────
  let fakeOk = false;
  const upload = async (width: number) => {
    await page.waitForFunction(() => !(document.querySelector('main [data-testid="snap-input"]') as HTMLInputElement | null)?.disabled, undefined, { timeout: 60_000 });
    const form = page.locator('main:visible [data-testid="snap-form"]');
    const before = (await form.getAttribute("data-nonce")) ?? "";
    const t0 = Date.now();
    await page.locator('main:visible [data-testid="snap-input"]').setInputFiles({ name: `w${width}.jpg`, mimeType: "image/jpeg", buffer: await jpegOf(width) });
    await page.waitForFunction((b) => {
      const f = document.querySelector('main [data-testid="snap-form"]');
      return !!f && (f.getAttribute("data-nonce") ?? "") !== b && !!f.querySelector('[data-testid="snap-error"], [data-testid="snap-sent"]');
    }, before, { timeout: 60_000 });
    const err = page.locator('main:visible [data-testid="snap-error"]');
    return { ms: Date.now() - t0, reason: (await err.count()) ? ((await err.getAttribute("data-reason")) ?? (await err.getAttribute("data-error"))) : null };
  };
  await step("C child snaps", async () => {
    await kidPage();
    await measure(page, "child page: 'Snap a gift I found' link", '[data-testid="snap-link"]');
    await shot(page, "child-page-with-snap-link");
    await page.locator('main:visible [data-testid="snap-link"]').click();
    await page.waitForURL((u) => u.pathname.endsWith(`/kids/${K}/snap`), { timeout: 60_000 });
    await page.locator('main:visible [data-testid="snap-form"]').waitFor({ timeout: 60_000 });
    await measure(page, "snap page: barcode camera button", '[data-testid="snap-input-barcode"]');
    const words = (await page.locator("main:visible").innerText()).split(/\s+/).length;
    note(`C. Words on the snap page before the button: about ${words}`);
    await shot(page, "snap-page-ready", false);
    await shot(page, "snap-page-ready-full");

    const person = await upload(W.person);
    fakeOk = person.reason === "person";
    note(`C. Fake AI in use = ${fakeOk} (first answer: ${person.reason}, ${person.ms} ms)`);
    await shot(page, "snap-answer-person-in-picture", false);
    if (!fakeOk) return;
    const unclear = await upload(W.unclear);
    note(`C. Blurry picture answer: ${unclear.reason}`);
    await shot(page, "snap-answer-blurry", false);
    await resetDaily(); // test only: the daily limit is 3 pictures per child, and refused pictures count
    const blocked = await upload(W.blocked);
    note(`C. Not-allowed present answer: ${blocked.reason}`);
    await shot(page, "snap-answer-not-allowed", false);
    await resetDaily();
    const good = await upload(W.ok);
    note(`C. Good picture: answer ${good.reason ?? "sent"} in ${good.ms} ms`);
    await shot(page, "snap-answer-sent", false);
    await measure(page, "after sending: 'Back to my wish list' link in the green box", '[data-testid="snap-sent"] ~ a');
    await kidPage();
    await page.locator('main:visible [data-testid="snap-tile"]').first().scrollIntoViewIfNeeded();
    await shot(page, "child-page-elves-checking");
    // Second and third picture: the child may have 2 open at once.
    await page.goto(`${familyUrl}/kids/${K}/snap`);
    await page.locator('main:visible [data-testid="snap-form"]').waitFor({ timeout: 60_000 });
    note(`C. Before the second picture the page says: ${await page.locator('main:visible [data-testid="snap-left"]').innerText().catch(() => "(no count)")}`);
    const second = await upload(W.ok);
    const paused = page.locator('main:visible [data-testid="snap-paused"]');
    await paused.waitFor({ timeout: 60_000 }).catch(() => {});
    note(`C. Second picture: answer ${second.reason ?? "sent"}; "elves are checking" still shown = ${(await page.locator('main:visible [data-testid="snap-sent"]').count()) === 1}; red error box = ${(await page.locator('main:visible [role="alert"]').count()) > 0}; pause line: ${(await paused.count()) ? await paused.innerText() : "(none)"}`);
    await shot(page, "snap-second-picture-sent", false);
    await page.goto(`${familyUrl}/kids/${K}/snap`);
    await page.locator('main:visible [data-testid="snap-disclosure"]').waitFor({ timeout: 60_000 });
    await shot(page, "snap-page-two-being-checked", false);
    // The daily limit message (3 a day): shown only after picking a 4th picture.
    await page.goto(`${familyUrl}/es/kids/${K}/snap`);
    await page.locator('main:visible [data-testid="snap-disclosure"]').waitFor({ timeout: 60_000 });
    await shot(page, "snap-page-spanish", false);
  });

  // ── D. The admin: queue, Find it, approve one, close the other ─────────────────────────────────────────────────
  const reqs = await PhotoGiftRequest.find({ kidId: K }).sort({ createdAt: 1 }).lean();
  note(`D. Requests waiting for the admin: ${reqs.length}`);
  if (fakeOk && reqs.length) {
    await step("D admin", async () => {
      const ap = await desk.newPage();
      await ap.goto(`${adminUrl}/photo-gifts`);
      await ap.waitForURL(/\/signin/, { timeout: 60_000 }).catch(() => {});
      await ap.waitForFunction(() => [...document.querySelectorAll("main button")].some((b) => !(b as HTMLButtonElement).disabled), undefined, { timeout: 60_000 });
      await ap.fill('[name="email"]', admin.email);
      await ap.fill('[name="password"]', admin.password);
      await ap.fill('[name="code"]', await admin.nextCode());
      await ap.click("main:visible button[type=submit]");
      await ap.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });
      await ap.goto(`${adminUrl}/photo-gifts`);
      const rowOf = (id: string) => ap.locator(`main:visible li[data-testid="photo-request"][data-id="${id}"]`);
      const row = rowOf(String(reqs[0]!._id));
      await row.waitFor({ timeout: 60_000 });
      await shot(ap, "admin-queue");
      await row.screenshot({ path: join(outDir, `${String(++n).padStart(2, "0")}-admin-one-request.png`) });
      note(`D. Fields the admin fills to approve one gift: ${await row.locator('[data-testid="approve-form"] input:not([type=hidden]), [data-testid="approve-form"] select').count()}`);
      await row.getByRole("button", { name: "Find it" }).click();
      const t0 = Date.now();
      await row.locator('[data-testid="candidate"]').first().waitFor({ timeout: 60_000 });
      note(`D. Find it answered in ${Date.now() - t0} ms (fake)`);
      await row.screenshot({ path: join(outDir, `${String(++n).padStart(2, "0")}-admin-find-it-suggestions.png`) });
      await row.locator('[data-testid="candidate"]').first().getByRole("button", { name: "Use this" }).click();
      const form = row.locator('[data-testid="approve-form"]');
      await form.locator('[name="imageUrl"]').fill("");
      await form.locator('[name="listPrice"]').fill("99.99");
      await form.locator('[name="taxShip"]').fill("8.00");
      await form.locator('[name="exactMatch"]').check();
      await form.locator('[name="ageSuitable"]').check();
      await form.locator('[name="notBlocked"]').check();
      await form.locator('[name="recallCheckedOn"]').fill(today);
      await row.screenshot({ path: join(outDir, `${String(++n).padStart(2, "0")}-admin-approve-form-filled.png`) });
      await form.getByRole("button", { name: "Approve and price" }).click();
      await ap.locator(`main:visible [data-testid="recent-row"][data-id="${String(reqs[0]!._id)}"]`).waitFor({ timeout: 60_000 });
      await shot(ap, "admin-after-approve");
      if (reqs[1]) {
        const rrow = rowOf(String(reqs[1]._id));
        await rrow.locator('[data-testid="reject-form"] select[name="reason"]').selectOption("not_found");
        await rrow.getByRole("button", { name: "Close it" }).click();
        await ap.locator(`main:visible [data-testid="recent-row"][data-id="${String(reqs[1]._id)}"]`).waitFor({ timeout: 60_000 });
        await shot(ap, "admin-after-closing-second");
      }
      // The same queue on a phone (does the owner approve from a phone?).
      const mp = await phone.newPage();
      await mp.context().addCookies(await desk.cookies());
      await mp.goto(`${adminUrl}/photo-gifts`);
      await mp.locator("main:visible h1").first().waitFor({ timeout: 60_000 });
      await shot(mp, "admin-queue-on-a-phone");
      await mp.close();
      await ap.close();
    });
    const after = await PhotoGiftRequest.find({ kidId: K }).sort({ createdAt: 1 }).lean();
    note(`D. Request states after the admin: ${after.map((r) => r.status).join(", ")}`);
  }

  // ── E. Back in the family: what do the child and the parent see? ───────────────────────────────────────────────
  await step("E family after admin", async () => {
    await kidPage();
    await shot(page, "child-page-after-approval");
    await unlock("/parent");
    await page.locator("main:visible h1").first().waitFor({ timeout: 60_000 });
    await shot(page, "parent-dashboard-after-admin");
  });

  // ── F. The closed week (Dec 26 - 31): Snap a Gift for next Christmas ───────────────────────────────────────────
  await step("F closed week", async () => {
    await season.closed();
    await resetDaily();
    note(`F. Simulated phase: ${(await getSeasonState()).phase}`);
    await page.goto(`${familyUrl}/`);
    await page.locator("main:visible").first().waitFor({ timeout: 60_000 });
    await page.waitForTimeout(1500);
    await shot(page, "closed-week-home");
    await page.goto(`${familyUrl}/kids/${K}`);
    await page.locator('main:visible [data-testid="early-snap-page"]').waitFor({ timeout: 60_000 });
    await measure(page, "closed week child page: snap button", '[data-testid="snap-link"]');
    await shot(page, "closed-week-child-page");
    await page.locator('main:visible [data-testid="snap-link"]').click();
    await page.waitForURL((u) => u.pathname.endsWith(`/kids/${K}/snap`), { timeout: 60_000 });
    await page.locator('main:visible [data-testid="snap-form"]').waitFor({ timeout: 60_000 });
    await shot(page, "closed-week-snap-page");
    if (fakeOk) {
      await upload(W.ok);
      await shot(page, "closed-week-snap-sent", false);
      await page.goto(`${familyUrl}/kids/${K}`);
      await page.locator('main:visible [data-testid="early-snap-page"]').waitFor({ timeout: 60_000 });
      await shot(page, "closed-week-child-page-after-snap");
    }
  });
  note(`Browser errors on family pages: ${errors.length ? errors.join(" | ") : "none"}`);
} catch (e) {
  note(`WALK STOPPED: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
} finally {
  await browser.close();
  const adminOid = new mongooseLib.Types.ObjectId(admin.id);
  const reqIds = (await PhotoGiftRequest.collection.find({ familyId: fam._id }).project({ _id: 1 }).toArray()).map((r) => r._id);
  await WishListItem.collection.deleteMany({ kidId: kid._id });
  await Transaction.collection.deleteMany({ kidId: kid._id });
  await Payment.collection.deleteMany({ stripePaymentIntentId: pi });
  await Item.collection.deleteMany({ privateForKidId: kid._id });
  // "Share as a Kids' favorite" also made the product's PUBLIC house listing: remove the one this run created.
  await Item.collection.deleteMany({ storeId: new mongooseLib.Types.ObjectId(house.storeId), privateForKidId: null, "favorite.source": "request", createdAt: { $gte: startedAt } });
  await PhotoGiftRequest.collection.deleteMany({ familyId: fam._id });
  await AuditLog.collection.deleteMany({ $or: [{ actorUserId: { $in: [user._id, adminOid] } }, { targetId: { $in: [kid._id, ...reqIds] } }] });
  if (!houseBefore) await Store.collection.deleteOne({ _id: new mongooseLib.Types.ObjectId(house.storeId) });
  await Kid.collection.deleteMany({ familyId: fam._id });
  await Family.collection.deleteOne({ _id: fam._id });
  await User.collection.deleteMany({ _id: { $in: [user._id, adminOid] } });
  await restore();
  await mongoose.disconnect();
  writeFileSync(join(outDir, "notes.txt"), notes.join("\n"));
}
