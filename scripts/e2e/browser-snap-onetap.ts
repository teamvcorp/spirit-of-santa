/**
 * Real-browser E2E (Edge): "I would rather just confirm the store" (owner 2026-12-26). An admin taps "Search the stores"
 * once, the results are SAVED on the request, and the admin picks a store and confirms once.
 * Runs in any phase. *_dev database only; the admin dev server needs
 * SOS_FAKE_VISION=1 (no real AI call, no real barcode lookup).
 *
 *   node --conditions=react-server --env-file=apps/family/.env.local --env-file=apps/admin/.env.local \
 *        scripts/e2e/browser-snap-onetap.ts http://localhost:3002 [folder for screenshots]
 */
import { randomBytes } from "node:crypto";
import path from "node:path";
import { chromium } from "playwright-core";
import { hashSecret } from "@repo/auth/password";
import { AuditLog, connectDb, Family, Item, Kid, PhotoGiftRequest, PlatformSettings, RateLimit, trusted, User } from "@repo/db";
import { buyFromStore } from "@repo/families/photo-gift-admin";
import { PHOTO_GIFTS_CONSENT_VERSION } from "@repo/lib/photo-gifts";
import { snapSeason } from "@repo/lib/photo-gifts";
import { getSeasonState } from "@repo/stores/season";
import { ensureHouseStore } from "@repo/stores/house-store";
import { FAKE_FIND } from "@repo/vision";
import { createMfaAdmin, makeChecks, mkUpc } from "./lib.ts";

const [adminUrl, shots] = process.argv.slice(2);
if (!adminUrl) throw new Error("usage: browser-snap-onetap.ts <adminUrl> [screenshot folder]");
const { check, report } = makeChecks();
const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");

const tag = randomBytes(4).toString("hex");
const PW = `onetap pass ${tag}`;
const startedAt = new Date();
// Also this computer's own daily snap counter (20 a day per address): a few test runs in one day would use it up.
const LIMITS = { key: { $regex: "^(snapfind:|upclookup:|snap:ip:0:0:0:0::)" } };
const savedLimits = await RateLimit.collection.find(LIMITS).toArray();
const savedSettings = await PlatformSettings.collection.findOne({ key: "platform" });
const problems: string[] = [];
const kidIds: string[] = [];
let userId: unknown;
let famId: unknown;
let adminId: string | undefined;
const browser = await chromium.launch({ channel: "msedge" });
const search = (id: string) => PhotoGiftRequest.findById(id).select("+search").lean();
const until = async (what: () => Promise<boolean>) => {
  for (let i = 0; i < 60; i++) {
    if (await what()) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
};
try {
  await RateLimit.collection.deleteMany(LIMITS);
  await PlatformSettings.collection.updateOne({ key: "platform" }, { $set: { key: "platform", photoGiftsEnabled: true } }, { upsert: true });
  await ensureHouseStore();
  const user = await User.create({ email: `e2e-onetap-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(PW), role: "parent", status: "active" });
  userId = user._id;
  const fam = await Family.create({ ownerUserId: user._id, familyName: `Tap${tag}`, parentPinHash: await hashSecret("6274"), consent: { version: "test", acceptedAt: new Date() } });
  famId = fam._id;
  await User.updateOne({ _id: user._id }, { $set: { familyId: fam._id } });
  const kid = await Kid.create({ familyId: fam._id, firstName: "Mia", birthYear: 2017, displayName: "M.", itemCap: 5, registration: { status: "registered", registeredAt: new Date(), method: "card" }, photoGifts: { enabledAt: new Date(), consentVersion: PHOTO_GIFTS_CONSENT_VERSION, byUserId: user._id } });
  const K = String(kid._id);
  kidIds.push(K);
  const admin = await createMfaAdmin(`e2e-onetap-admin-${tag}@spiritofsanta.test`);
  adminId = admin.id;
  const watch = (p: import("playwright-core").Page) => {
    p.on("console", (m) => m.type() === "error" && m.text().includes("MISSING_MESSAGE") && problems.push(m.text()));
    p.on("pageerror", (e) => problems.push(e.message));
    return p;
  };

  // 1. Requests, as an approved child's request leaves them.
  const now = new Date();
  const seasonYear = snapSeason(await getSeasonState(now), now).seasonYear;
  const ai = { category: "toy", screenPhoto: false, brand: "LEGO", productName: "City Fire Station", visibleIdentifiers: ["60320"], ageGrade: "6_8", confidence: "high" } as const;
  const mk = async (extra: Record<string, unknown>) => String((await PhotoGiftRequest.create([{ familyId: fam._id, kidId: K, seasonYear, status: "pending_admin", ai: { ...ai, visibleIdentifiers: [...ai.visibleIdentifiers], ...extra } }]))[0]!._id);
  const r1 = await mk({});

  // 2. The admin page: nothing is searched (or paid) before a tap; then store → tick → button.
  const UPC = await mkUpc(12);
  const r2 = await mk({ upc: UPC, upcCheckedAt: new Date() });
  const none = await mk({ productName: "Nothing toy" }); // the fake finds nothing for this name
  const ap = watch(await (await browser.newContext({ viewport: { width: 1100, height: 1000 } })).newPage());
  await ap.goto(`${adminUrl}/signin`);
  await ap.waitForTimeout(2500);
  await ap.fill('[name="email"]', admin.email);
  await ap.fill('[name="password"]', admin.password);
  await ap.fill('[name="code"]', await admin.nextCode());
  await ap.click("main:visible button[type=submit]");
  await ap.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });
  await ap.goto(`${adminUrl}/photo-gifts`);
  const row = (id: string) => ap.locator(`main:visible li[data-testid="photo-request"][data-id="${id}"]`);
  const find = async (id: string) => {
    const b = row(id).getByRole("button", { name: "Search the stores" });
    await b.and(ap.locator(":enabled")).waitFor({ timeout: 60_000 });
    await b.click();
  };
  await row(r1).getByRole("button", { name: "Search the stores" }).waitFor({ timeout: 60_000 });
  check("opening the page starts no search", (await AuditLog.countDocuments({ targetId: trusted({ $in: [r1, r2, none] }), action: "photo_gift.find" })) === 0 && !(await search(r1))?.search?.at);
  await find(r1);
  await row(r1).locator('[data-testid="store-option"]').first().waitFor({ timeout: 60_000 });
  const s1 = (await search(r1))?.search;
  check("only the 2 allowed store pages are saved, nothing is left 'running'", s1?.outcome === "ok" && !s1.startedAt && JSON.stringify(s1.candidates?.map((c) => c.url)) === JSON.stringify(FAKE_FIND.good.map((g) => g.url)), JSON.stringify(s1));
  await find(r2);
  await row(r2).locator('[data-testid="store-option"]').first().waitFor({ timeout: 60_000 });
  await find(none);
  await row(none).getByText("Nothing found in our stores").waitFor({ timeout: 60_000 });
  check("nothing found: says so, with 'Search again' and the long form", (await row(none).getByRole("button", { name: "Search again" }).count()) === 1 && (await row(none).locator('[data-testid="manual"]').count()) === 1);
  await ap.reload();
  await row(r2).locator('[data-testid="store-option"]').first().waitFor({ timeout: 60_000 });
  check("after a reload the results are still there, no new search", (await AuditLog.countDocuments({ targetId: r2, action: "photo_gift.find" })) === 1);

  const buy = row(r2).locator('[data-testid="buy-form"]');
  const price = buy.locator('[name="listPrice"]');
  const button = buy.getByRole("button", { name: /^Buy from/ });
  await button.and(ap.locator(":enabled")).waitFor({ timeout: 60_000 });
  await buy.locator('[data-retailer="amazon"] input').check();
  check("another store brings its own price and button", (await price.inputValue()) === "104.99" && (await button.innerText()).includes("Buy from Amazon"));
  await buy.locator('[data-retailer="lego"] input').check();
  check("back to the first store: its price is filled in", (await price.inputValue()) === "99.99" && (await button.innerText()).includes("Buy from LEGO"));
  check("the check starts unticked, the long form is closed", !(await buy.locator('[name="checked"]').isChecked()) && !(await row(r2).locator('[data-testid="approve-form"]').isVisible()));
  if (shots) await row(r2).screenshot({ path: path.join(shots, "onetap-1.png") });
  await button.click();
  await ap.waitForTimeout(800);
  check("without the tick nothing is approved", (await search(r2))?.status === "pending_admin");
  await buy.locator('[name="checked"]').check();
  await button.click();
  check("tick + button: approved", await until(async () => (await search(r2))?.status !== "pending_admin"));
  const done = await PhotoGiftRequest.findById(r2).select("+listing.url").lean();
  check("the SAVED store page, name and the confirmed price are stored", done?.listing?.url === FAKE_FIND.good[0].url && done.listing.displayName === FAKE_FIND.good[0].title && done.listing.listPriceCents === 9999 && done.listing.exactMatch === true, JSON.stringify(done?.listing));
  check("the server added its buffer to the price", (done?.listing?.priceCents ?? 0) >= 9999 && done?.listing?.bufferBps !== undefined);
  const own = await Item.findById(String(done?.itemId)).lean();
  check("the child's own item exists", String(own?.privateForKidId) === K);
  const shop = await Item.collection.findOne({ privateForKidId: null, productUrl: FAKE_FIND.good[0].url, upc: UPC });
  const said = (await AuditLog.findOne({ targetId: r2, action: "photo_gift.approve" }).lean<{ details: { barcodeBound: string; recallCheckedOn: string } }>())?.details;
  check("the present is in the Elf Shop with its barcode", !!shop && said?.barcodeBound === "bound", JSON.stringify(said));
  await row(r2).locator('[data-testid="buy-form"]').waitFor({ state: "detached", timeout: 30_000 });
  check("the row left 'Waiting for the elves'", (await ap.locator(`main:visible [data-testid="pending-admin"] li[data-id="${r2}"]`).count()) === 0);

  // 4. "Not exactly this?": the long form opens with the details filled in.
  await row(r1).getByRole("button", { name: "Not exactly this? Change the details" }).click();
  const long = row(r1).locator('[data-testid="approve-form"]');
  await long.waitFor({ timeout: 10_000 });
  check("the long form is prefilled from the chosen store", (await long.locator('[name="productUrl"]').inputValue()) === FAKE_FIND.good[0].url && (await long.locator('[name="retailer"]').inputValue()) === "lego");

  // 5. The server decides, not the browser.
  const ask = (raw: Record<string, unknown>) => buyFromStore(admin.id, r1, { url: FAKE_FIND.good[0].url, listPriceCents: 9999, taxShipCents: 0, checked: true, ...raw });
  const other = await ask({ url: "https://www.lego.com/en-us/product/another-toy-1" });
  const evil = await ask({ url: FAKE_FIND.bad[0].url });
  const noTick = await ask({ checked: false });
  const free = await ask({ listPriceCents: 0 });
  check("a link that isn't in the saved results is refused", !other.ok && other.error === "changed" && !evil.ok && evil.error === "changed");
  check("no tick or a zero price is refused", !noTick.ok && noTick.error === "invalid" && !free.ok && free.error === "invalid");

  // 6. Spanish + a phone.
  await ap.setViewportSize({ width: 390, height: 844 });
  await ap.goto(`${adminUrl}/es/photo-gifts`);
  await row(r1).getByRole("button", { name: "Comprar en LEGO" }).waitFor({ timeout: 60_000 });
  check("Spanish on a phone: no sideways scrolling", await ap.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  if (shots) await row(r1).screenshot({ path: path.join(shots, "onetap-2-phone-es.png") });
  check("no missing texts and no script errors", problems.length === 0, problems.join(" | ").slice(0, 300));
} catch (e) {
  check("ran to the end", false, e instanceof Error ? e.message.split("\n").slice(0, 3).join(" ") : String(e));
} finally {
  await browser.close();
  await PlatformSettings.collection.deleteOne({ key: "platform" });
  if (savedSettings) await PlatformSettings.collection.insertOne(savedSettings);
  await RateLimit.collection.deleteMany(LIMITS);
  if (savedLimits.length) await RateLimit.collection.insertMany(savedLimits);
  if (famId) {
    const oid = (s: string) => new mongoose.Types.ObjectId(s);
    await Item.collection.deleteMany({ privateForKidId: { $in: kidIds.map(oid) } });
    // Only the public listing THIS run created (an older one of the same product stays).
    await Item.collection.deleteMany({ privateForKidId: null, "favorite.source": "request", productUrl: { $in: FAKE_FIND.good.map((g) => g.url as string) }, createdAt: { $gte: startedAt } });
    await PhotoGiftRequest.deleteMany({ familyId: famId });
    await Kid.deleteMany({ familyId: famId });
    await Family.deleteOne({ _id: famId });
    await RateLimit.collection.deleteMany({ key: { $in: [...kidIds.map((k) => `snap:kid:${k}`), `snap:family:${String(famId)}`] } });
  }
  for (const id of [userId, adminId]) if (id) await User.deleteOne({ _id: String(id) });
  await mongoose.disconnect();
}
process.exit(report());
