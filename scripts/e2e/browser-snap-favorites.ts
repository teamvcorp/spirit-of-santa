/**
 * Real-browser E2E (Edge) for Snap a Gift S6: Kids' favorites + the admin Elf Shop. FAKE vision client only (no real
 * Anthropic call): "Find it" and the daily re-check answer from @repo/vision's fake.
 *
 * Covers:
 *  - approve WITH "share" → ONE public house item (no child named on it) → shown in the gift browser's "Kids' favorites"
 *    with its badge; "Wished by N kids" hidden at 4 children, shown at 5 (PHOTO_GIFT_FAVORITE_MIN_COUNT);
 *  - no child or family name anywhere in the family or admin HTML that shows favorites / totals;
 *  - another family's child adds it under the photo-gift money rules (backed Christmas Magic, parent's max), secured
 *    at once; never as a surprise; never in the partner grid, /partners, or any partner store;
 *  - admin "Add to shop" in the browser (Find it → Use this → own link) + the same checks; duplicate → "exists";
 *  - filters: retailer, age (+ "all ages"), "Most wished" sort;
 *  - the daily re-check (fake): over price / out of stock / 2 failed fetches → hidden + flagged on /shop, price never
 *    changed, wish rows untouched; a good read only moves the check date; admin re-price shows it again;
 *  - un-share hides it at once (wish rows untouched); /shop/most-wished totals; Spanish; the kill switch closes it all;
 *  - BARCODES on Elf Shop items (docs/plans/upc-match.md Part A, section 8b): the approve tick (number from the stored
 *    request, never the form; none / skipped / kept / taken / unshared), the "Add to shop" box, Set / change / Remove
 *    on /shop in the browser with compare-and-set, one number on one public item, audit rows without the number,
 *    and no barcode number on any family page.
 *
 *   family dev server on :3010 + admin on :3002, BOTH started with SOS_FAKE_VISION=1 (restart after model changes):
 *   node --conditions=react-server --env-file=apps/family/.env.local --env-file=apps/admin/.env.local \
 *        scripts/e2e/browser-snap-favorites.ts http://localhost:3010 http://localhost:3002
 *
 * The season is frozen in December, so this OPENS it in the *_dev database only (this year's Season document) and
 * switches Snap a Gift on (PlatformSettings), saving and RESTORING both (and the "snapfind:" rate-limit counters) in
 * `finally`. Refuses any database whose name doesn't end in _dev. Removes everything it created (every item whose
 * product key carries this run's tag, the house store if it didn't exist before).
 */
import { randomBytes } from "node:crypto";
import mongooseLib from "mongoose";
import { chromium, type Page } from "playwright-core";
import { hashSecret } from "@repo/auth/password";
import { AuditLog, connectDb, Family, Item, Kid, Payment, PhotoGiftRequest, PlatformSettings, RateLimit, Season, Store, Transaction, trusted, User, WishListItem } from "@repo/db";
import { addToShop, favoriteGate, setFavoriteShared, setShopBarcode } from "@repo/families/elf-shop";
import { runPriceChecks } from "@repo/families/soft-price";
import { adminPhotoGiftQueue, approvePhotoGift } from "@repo/families/photo-gift-admin";
import { PHOTO_GIFTS_CONSENT_VERSION, productKey } from "@repo/lib/photo-gifts";
import { calendarDateIn, getSeasonYear, isoDay } from "@repo/lib/season";
import { DAY_MS } from "@repo/lib/time";
import { HOUSE_STORE_NAME } from "@repo/lib/store";
import { ensureHouseStore, getHouseStoreId } from "@repo/stores/house-store";
import { listPartners } from "@repo/stores/partners";
import { getSeasonState } from "@repo/stores/season";
import { FAKE_RECHECK, fakeVisionClient } from "@repo/vision";
import { browseGifts, giftDetail, parseGiftQuery } from "@repo/wishlists/catalog";
import { addSurprise, addToList } from "@repo/wishlists/engine";
import { adminShopItems, kidsFavorites, mostWished } from "@repo/wishlists/favorites";
import { createMfaAdmin, makeChecks, mkUpc, noGiftWrap } from "./lib.ts";

const [familyBase, adminBase] = process.argv.slice(2);
if (!familyBase || !adminBase) throw new Error("usage: browser-snap-favorites.ts <familyUrl> <adminUrl>");
const { check, report } = makeChecks();
// Starts with a letter: an all-digit tag at the end of a LEGO link would read as a set number (productKey), and then
// every test product of the run would share one key.
const tag = `x${randomBytes(4).toString("hex")}`;
const year = getSeasonYear(new Date());
const oid = (s?: string) => new mongooseLib.Types.ObjectId(s);
const PW = `e2e favorites ${randomBytes(6).toString("hex")}`;

const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
// Gift wrapping fee off for this run (its amounts are plain prices); put back last in `finally`. See lib.ts.
const restoreGiftWrap = await noGiftWrap();
await Store.init();
await Item.init(); // the S6 "one public listing per product" unique index must exist

// ── Save what we change (restored in finally) ────────────────────────────────────────────────────────────────────
const savedSeason = await Season.collection.findOne({ year });
const savedSettings = await PlatformSettings.collection.findOne({ key: "platform" });
const savedFindLimits = await RateLimit.collection.find({ key: { $regex: "^snapfind:" } }).toArray();
const restore = async () => {
  await Season.collection.deleteOne({ year });
  if (savedSeason) await Season.collection.insertOne(savedSeason);
  await PlatformSettings.collection.deleteOne({ key: "platform" });
  if (savedSettings) await PlatformSettings.collection.insertOne(savedSettings);
  await RateLimit.collection.deleteMany({ key: { $regex: "^snapfind:" } });
  if (savedFindLimits.length) await RateLimit.collection.insertMany(savedFindLimits);
};
const inDays = (d: number) => isoDay(calendarDateIn(new Date(Date.now() + d * DAY_MS)));
const switchTo = (on: boolean) => PlatformSettings.collection.updateOne({ key: "platform" }, { $set: { key: "platform", photoGiftsEnabled: on } }, { upsert: true });
await Season.collection.updateOne({ year }, { $set: { year, freezeDate: inDays(20), forceFrozen: false }, $unset: { closeDate: "" } }, { upsert: true });
await switchTo(true);
await RateLimit.collection.deleteMany({ key: { $regex: "^snapfind:" } }); // a fresh Find it budget for this run
if ((await getSeasonState()).phase !== "open") {
  await restore();
  throw new Error("could not open the season in the dev DB today (try again on another day)");
}

// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────────────────────────
const houseBefore = await getHouseStoreId();
const houseId = (await ensureHouseStore()).storeId;
const admin = await createMfaAdmin(`e2e-favadmin-${tag}@spiritofsanta.test`);
const users: mongooseLib.Types.ObjectId[] = [oid(admin.id)];
const fams: mongooseLib.Types.ObjectId[] = [];
const kids: mongooseLib.Types.ObjectId[] = [];
const piIds: string[] = [];
const mkFamily = async (name: string, password?: string) => {
  const u = await User.create({ email: `e2e-fav-${name.toLowerCase()}-${tag}@spiritofsanta.test`, passwordHash: password ? await hashSecret(password) : "x".repeat(60), role: "parent", status: "active" });
  const f = await Family.create({ ownerUserId: u._id, familyName: `${name}${tag}`, consent: { version: "test", acceptedAt: new Date() } });
  await User.updateOne({ _id: u._id }, { $set: { familyId: f._id } });
  users.push(u._id);
  fams.push(f._id);
  return { user: u, fam: f, parent: { id: String(u._id), familyId: String(f._id) } };
};
const mkKid = async (famId: mongooseLib.Types.ObjectId, name: string, extra: Record<string, unknown> = {}) => {
  const k = await Kid.create({ familyId: famId, firstName: `${name}${tag}`, birthYear: 2017, displayName: `${name[0]}.`, itemCap: 5, registration: { status: "registered", registeredAt: new Date(), method: "card" }, ...extra });
  kids.push(k._id);
  return String(k._id);
};
/** Backed Christmas Magic: a tip 10 days old (past the 7-day hold), ledger row + balance (snap-money.ts pattern). */
const credit = async (famId: mongooseLib.Types.ObjectId, kidId: string, cp: number) => {
  const at = new Date(Date.now() - 10 * DAY_MS);
  const pi = `pi_e2efav${randomBytes(6).toString("hex")}`;
  piIds.push(pi);
  const cents = Math.ceil((cp * 150) / 100);
  await Payment.collection.insertOne({ stripePaymentIntentId: pi, livemode: false, purpose: "tip", status: "succeeded", seasonYear: year, kidId: oid(kidId), familyId: famId, fulfilment: "credited", pointsCreditedCentipoints: cp, amountCents: cents, currency: "usd", refundedCents: 0, succeededAt: at, createdAt: at, updatedAt: at });
  await Transaction.collection.insertOne({ kidId: oid(kidId), familyId: famId, seasonYear: year, type: "earn_tip", amountCentipoints: cp, cents, stripePaymentIntentId: pi, idempotencyKey: `stripe:pi:${pi}`, createdAt: at });
  await Kid.updateOne({ _id: kidId }, { $inc: { availableCentipoints: cp } });
};

// Family A: the child whose photo request becomes a Kids' favorite (her name must never show anywhere public).
const A = await mkFamily("Elf");
const kAva = await mkKid(A.fam._id, "Ava", { photoGifts: { enabledAt: new Date(), consentVersion: PHOTO_GIFTS_CONSENT_VERSION, byUserId: A.user._id } });
await credit(A.fam._id, kAva, 15_000);
// Family B: signs in; Kai adds a favorite in the browser; Lu has no backed Magic; Mo's parent set a $10 max.
const B = await mkFamily("Fir", PW);
const kKai = await mkKid(B.fam._id, "Kai");
const kLu = await mkKid(B.fam._id, "Lu");
const kMo = await mkKid(B.fam._id, "Mo", { photoGiftMaxCents: 1000 });
await credit(B.fam._id, kKai, 5_000);
await credit(B.fam._id, kMo, 5_000);
// Family C: children whose wish rows make the totals (seeded rows; their names must never show either).
const C = await mkFamily("Pine");
const wishers: string[] = [];
for (const n of ["Wren", "Xia", "Yul", "Zed", "Quin", "Rae", "Sol", "Tia"]) wishers.push(await mkKid(C.fam._id, n));
const NAMES = [`Ava${tag}`, `Elf${tag}`, `Pine${tag}`, ...["Wren", "Xia", "Yul", "Zed", "Quin", "Rae", "Sol", "Tia"].map((n) => `${n}${tag}`)];
const noNames = (html: string) => NAMES.every((n) => !html.includes(n));
const seedWish = (kidId: string, itemId: string, priceCents: number) =>
  WishListItem.collection.insertOne({ kidId: oid(kidId), familyId: C.fam._id, itemId: oid(itemId), storeId: oid(houseId), seasonYear: year, costCentipoints: priceCents, fundedCentipoints: 0, status: "active", surprise: false, createdAt: new Date(), updatedAt: new Date() });

const TODAY = isoDay(calendarDateIn(new Date()));
const lego = (slug: string) => `https://www.lego.com/en-us/product/${slug}-${tag}`;
const shopInput = (over: Record<string, unknown>) => ({ retailer: "lego", titleEs: "", taxShipCents: 0, imageUrl: "", notBlocked: true, inStock: true, recallCheckedOn: TODAY, ...over });
const itemOf = (id: string) =>
  Item.findById(id).lean<{ status: string; priceCents: number; privateForKidId?: unknown; photoRequestId?: unknown; productKey?: string; ageGrade?: string; inventory: number; favorite?: { source: string; checkedAt: Date; flagReason?: string; failCount?: number; lastSeenCents?: number }; soft?: { confirmedCents?: number; pendingCents?: number; flagReason?: string; failCount?: number } }>();

// P1: a child's photo request, approved WITH "share" (service path; the browser approve is in browser-snap-admin.ts).
const [req1] = await PhotoGiftRequest.create([{ familyId: A.fam._id, kidId: kAva, seasonYear: year, status: "pending_admin", ai: { category: "toy", screenPhoto: false, brand: "Acme", productName: "Robot", visibleIdentifiers: [], ageGrade: "6_8", confidence: "high" } }]);
const ap1 = await approvePhotoGift(admin.id, String(req1!._id), {
  mode: "approve",
  ageSuitable: true,
  notBlocked: true,
  recallCheckedOn: TODAY,
  retailer: "lego",
  productUrl: lego("robot"),
  title: `Robot Pal ${tag}`,
  titleEs: `Robot amigo ${tag}`,
  listPriceCents: 2000,
  taxShipCents: 0,
  imageUrl: "",
  exactMatch: true,
  shareFavorite: true,
});
const P1 = ap1.ok ? ap1.favorite?.itemId ?? "" : "";
// P2: added straight to the shop (Elf pick), amazon, age 3-5. P4-P6: re-check fixtures (marker in the link).
const ad2 = await addToShop(admin.id, shopInput({ retailer: "amazon", productUrl: `https://www.amazon.com/price-1000/dp/B0${tag.toUpperCase()}`, title: `Puzzle Box ${tag}`, titleEs: `Caja rompecabezas ${tag}`, listPriceCents: 1000, ageGrade: "3_5" }));
const ad4 = await addToShop(admin.id, shopInput({ productUrl: lego("recheck-over"), title: `Over Kit ${tag}`, listPriceCents: 500, ageGrade: "all_ages" }));
const ad5 = await addToShop(admin.id, shopInput({ productUrl: lego("recheck-fail"), title: `Fail Kit ${tag}`, listPriceCents: 700, ageGrade: "13_plus" }));
const ad6 = await addToShop(admin.id, shopInput({ productUrl: lego("recheck-gone"), title: `Gone Kit ${tag}`, listPriceCents: 800, ageGrade: "13_plus" }));
const P2 = ad2.ok ? ad2.itemId : "";
const P4 = ad4.ok ? ad4.itemId : "";
const P5 = ad5.ok ? ad5.itemId : "";
const P6 = ad6.ok ? ad6.itemId : "";
// Totals BEFORE the first page view (the family app caches totals for 2 minutes): P1 = Ava + 3 = 4 (hidden),
// P2 = 5 (shown). Two rows of one child count once.
if (P1) for (const w of wishers.slice(0, 3)) await seedWish(w, P1, 2200);
if (P2) for (const w of wishers.slice(3, 8)) await seedWish(w, P2, 1100);
if (P2) await seedWish(wishers[3]!, P2, 1100);

const browser = await chromium.launch({ channel: "msedge", headless: true });
const errors: string[] = [];
const hydrated = (p: Page) =>
  p.waitForFunction(() => {
    const b = [...document.querySelectorAll("main button")].filter((x) => x.checkVisibility());
    return b.length > 0 && b.every((x) => !(x as HTMLButtonElement).disabled);
  }, undefined, { timeout: 60_000 });
const fam = await (await browser.newContext()).newPage();
const adm = await (await browser.newContext()).newPage();
fam.on("pageerror", (e) => errors.push(`family: ${e.message}`));
adm.on("pageerror", (e) => errors.push(`admin: ${e.message}`));
const giftsUrl = (kid: string, qs: Record<string, string> = {}, es = false) => `${familyBase}${es ? "/es" : ""}/kids/${kid}/gifts?${new URLSearchParams({ q: tag, ...qs })}`;
/** Ids shown in the favorites grid, in page order. */
const favIds = async () => fam.locator('main:visible [data-testid="favorites-grid"] li[data-gift-id]').evaluateAll((els) => els.map((e) => e.getAttribute("data-gift-id") ?? ""));
const openGifts = async (kid: string, qs: Record<string, string> = {}, es = false) => {
  await fam.goto(giftsUrl(kid, qs, es));
  await fam.locator('main:visible [data-testid="gift-count"], main:visible [data-testid="kids-favorites"]').first().waitFor({ timeout: 60_000 });
};
/** Opens a family page and returns its main text once a heading is there (pages stream in behind Suspense). */
const famText = async (url: string) => {
  await fam.goto(url);
  await fam.locator("main:visible h1").first().waitFor({ timeout: 60_000 });
  return fam.locator("main:visible").innerText();
};
const notFound = (text: string) => text.toLowerCase().includes("not found");
const shopRow = (id: string) => adm.locator(`main:visible li[data-testid="shop-row"][data-id="${id}"]`);

try {
  check("setup: approval shared → created ONE public listing", ap1.ok && ap1.favorite?.outcome === "created" && !!P1, JSON.stringify(ap1));
  check("setup: 4 shop items added", !!P2 && !!P4 && !!P5 && !!P6, JSON.stringify([ad2, ad4, ad5, ad6]));
  const pub1 = await itemOf(P1);
  check("the public listing names no child (no privateForKidId, no photoRequestId) and keeps the AI age band", !!pub1 && pub1.privateForKidId == null && pub1.photoRequestId == null && pub1.favorite?.source === "request" && pub1.ageGrade === "6_8" && pub1.priceCents === 2200);
  check("shop.add audited for the shared approval (no child in details)", !!(await AuditLog.findOne({ action: "shop.add", targetId: P1, "details.source": "request" }).lean()));
  // A second approval of the same product reuses the ONE listing (refreshed with the new admin price).
  const [req1b] = await PhotoGiftRequest.create([{ familyId: A.fam._id, kidId: kAva, seasonYear: year, status: "pending_admin", ai: { category: "toy", screenPhoto: false, brand: "Acme", productName: "Robot", visibleIdentifiers: [], ageGrade: "6_8", confidence: "high" } }]);
  const ap1b = await approvePhotoGift(admin.id, String(req1b!._id), { mode: "approve", ageSuitable: true, notBlocked: true, recallCheckedOn: TODAY, retailer: "lego", productUrl: `${lego("robot")}/`, title: `Robot Pal ${tag}`, listPriceCents: 2000, taxShipCents: 0, imageUrl: "", exactMatch: false, shareFavorite: true });
  check("same product again (trailing slash) → the SAME public listing, refreshed", ap1b.ok && ap1b.favorite?.itemId === P1 && ap1b.favorite.outcome === "refreshed", JSON.stringify(ap1b));
  check("still exactly one public listing for that product", (await Item.countDocuments({ productKey: pub1?.productKey, privateForKidId: null, "favorite.source": trusted({ $exists: true }) })) === 1);
  check("Add to shop of a product already listed → exists", ((r) => !r.ok && r.error === "exists")(await addToShop(admin.id, shopInput({ productUrl: lego("robot"), title: "dup", listPriceCents: 100, ageGrade: "6_8" }))));
  check("Add to shop without the in-stock tick → invalid", ((r) => !r.ok && r.error === "invalid")(await addToShop(admin.id, shopInput({ productUrl: lego("nostock"), title: "x", listPriceCents: 100, ageGrade: "6_8", inStock: false }))));
  check("Add to shop with an off-retailer link → invalid", ((r) => !r.ok && r.error === "invalid")(await addToShop(admin.id, shopInput({ productUrl: `https://www.lego.com.evil.example/p/${tag}`, title: "x", listPriceCents: 100, ageGrade: "6_8" }))));

  // ── 1. Admin: sign in, Add to shop in the browser (Find it → Use this → own link) ──────────────────────────────
  await adm.goto(`${adminBase}/signin`);
  await hydrated(adm);
  await adm.fill('[name="email"]', admin.email);
  await adm.fill('[name="password"]', admin.password);
  await adm.fill('[name="code"]', await admin.nextCode());
  await adm.click("main:visible button[type=submit]");
  await adm.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });
  await adm.goto(`${adminBase}/shop`);
  await adm.locator('main:visible [data-testid="shop-items"]').waitFor({ timeout: 60_000 });
  await hydrated(adm);
  check("admin nav has the Elf Shop link", (await adm.locator('nav a[href$="/shop"]').count()) > 0);
  const find = adm.locator('main:visible [data-testid="shop-find"]');
  await find.locator('[name="query"]').fill("fire station");
  await find.getByRole("button", { name: "Find it" }).click();
  await find.locator('[data-testid="candidate"]').first().waitFor({ timeout: 60_000 });
  check("Find it shows only allowlisted suggestions", !(await find.innerText()).includes("evil.example"));
  check("shop.find audited (counts only)", !!(await AuditLog.findOne({ action: "shop.find", actorUserId: oid(admin.id), "details.outcome": "ok" }).lean()));
  await find.locator('[data-testid="candidate"]').first().getByRole("button", { name: "Use this" }).click();
  const form = adm.locator('main:visible [data-testid="shop-add-form"]');
  check("Use this prefills the link but NOT the price; ticks start empty", (await form.locator('[name="productUrl"]').inputValue()).startsWith("https://www.lego.com/") && (await form.locator('[name="listPrice"]').inputValue()) === "" && !(await form.locator('[name="notBlocked"]').isChecked()) && !(await form.locator('[name="inStock"]').isChecked()));
  await form.locator('[name="productUrl"]').fill(lego("fire-station")); // this run's own product (unique per run)
  await form.locator('[name="title"]').fill(`Fire Station ${tag}`);
  await form.locator('[name="titleEs"]').fill(`Estación de bomberos ${tag}`);
  await form.locator('[name="imageUrl"]').fill(""); // no Blob token locally (the picture path is tested in browser-snap-admin)
  await form.locator('[name="listPrice"]').fill("30.00");
  await form.locator('[name="ageGrade"]').selectOption("9_12");
  await form.locator('[name="notBlocked"]').check();
  await form.locator('[name="inStock"]').check();
  await form.locator('[name="recallCheckedOn"]').fill(TODAY);
  await form.getByRole("button", { name: "Add to the shop" }).click();
  await adm.locator("main:visible").getByText("Added to the shop at $33.00").waitFor({ timeout: 60_000 });
  const p3 = await Item.findOne({ productKey: trusted({ $regex: `fire-station-${tag}$` }), "favorite.source": "shop" }).lean<{ _id: unknown; priceCents: number; ageGrade?: string; nameEs?: string }>();
  const P3 = String(p3?._id ?? "");
  check("Add to shop created a public Elf pick, server-priced ceil(30.00 × 1.10) = $33.00", !!p3 && p3.priceCents === 3300 && p3.ageGrade === "9_12" && p3.nameEs === `Estación de bomberos ${tag}`);
  check("shop.add audited with the ticks", !!(await AuditLog.findOne({ action: "shop.add", targetId: P3, "details.inStock": true, "details.notBlocked": true }).lean()));
  await adm.goto(`${adminBase}/shop`);
  await shopRow(P3).waitFor({ timeout: 60_000 });
  check("/shop lists it as Shared", (await shopRow(P3).getAttribute("data-share")) === "shared");
  check("/shop shows no child or family name", noNames(await adm.content()));

  // ── 2. Family: the Kids' favorites section, badge, totals (4 hidden, 5 shown), no names ───────────────────────
  await fam.goto(`${familyBase}/signin`);
  await hydrated(fam);
  await fam.fill('[name="email"]', B.user.email);
  await fam.fill('[name="password"]', PW);
  await fam.click("main:visible button[type=submit]");
  await fam.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });
  await openGifts(kKai);
  const ids = await favIds();
  check("Kids' favorites section shows this run's favorites", [P1, P2, P3, P4, P5, P6].every((id) => ids.includes(id)), JSON.stringify(ids));
  const card = (id: string) => fam.locator(`main:visible [data-testid="favorites-grid"] li[data-gift-id="${id}"]`);
  check("a shared request shows the 'Kids' favorite' badge", (await card(P1).locator('[data-testid="favorite-badge"]').innerText()).includes("Kids' favorite"));
  check("an admin-added one shows the 'Elf pick' badge", (await card(P2).locator('[data-testid="favorite-badge"]').innerText()).includes("Elf pick"));
  check("4 children → NO total shown", (await card(P1).locator('[data-testid="wished-by"]').count()) === 0);
  check("5 children → 'Wished by 5 kids' (a child's two rows count once)", (await card(P2).locator('[data-testid="wished-by"]').innerText()).includes("Wished by 5 kids"));
  const giftsHtml = await fam.content();
  check("gift browser HTML names no requesting child or family", noNames(giftsHtml));
  const storeGrid = await fam.locator('main:visible [data-testid="gift-grid"] li[data-gift-id]').evaluateAll((els) => els.map((e) => e.getAttribute("data-gift-id")));
  check("favorites never in the partner-store grid", ![P1, P2, P3, P4, P5, P6].some((id) => storeGrid.includes(id)));

  // ── 3. Filters: retailer, age (+ all ages), most wished ───────────────────────────────────────────────────────
  await openGifts(kKai, { retailer: "amazon" });
  check("retailer=amazon → only the amazon favorite; the partner grid is hidden", JSON.stringify(await favIds()) === JSON.stringify([P2]) && (await fam.locator('main:visible [data-testid="gift-count"]').count()) === 0, JSON.stringify(await favIds()));
  await openGifts(kKai, { age: "6_8" });
  const ageIds = await favIds();
  check("age=6_8 → the 6-8 favorite + the all-ages one only", ageIds.length === 2 && ageIds.includes(P1) && ageIds.includes(P4), JSON.stringify(ageIds));
  check("age filter shows its note", (await fam.locator("main:visible").innerText()).includes("Only gifts that say which ages they suit are shown."));
  await openGifts(kKai, { sort: "most_wished" });
  const mw = await favIds();
  // Below 5 the order uses 0 too (privacy: the sort must not reveal a small total), so the 4-kid product sorts by price
  // among the 0-kid ones: P4 ($5.50) < P5 < P6 < P1 ($22) < P3 ($33).
  check("most_wished → 5-kid product first; a 4-kid one sorts like 0 (by price)", mw[0] === P2 && JSON.stringify(mw.slice(1)) === JSON.stringify([P4, P5, P6, P1, P3]), JSON.stringify(mw));
  await openGifts(kKai, { retailer: "nope'; drop", age: "$gt", sort: "most_wished" });
  check("junk filter values are ignored (Zod .catch), the page still renders", (await favIds()).length >= 6);

  // ── 4. Adding: money rules (service) + Kai presses Add in the browser ─────────────────────────────────────────
  const gate = { favoriteGate };
  check("no backed Christmas Magic → notEnoughMagic", ((r) => !r.ok && r.error === "notEnoughMagic")(await addToList(B.parent, kLu, P1, undefined, gate)));
  check("over the parent's max ($10) → overParentMax", ((r) => !r.ok && r.error === "overParentMax")(await addToList(B.parent, kMo, P1, undefined, gate)));
  check("without the favorite gate the engine refuses a house item", ((r) => !r.ok && r.error === "itemUnavailable")(await addToList(B.parent, kKai, P1)));
  check("never as a surprise", !(await addSurprise(B.parent, kKai, P2)).ok);
  check("another family can't add for Kai", !(await addToList(A.parent, kKai, P1, undefined, gate)).ok);
  await fam.goto(`${familyBase}/kids/${kLu}/gifts/${P1}`);
  await fam.locator('main:visible [data-testid="gift-cost"]').waitFor({ timeout: 60_000 });
  check("Lu's gift page explains first (not enough ready Christmas Magic) and the button is off", (await fam.locator("main:visible").innerText()).includes("needs more Christmas Magic") && (await fam.locator("main:visible").getByRole("button", { name: "Add to my wish list" }).isDisabled()));
  await fam.goto(`${familyBase}/kids/${kKai}/gifts/${P1}`);
  await fam.locator('main:visible [data-testid="gift-cost"]').waitFor({ timeout: 60_000 });
  const detail = await fam.locator("main:visible").innerText();
  check("gift page shows the badge and how it's funded", detail.includes("Kids' favorite") && (await fam.locator('main:visible [data-testid="favorite-badge"]').count()) === 1);
  check("gift page names no requesting child or family", noNames(await fam.content()));
  const kaiBefore = await Kid.findById(kKai).lean<{ availableCentipoints: number }>();
  await hydrated(fam);
  await fam.locator("main:visible").getByRole("button", { name: "Add to my wish list" }).click();
  await fam.locator("main:visible").getByText("Added to the wish list!").waitFor({ timeout: 60_000 });
  const kaiWish = await WishListItem.findOne({ kidId: kKai, itemId: P1 }).lean<{ status: string; fundedCentipoints: number; costCentipoints: number; storeId: unknown }>();
  check("Kai's add: a house-store wish, fully funded at once (secured)", kaiWish?.status === "fully_funded" && kaiWish.fundedCentipoints === 2200 && kaiWish.costCentipoints === 2200 && String(kaiWish.storeId) === houseId, JSON.stringify(kaiWish));
  check("Kai's Christmas Magic went down by the price", (await Kid.findById(kKai).lean<{ availableCentipoints: number }>())?.availableCentipoints === (kaiBefore?.availableCentipoints ?? 0) - 2200);
  check("the same product twice → alreadyListed", ((r) => !r.ok && r.error === "alreadyListed")(await addToList(B.parent, kKai, P1, undefined, gate)));
  check("the listing keeps its big stock (one unit reserved)", (await itemOf(P1))?.inventory === 9_999);

  // ── 5. Never anywhere partners show ───────────────────────────────────────────────────────────────────────────
  const partnerBrowse = await browseGifts(parseGiftQuery({ q: tag }));
  check("browseGifts (partner grid) has none of them", partnerBrowse.items.length === 0, JSON.stringify(partnerBrowse.items.map((i) => i.name)));
  // Owner 2026-12-26: the house store IS on "Our stores" now, as the first tile (its own query), exactly once.
  check("listPartners: the house store is the FIRST tile, exactly once", ((ps) => ps[0]?.house === true && ps.filter((p) => p.house || p.name === HOUSE_STORE_NAME).length === 1)(await listPartners()));
  check("no favorite belongs to a partner store", (await Item.countDocuments({ productKey: trusted({ $regex: tag }), storeId: trusted({ $ne: oid(houseId) }) })) === 0);
  const pub = await (await browser.newContext()).newPage(); // signed out: the public page (a signed-in header names the family)
  await pub.goto(`${familyBase}/partners`);
  await pub.locator("main:visible h1").first().waitFor({ timeout: 60_000 });
  const partnersHtml = await pub.content();
  check("/partners never shows a favorite; the house store is ONE tile there (the first)", !partnersHtml.includes(tag) && (await pub.locator('main:visible [data-testid="partner"]').first().getAttribute("data-house")) === "yes" && (await pub.locator('main:visible [data-testid="partner"][data-house="yes"]').count()) === 1);
  await pub.close();
  check("giftDetail without favoritesOpen (e.g. the surprise page) → not found", (await giftDetail(P2, new Date(), { forKidId: kKai })) === null);

  // ── 6. The daily re-check (fake client) ───────────────────────────────────────────────────────────────────────
  const eightDaysAgo = new Date(Date.now() - 8 * DAY_MS);
  await Item.updateMany({ _id: trusted({ $in: [P2, P4, P5, P6].map((x) => oid(x)) }) }, { $set: { "favorite.checkedAt": eightDaysAgo } });
  await seedWish(wishers[0]!, P4, 550);
  const p4WishBefore = await WishListItem.findOne({ kidId: wishers[0], itemId: P4 }).lean();
  const client = fakeVisionClient();
  // Soft prices (2026-12-25): the fake reads the price in the link ("price-1000" = $10.00, what the admin typed for P2).
  const r1 = await runPriceChecks(new Date(), { routine: "shop", client, itemIds: [P2, P4, P5, P6] });
  check("price check run 1: 4 checked → 1 unchanged, 1 retry, 2 flagged", r1.checked === 4 && r1.same === 1 && r1.retry === 1 && r1.flagged === 2 && r1.lookups === 4, JSON.stringify(r1));
  const [i2, i4, i5, i6] = await Promise.all([itemOf(P2), itemOf(P4), itemOf(P5), itemOf(P6)]);
  check("a good read of the same price: check date moved, price unchanged", i2?.status === "active" && i2.priceCents === 1100 && i2.favorite!.checkedAt > eightDaysAgo && i2.favorite?.lastSeenCents === 1000 && i2.soft?.confirmedCents === 1100);
  check("a price far beyond the limit → hidden + flagged price_jump, OLD price stays, the found price waits for the admin", i4?.status === "hidden" && i4.favorite?.flagReason === "price_jump" && i4.soft?.flagReason === "price_jump" && i4.priceCents === 550 && i4.soft.pendingCents === Math.ceil(FAKE_RECHECK.overCents * 1.1));
  check("out of stock → hidden + flagged out_of_stock", i6?.status === "hidden" && i6.favorite?.flagReason === "out_of_stock");
  check("one failed fetch → still shown, tried again", i5?.status === "active" && i5.soft?.failCount === 1 && !i5.favorite?.flagReason && !i5.soft.flagReason);
  check("wish rows are never touched by the re-check", JSON.stringify(await WishListItem.findOne({ kidId: wishers[0], itemId: P4 }).lean()) === JSON.stringify(p4WishBefore));
  await Item.collection.updateOne({ _id: oid(P5) }, { $set: { "soft.triedAt": eightDaysAgo } }); // two failures count only on two different days
  const r2 = await runPriceChecks(new Date(), { routine: "shop", client, itemIds: [P2, P4, P5, P6] });
  const i5b = await itemOf(P5);
  check("re-check run 2: second failure in a row → hidden + fetch_failed; hidden/fresh ones skipped", r2.checked === 1 && r2.flagged === 1 && i5b?.status === "hidden" && i5b.favorite?.flagReason === "fetch_failed", JSON.stringify(r2));
  check("each check audited (shop.recheck)", (await AuditLog.countDocuments({ action: "shop.recheck", targetId: trusted({ $in: [P2, P4, P5, P6].map((x) => oid(x)) }) })) === 5);
  await Item.updateOne({ _id: P2 }, { $set: { "favorite.checkedAt": eightDaysAgo } });
  check("a zero budget fetches nothing (Mongo's limit(0) would mean 'all')", (await runPriceChecks(new Date(), { routine: "shop", client, itemIds: [P2], lookups: 0 })).checked === 0);
  check("the per-run cap is obeyed (1 page read → 1 item)", ((r) => r.checked === 1 && r.same === 1 && r.lookups === 1)(await runPriceChecks(new Date(), { routine: "shop", client, itemIds: [P2, P3], lookups: 1 })));
  await adm.goto(`${adminBase}/shop`);
  await shopRow(P4).waitFor({ timeout: 60_000 });
  check("/shop: the over-price item is flagged first with the reason", (await shopRow(P4).getAttribute("data-share")) === "flagged" && (await shopRow(P4).locator('[data-testid="shop-flag"]').getAttribute("data-reason")) === "price_jump" && (await shopRow(P4).locator('[data-testid="shop-flag"]').innerText()).includes("$1,099.99"));
  const firstRows = await adm.locator('main:visible li[data-testid="shop-row"]').evaluateAll((els) => els.slice(0, 3).map((e) => e.getAttribute("data-share")));
  check("/shop: flagged rows come first", firstRows.every((s) => s === "flagged"), JSON.stringify(firstRows));
  await openGifts(kKai);
  const afterIds = await favIds();
  check("hidden ones leave the gift browser at once", !afterIds.includes(P4) && !afterIds.includes(P5) && !afterIds.includes(P6) && afterIds.includes(P2));
  // Admin re-prices P4 in the browser → shown again at the new (human-checked) price.
  await hydrated(adm);
  const rp = shopRow(P4).locator('[data-testid="reprice-form"]');
  await rp.locator('[name="listPrice"]').fill("9.00");
  await rp.locator('[name="recallCheckedOn"]').fill(TODAY);
  await rp.locator('[name="inStock"]').check();
  await rp.getByRole("button", { name: "Save the new price" }).click();
  await adm.waitForFunction((id) => document.querySelector(`main li[data-testid="shop-row"][data-id="${id}"]`)?.getAttribute("data-share") === "shared", P4, { timeout: 60_000 });
  const i4b = await itemOf(P4);
  check("re-price: shown again at ceil(9.00 × 1.10) = $9.90, flag cleared", i4b?.status === "active" && i4b.priceCents === 990 && !i4b.favorite?.flagReason);
  check("re-price audited (via admin)", !!(await AuditLog.findOne({ action: "shop.reprice", targetId: P4, "details.via": "admin" }).lean()));

  // ── 7. Un-share hides it at once; wish rows untouched; re-share ───────────────────────────────────────────────
  await shopRow(P1).getByRole("button", { name: "Stop sharing" }).click();
  await adm.waitForFunction((id) => document.querySelector(`main li[data-testid="shop-row"][data-id="${id}"]`)?.getAttribute("data-share") === "unshared", P1, { timeout: 60_000 });
  check("un-share: archived + audited shop.share", (await itemOf(P1))?.status === "archived" && !!(await AuditLog.findOne({ action: "shop.share", targetId: P1, "details.on": false }).lean()));
  await openGifts(kKai);
  check("un-shared: gone from Kids' favorites", !(await favIds()).includes(P1));
  check("un-shared: its gift page is not found", notFound(await famText(`${familyBase}/kids/${kLu}/gifts/${P1}`)));
  check("un-shared: Kai's wish row is untouched", (await WishListItem.findOne({ kidId: kKai, itemId: P1 }).lean<{ status: string }>())?.status === "fully_funded");
  check("un-shared: a new add is refused", !(await addToList(B.parent, kMo, P1, undefined, gate)).ok);
  check("a stale tab can't flip it again (compare-and-set)", ((r) => !r.ok && r.error === "changed")(await setFavoriteShared(admin.id, P1, false, "active")));
  check("re-share (fresh price) → shared again", (await setFavoriteShared(admin.id, P1, true, "archived")).ok && (await itemOf(P1))?.status === "active");
  // Approving the same product while it is un-shared leaves the admin's "don't share" alone.
  await setFavoriteShared(admin.id, P1, false, "active");
  const [req1c] = await PhotoGiftRequest.create([{ familyId: A.fam._id, kidId: kAva, seasonYear: year, status: "pending_admin", ai: { category: "toy", screenPhoto: false, brand: "Acme", productName: "Robot", visibleIdentifiers: [], ageGrade: "6_8", confidence: "high" } }]);
  const ap1c = await approvePhotoGift(admin.id, String(req1c!._id), { mode: "approve", ageSuitable: true, notBlocked: true, recallCheckedOn: TODAY, retailer: "lego", productUrl: lego("robot"), title: `Robot Pal ${tag}`, listPriceCents: 2000, taxShipCents: 0, imageUrl: "", exactMatch: false, shareFavorite: true });
  check("an approval of an un-shared product keeps it un-shared", ap1c.ok && ap1c.favorite?.outcome === "kept_unshared" && (await itemOf(P1))?.status === "archived", JSON.stringify(ap1c));

  // ── 8. Most wished (admin, exact totals, no names) ────────────────────────────────────────────────────────────
  const mwRows = (await mostWished()).rows;
  const mwP1 = mwRows.find((r) => r.productKey === pub1?.productKey);
  check("mostWished: exact totals (P1 = Ava + 3 + Kai = 5) and share state", mwP1?.kids === 5 && mwP1.share === "unshared", JSON.stringify(mwP1));
  await adm.goto(`${adminBase}/shop/most-wished`);
  await adm.locator('main:visible [data-testid="most-wished"]').waitFor({ timeout: 60_000 });
  const mwKids = await adm.locator('main:visible tr[data-testid="most-wished-row"]').evaluateAll((els) => els.map((e) => Number(e.getAttribute("data-kids"))));
  check("/shop/most-wished lists rows ranked by total", mwKids.length >= 2 && mwKids.every((n, i) => i === 0 || mwKids[i - 1]! >= n), JSON.stringify(mwKids.slice(0, 10)));
  check("/shop/most-wished shows no child or family name", noNames(await adm.content()));
  check("kidsFavorites (service) shows a total only from 5 up", (await kidsFavorites(parseGiftQuery({ q: tag }))).every((c) => c.wishedBy === undefined || c.wishedBy >= 5));

  // ── 8b. BARCODES on Elf Shop items (docs/plans/upc-match.md Part A): three admin-only ways to save one ─────────
  // Made-up valid numbers, random per run (lib.ts mkUpc), on this run's own products: nothing to clean up by number.
  const [U1, U2, U3, U4, U5, U6, U7, USMUGGLED, U8] = await Promise.all(Array.from({ length: 9 }, () => mkUpc()));
  const kBea = await mkKid(A.fam._id, "Bea", { photoGifts: { enabledAt: new Date(), consentVersion: PHOTO_GIFTS_CONSENT_VERSION, byUserId: A.user._id } });
  const upcOf = async (id: string) => (await Item.collection.findOne({ _id: oid(id) }, { projection: { upc: 1 } }))?.upc as string | undefined;
  const publicOf = async (slug: string) => String((await Item.collection.findOne({ productKey: productKey(lego(slug)), privateForKidId: null, "favorite.source": { $exists: true } }, { projection: { _id: 1 } }))?._id ?? "");
  const barcodeAudits = (id: string) => AuditLog.find({ action: "shop.barcode", targetId: id }).sort({ createdAt: 1 }).lean<{ actorUserId: unknown; details: Record<string, unknown> }[]>();
  const noNumbers = (v: unknown) => [U1, U2, U3, U4, U5, U6, U7, USMUGGLED, U8].every((u) => !JSON.stringify(v).includes(u));
  /** A waiting request of Bea's whose picture showed barcode `upc` (or none), approved by the service like the form would. */
  const approveWith = async (upc: string | null, slug: string, over: Record<string, unknown>) => {
    const [r] = await PhotoGiftRequest.create([{ familyId: A.fam._id, kidId: kBea, seasonYear: year, status: "pending_admin", ai: { category: "toy", screenPhoto: false, brand: "Acme", productName: "Barcode toy", visibleIdentifiers: [], ageGrade: "6_8", confidence: "high", ...(upc ? { upc } : {}) } }]);
    const res = await approvePhotoGift(admin.id, String(r!._id), { mode: "approve", ageSuitable: true, notBlocked: true, recallCheckedOn: TODAY, retailer: "lego", productUrl: lego(slug), title: `Barcode ${slug} ${tag}`, listPriceCents: 1200, taxShipCents: 0, imageUrl: "", exactMatch: true, shareFavorite: true, ...over });
    return { res, reqId: String(r!._id) };
  };

  // Way 1: the tick on the approve form. The form sends a boolean; a smuggled number in the input is ignored (Zod drops it).
  const b1 = await approveWith(U1, "bcode-a", { bindBarcode: true, upc: USMUGGLED, barcode: USMUGGLED });
  const BA = await publicOf("bcode-a");
  check("approve + tick (exact, shared): the PUBLIC item carries the number from the STORED request, not one from the form", b1.res.ok && b1.res.barcodeBound === "bound" && b1.res.favorite?.outcome === "created" && (await upcOf(BA)) === U1 && (await Item.collection.countDocuments({ upc: USMUGGLED })) === 0, JSON.stringify(b1.res));
  check("…the child's private copy of that product has NO barcode", (await Item.collection.countDocuments({ privateForKidId: oid(kBea), upc: { $exists: true } })) === 0);
  const ba1 = await barcodeAudits(BA);
  check("…shop.barcode audited: op set, via approve, the request id, never the number", ba1.length === 1 && String(ba1[0]!.actorUserId) === admin.id && ba1[0]!.details.op === "set" && ba1[0]!.details.via === "approve" && ba1[0]!.details.requestId === b1.reqId && noNumbers(ba1[0]!.details), JSON.stringify(ba1));
  const apAudit = await AuditLog.findOne({ action: "photo_gift.approve", targetId: b1.reqId }).lean<{ details: Record<string, unknown> }>();
  check("…the approve audit row says barcodeBound: bound, never the number", apAudit?.details.barcodeBound === "bound" && noNumbers(apAudit?.details));
  check("…the public item still names no child or request", ((i) => !!i && i.privateForKidId == null && i.photoRequestId == null)(await Item.collection.findOne({ _id: oid(BA) })));

  const b2 = await approveWith(U2, "bcode-b", {});
  const BB = await publicOf("bcode-b");
  check("approve WITHOUT the tick → none: the public item has no barcode", b2.res.ok && b2.res.barcodeBound === "none" && !!BB && (await upcOf(BB)) === undefined, JSON.stringify(b2.res));
  const b2b = await approveWith(U2, "bcode-c", { bindBarcode: true, exactMatch: false });
  check("tick on a CLOSE match → skipped: nothing saved", b2b.res.ok && b2b.res.barcodeBound === "skipped" && (await upcOf(await publicOf("bcode-c"))) === undefined, JSON.stringify(b2b.res));
  const b2c = await approveWith(U2, "bcode-d", { bindBarcode: true, shareFavorite: false });
  check("tick WITHOUT sharing → skipped: no public item at all", b2c.res.ok && b2c.res.barcodeBound === "skipped" && (await publicOf("bcode-d")) === "", JSON.stringify(b2c.res));
  const b2d = await approveWith(null, "bcode-e", { bindBarcode: true });
  check("tick on a request whose picture had NO barcode → skipped", b2d.res.ok && b2d.res.barcodeBound === "skipped" && (await upcOf(await publicOf("bcode-e"))) === undefined, JSON.stringify(b2d.res));
  check("…so that number is on no item anywhere", (await Item.collection.countDocuments({ upc: U2 })) === 0);

  const b3 = await approveWith(U3, "bcode-a", { bindBarcode: true });
  check("an item that already HAS a number keeps it (kept): an approval never overwrites a barcode", b3.res.ok && b3.res.barcodeBound === "kept" && b3.res.favorite?.outcome === "refreshed" && (await upcOf(BA)) === U1 && (await Item.collection.countDocuments({ upc: U3 })) === 0, JSON.stringify(b3.res));
  const b3b = await approveWith(U1, "bcode-b", { bindBarcode: true });
  check("a number ANOTHER public item holds is not saved twice (taken); the approval itself still goes through", b3b.res.ok && b3b.res.barcodeBound === "taken" && (await upcOf(BB)) === undefined && (await Item.collection.countDocuments({ upc: U1 })) === 1 && (await PhotoGiftRequest.findById(b3b.reqId).lean<{ status: string }>())?.status !== "pending_admin", JSON.stringify(b3b.res));
  check("…kept / taken wrote no extra shop.barcode row", (await barcodeAudits(BA)).length === 1 && (await barcodeAudits(BB)).length === 0);
  // P1 was un-shared in section 7: an approval leaves an un-shared listing alone, barcode included.
  const b3c = await approveWith(U5, "robot", { bindBarcode: true, title: `Robot Pal ${tag}` });
  check("tick on a product whose listing is UN-SHARED → unshared: nothing saved on it", b3c.res.ok && b3c.res.favorite?.outcome === "kept_unshared" && b3c.res.barcodeBound === "unshared" && (await upcOf(P1)) === undefined, JSON.stringify(b3c.res));

  // Review 2026-12-26 (c): a tick that saved NOTHING is told on the request's row AFTER the approval (the approve form
  // leaves the page with the approval). Read back from the approve audit row: the enum only.
  const q8 = await adminPhotoGiftQueue();
  const noteOf = (id: string) => [...q8.rows, ...q8.recent].find((r) => r.id === id)?.barcodeNote;
  check("the queue carries WHY a tick saved nothing: skipped / kept / taken / unshared; nothing for 'bound' or 'not ticked'",
    noteOf(b2b.reqId) === "skipped" && noteOf(b3.reqId) === "kept" && noteOf(b3b.reqId) === "taken" && noteOf(b3c.reqId) === "unshared" && noteOf(b1.reqId) === null && noteOf(b2.reqId) === null,
    JSON.stringify([b2b, b3, b3b, b3c, b1, b2].map((b) => noteOf(b.reqId))));
  await adm.goto(`${adminBase}/photo-gifts`);
  const noteEl = (id: string) => adm.locator(`main:visible [data-id="${id}"] [data-testid="barcode-note"]`);
  await noteEl(b3b.reqId).waitFor({ timeout: 60_000 });
  check("/photo-gifts shows the note on the row the request moved to (taken, unshared, kept, skipped), in words, without a number",
    (await noteEl(b3b.reqId).getAttribute("data-outcome")) === "taken" && (await noteEl(b3b.reqId).innerText()).includes("already on another Elf Shop item") &&
      (await noteEl(b3c.reqId).getAttribute("data-outcome")) === "unshared" && (await noteEl(b3.reqId).getAttribute("data-outcome")) === "kept" && (await noteEl(b2b.reqId).getAttribute("data-outcome")) === "skipped" &&
      (await noteEl(b1.reqId).count()) === 0 && (await noteEl(b2.reqId).count()) === 0);

  // Way 2: the optional box on "Add to shop".
  const s1 = await addToShop(admin.id, shopInput({ productUrl: lego("bcode-f"), title: `Barcode F ${tag}`, listPriceCents: 900, ageGrade: "6_8", upc: U1 }));
  check("Add to shop with a number another item holds → barcodeTaken + the HOLDER's name, nothing created", !s1.ok && s1.error === "barcodeTaken" && s1.holder === `Barcode bcode-a ${tag}` && (await publicOf("bcode-f")) === "", JSON.stringify(s1));
  const s2 = await addToShop(admin.id, shopInput({ productUrl: lego("bcode-f"), title: `Barcode F ${tag}`, listPriceCents: 900, ageGrade: "6_8", upc: `${U4.slice(0, 12)}${(Number(U4[12]) + 1) % 10}` }));
  check("Add to shop with a wrong check digit → invalid, nothing created", !s2.ok && s2.error === "invalid" && (await publicOf("bcode-f")) === "", JSON.stringify(s2));
  const s3 = await addToShop(admin.id, shopInput({ productUrl: lego("bcode-f"), title: `Barcode F ${tag}`, listPriceCents: 900, ageGrade: "6_8", upc: ` ${U4.slice(0, 1)} ${U4.slice(1, 7)}-${U4.slice(7)} ` }));
  const BF = s3.ok ? s3.itemId : "";
  check("Add to shop with a number typed with spaces and a dash → stored as digits only", s3.ok && (await upcOf(BF)) === U4, JSON.stringify(s3));
  const addAudit = await AuditLog.findOne({ action: "shop.add", targetId: BF }).lean<{ details: Record<string, unknown> }>();
  check("…shop.add audited with barcode: true, never the number", addAudit?.details.barcode === true && noNumbers(addAudit?.details), JSON.stringify(addAudit?.details));
  check("…an item added without the box has no barcode, and its audit says barcode: false", (await upcOf(P2)) === undefined && (await AuditLog.findOne({ action: "shop.add", targetId: P3 }).lean<{ details: { barcode?: boolean } }>())?.details.barcode === false);

  // Way 2 in the BROWSER (review 2026-12-26 f): the box on the real "Add to shop" form. A new product of this run
  // ("bcode-g": removed with every tagged item in `finally`).
  await adm.goto(`${adminBase}/shop`);
  await adm.locator('main:visible [data-testid="shop-items"]').waitFor({ timeout: 60_000 });
  await hydrated(adm);
  const addForm = adm.locator('main:visible [data-testid="shop-add-form"]');
  const addError = (code: string) => adm.locator(`main:visible [data-testid="shop-add-form"] [data-testid="shop-add-error"][data-error="${code}"]`);
  await addForm.locator('[name="retailer"]').selectOption("lego");
  await addForm.locator('[name="productUrl"]').fill(lego("bcode-g"));
  await addForm.locator('[name="title"]').fill(`Barcode G ${tag}`);
  await addForm.locator('[name="listPrice"]').fill("9.00");
  await addForm.locator('[name="ageGrade"]').selectOption("6_8");
  await addForm.locator('[name="notBlocked"]').check();
  await addForm.locator('[name="inStock"]').check();
  await addForm.locator('[name="recallCheckedOn"]').fill(TODAY);
  const U8bad = `${U8.slice(0, 12)}${(Number(U8[12]) + 1) % 10}`;
  await addForm.locator('[name="upc"]').fill(U8bad);
  await addForm.getByRole("button", { name: "Add to the shop" }).click();
  await addError("barcodeInvalid").waitFor({ timeout: 60_000 });
  check("Add to shop (browser): a wrong check digit gets its own message; nothing created; the form keeps what was typed",
    (await addError("barcodeInvalid").innerText()).includes("not a valid barcode number") && (await publicOf("bcode-g")) === "" && (await addForm.locator('[name="upc"]').inputValue()) === U8bad && (await addForm.locator('[name="title"]').inputValue()) === `Barcode G ${tag}`);
  await hydrated(adm);
  await addForm.locator('[name="upc"]').fill(U1);
  await addForm.getByRole("button", { name: "Add to the shop" }).click();
  await addError("barcodeTaken").waitFor({ timeout: 60_000 });
  check("Add to shop (browser): a number another item holds is refused and the message NAMES that item; nothing created",
    (await addError("barcodeTaken").innerText()).includes(`already on another Elf Shop item: Barcode bcode-a ${tag}`) && (await publicOf("bcode-g")) === "" && (await Item.collection.countDocuments({ upc: U1 })) === 1);
  await hydrated(adm);
  await addForm.locator('[name="upc"]').fill(`${U8.slice(0, 1)} ${U8.slice(1, 7)} ${U8.slice(7)}`);
  await addForm.getByRole("button", { name: "Add to the shop" }).click();
  await adm.locator("main:visible").getByText("Added to the shop at $").first().waitFor({ timeout: 60_000 });
  const BG = await publicOf("bcode-g");
  check("Add to shop (browser): a number typed with spaces is stored as digits only, on the new public item", !!BG && (await upcOf(BG)) === U8 && (await Item.collection.countDocuments({ upc: U8 })) === 1);

  // Way 3: Set / change / Remove per item on /shop, in the browser. P3 (the Fire Station added in section 1) has none.
  await adm.goto(`${adminBase}/shop`);
  await shopRow(P3).waitFor({ timeout: 60_000 });
  await hydrated(adm);
  const shown = (id: string) => shopRow(id).locator('[data-testid="shop-barcode"]');
  const waitShown = (id: string, upc: string) => adm.waitForFunction(([i, u]) => document.querySelector(`main li[data-testid="shop-row"][data-id="${i}"] [data-testid="shop-barcode"]`)?.getAttribute("data-upc") === u, [id, upc] as const, { timeout: 60_000 });
  check("/shop shows the saved barcode on its item and 'none' on the others", (await shown(BA).getAttribute("data-upc")) === U1 && (await shown(P3).getAttribute("data-upc")) === "" && (await shopRow(BA).locator('[data-testid="shop-barcode-details"]').getAttribute("data-has")) === "yes");
  check("adminShopItems carries the number for the admin page", (await adminShopItems()).find((r) => r.id === BA)?.upc === U1 && (await adminShopItems()).find((r) => r.id === P3)?.upc === null);
  await shopRow(P3).locator('[data-testid="shop-barcode-details"] summary').click();
  const bform = shopRow(P3).locator('[data-testid="barcode-form"]');
  const bError = shopRow(P3).locator('[data-testid="barcode-error"]');
  check("the barcode form remembers what the page showed (seenUpc = none) and offers no Remove button yet", (await bform.locator('input[name="seenUpc"]').inputValue()) === "" && (await shopRow(P3).locator('[data-testid="barcode-clear-form"]').count()) === 0);
  await bform.locator('[name="upc"]').fill(`${U6.slice(0, 12)}${(Number(U6[12]) + 1) % 10}`);
  await bform.getByRole("button", { name: "Save barcode" }).click();
  await bError.waitFor({ timeout: 60_000 });
  check("/shop: a mistyped number (wrong check digit) is refused with its own message, nothing saved", (await bError.getAttribute("data-error")) === "barcodeInvalid" && (await bError.innerText()).includes("not a valid barcode number") && (await upcOf(P3)) === undefined);
  check("…and the box KEEPS what the admin typed (fix one digit, don't retype twelve); the page still remembers it showed none", (await bform.locator('[name="upc"]').inputValue()) === `${U6.slice(0, 12)}${(Number(U6[12]) + 1) % 10}` && (await bform.locator('input[name="seenUpc"]').inputValue()) === "");
  await hydrated(adm);
  await bform.locator('[name="upc"]').fill(U1);
  await bform.getByRole("button", { name: "Save barcode" }).click();
  await adm.waitForFunction((id) => document.querySelector(`main li[data-testid="shop-row"][data-id="${id}"] [data-testid="barcode-error"]`)?.getAttribute("data-error") === "barcodeTaken", P3, { timeout: 60_000 });
  check("/shop: a number another item holds is refused (barcodeTaken) NAMING that item, nothing saved, the box keeps the typed number", (await bError.innerText()).includes(`already on another Elf Shop item: Barcode bcode-a ${tag}`) && (await bform.locator('[name="upc"]').inputValue()) === U1 && (await upcOf(P3)) === undefined && (await Item.collection.countDocuments({ upc: U1 })) === 1);
  check("…the service names the holder too", ((r) => !r.ok && r.error === "barcodeTaken" && r.holder === `Barcode bcode-a ${tag}`)(await setShopBarcode(admin.id, { itemId: P3, upc: U1, seenUpc: "" })));
  await hydrated(adm);
  await bform.locator('[name="upc"]').fill(`${U6.slice(0, 1)} ${U6.slice(1, 7)} ${U6.slice(7)}`);
  await bform.getByRole("button", { name: "Save barcode" }).click();
  await waitShown(P3, U6);
  const p3Audits = await barcodeAudits(P3);
  check("/shop: Save barcode (typed with spaces) → stored as digits, shown on the row", (await upcOf(P3)) === U6 && (await shown(P3).innerText()).includes(`Barcode: ${U6}`));
  check("…audited: op set, via shop, not a replacement, never the number", p3Audits.length === 1 && String(p3Audits[0]!.actorUserId) === admin.id && p3Audits[0]!.details.op === "set" && p3Audits[0]!.details.via === "shop" && p3Audits[0]!.details.replaced === false && noNumbers(p3Audits[0]!.details), JSON.stringify(p3Audits));
  // Nothing a family sees changed: the number is on no family page of that item (grid, gift page, raw HTML).
  await openGifts(kKai);
  const gridHtml = await fam.content();
  await fam.goto(`${familyBase}/kids/${kKai}/gifts/${P3}`);
  await fam.locator('main:visible [data-testid="gift-cost"]').waitFor({ timeout: 60_000 });
  check("a family never sees a barcode number: not in the gift browser, not on the gift page", [U1, U4, U6].every((u) => !gridHtml.includes(u)) && !(await fam.content()).includes(U6));
  // Compare-and-set (service: two admins, two tabs).
  const stale = await setShopBarcode(admin.id, { itemId: P3, upc: U7, seenUpc: "" });
  check("a stale tab (it showed 'none') can't overwrite the number → changed", !stale.ok && stale.error === "changed" && (await upcOf(P3)) === U6, JSON.stringify(stale));
  const change = await setShopBarcode(admin.id, { itemId: P3, upc: U7, seenUpc: U6 });
  check("changing it with the number the page showed works, audited as a replacement", change.ok && change.upc === U7 && (await upcOf(P3)) === U7 && ((a) => a.length === 2 && a[1]!.details.op === "set" && a[1]!.details.replaced === true && noNumbers(a[1]!.details))(await barcodeAudits(P3)), JSON.stringify(change));
  check("saving the number it already has changes nothing and writes no audit row", (await setShopBarcode(admin.id, { itemId: P3, upc: U7, seenUpc: U7 })).ok && (await barcodeAudits(P3)).length === 2);
  check("the freed number can now go on another item; a taken one cannot (service)", (await setShopBarcode(admin.id, { itemId: BB, upc: U6, seenUpc: "" })).ok && ((r) => !r.ok && r.error === "barcodeTaken")(await setShopBarcode(admin.id, { itemId: BB, upc: U7, seenUpc: U6 })) && (await upcOf(BB)) === U6);
  check("an UN-SHARED item still counts as the holder of its number (clear it there first)", (await setShopBarcode(admin.id, { itemId: P1, upc: U5, seenUpc: "" })).ok && ((r) => !r.ok && r.error === "barcodeTaken")(await setShopBarcode(admin.id, { itemId: P2, upc: U5, seenUpc: "" })));
  const privId = String((await Item.collection.findOne({ privateForKidId: oid(kBea) }, { projection: { _id: 1 } }))?._id ?? "");
  check("a child's PRIVATE item, an unknown id, a junk id and a non-admin shape are all refused, nothing written", !!privId && ((r) => !r.ok && r.error === "notFound")(await setShopBarcode(admin.id, { itemId: privId, upc: U3, seenUpc: "" })) && ((r) => !r.ok && r.error === "notFound")(await setShopBarcode(admin.id, { itemId: String(oid()), upc: U3, seenUpc: "" })) && ((r) => !r.ok && r.error === "invalid")(await setShopBarcode(admin.id, { itemId: { $ne: null }, upc: U3, seenUpc: "" })) && ((r) => !r.ok && r.error === "invalid")(await setShopBarcode("not-an-id", { itemId: P3, upc: U3, seenUpc: U7 })) && (await Item.collection.countDocuments({ upc: U3 })) === 0);
  // Remove in the browser (the page must show the current number first: reload).
  await adm.goto(`${adminBase}/shop`);
  await shopRow(P3).waitFor({ timeout: 60_000 });
  await hydrated(adm);
  await shopRow(P3).locator('[data-testid="shop-barcode-details"] summary').click();
  check("/shop shows the changed number and now offers Remove", (await shown(P3).getAttribute("data-upc")) === U7 && (await shopRow(P3).locator('[data-testid="barcode-clear-form"] input[name="seenUpc"]').inputValue()) === U7);
  await shopRow(P3).getByRole("button", { name: "Remove barcode" }).click();
  await waitShown(P3, "");
  const p3Doc = await Item.collection.findOne({ _id: oid(P3) });
  check("/shop: Remove barcode → the field is gone from the item (not an empty string), audited as clear", !!p3Doc && !("upc" in p3Doc) && ((a) => a.length === 3 && a[2]!.details.op === "clear" && a[2]!.details.via === "shop" && noNumbers(a[2]!.details))(await barcodeAudits(P3)));
  check("a stale Remove (the number is already gone) → changed", ((r) => !r.ok && r.error === "changed")(await setShopBarcode(admin.id, { itemId: P3, upc: "", seenUpc: U7 })));
  check("after all of that each number sits on at most ONE public item", (await Promise.all([U1, U4, U5, U6, U7, U8].map((u) => Item.collection.countDocuments({ upc: u })))).every((n) => n <= 1));
  // One canonical stored form (review 2026-12-26 a): the EAN-13 spelling of a UPC-A ("0" + its 12 digits) IS that UPC-A.
  const UA = await mkUpc(12);
  const canon = await setShopBarcode(admin.id, { itemId: P3, upc: `0${UA}`, seenUpc: "" });
  check("a number typed as EAN-13 ('0' + UPC-A) is stored as the 12-digit UPC-A", canon.ok && canon.upc === UA && (await upcOf(P3)) === UA && (await Item.collection.countDocuments({ upc: `0${UA}` })) === 0, JSON.stringify(canon));
  check("…so the other spelling of the SAME barcode cannot get a second holder", ((r) => !r.ok && r.error === "barcodeTaken")(await setShopBarcode(admin.id, { itemId: P2, upc: UA, seenUpc: "" })) && ((r) => !r.ok && r.error === "barcodeTaken")(await setShopBarcode(admin.id, { itemId: P2, upc: `0${UA}`, seenUpc: "" })));

  // ── 9. Kill switch off closes the Elf Shop everywhere ────────────────────────────────────────────────────────
  await switchTo(false);
  await openGifts(kKai);
  check("switch off: no Kids' favorites section, no age/retailer favorites", (await fam.locator('main:visible [data-testid="kids-favorites"]').count()) === 0);
  check("switch off: a favorite's gift page is not found", notFound(await famText(`${familyBase}/kids/${kKai}/gifts/${P2}`)));
  check("switch off: adds refused", ((r) => !r.ok && r.error === "itemUnavailable")(await addToList(B.parent, kMo, P2, undefined, gate)));
  check("switch off: re-check skipped", (await runPriceChecks(new Date(), { routine: "shop", client, itemIds: [P2] })).skipped === "switchOff");
  await adm.goto(`${adminBase}/shop`);
  check("switch off: /shop says so", await adm.locator("main:visible").getByText("switched off").first().waitFor({ timeout: 60_000 }).then(() => true, () => false));
  await switchTo(true);

  // ── 10. Spanish (last: /es sets the locale cookie) ──────────────────────────────────────────────────────────────────
  await openGifts(kKai, {}, true);
  const esText = await fam.locator("main:visible").innerText();
  check("Spanish: section title, badge, Spanish name, total", esText.includes("Favoritos de los niños") && esText.includes("Elegido por los duendes") && esText.includes(`Caja rompecabezas ${tag}`) && esText.includes("Lo desean 5 niños"));
  await adm.goto(`${adminBase}/es/shop`);
  await adm.locator('main:visible [data-testid="shop-items"]').waitFor({ timeout: 60_000 });
  check("Spanish admin page: the barcode tools", ((x) => x.includes("Código de barras: ninguno") && x.includes("Guardar código de barras"))((await adm.locator('main:visible [data-testid="shop-items"]').textContent()) ?? ""));
  check("Spanish admin page + nav", (await adm.locator("main:visible h1").innerText()).includes("Tienda de los duendes") && (await adm.locator('nav a[href$="/shop"]').allTextContents()).some((x) => x.includes("Tienda de los duendes")));
  check("no page errors in the browser", errors.length === 0, errors.join(" | "));
} catch (e) {
  check("ran to the end", false, e instanceof Error ? e.message.split("\n")[0] : String(e));
} finally {
  await browser.close();
  const itemIds = (await Item.collection.find({ $or: [{ productKey: { $regex: tag } }, { privateForKidId: { $in: kids } }] }).project({ _id: 1 }).toArray()).map((r) => r._id);
  const reqIds = (await PhotoGiftRequest.collection.find({ familyId: { $in: fams } }).project({ _id: 1 }).toArray()).map((r) => r._id);
  await WishListItem.collection.deleteMany({ $or: [{ kidId: { $in: kids } }, { itemId: { $in: itemIds } }] });
  await Transaction.collection.deleteMany({ kidId: { $in: kids } });
  await Payment.collection.deleteMany({ stripePaymentIntentId: { $in: piIds } });
  await Item.collection.deleteMany({ _id: { $in: itemIds } });
  await PhotoGiftRequest.collection.deleteMany({ familyId: { $in: fams } });
  await AuditLog.collection.deleteMany({ $or: [{ actorUserId: { $in: users } }, { targetId: { $in: [...kids, ...reqIds, ...itemIds, ...users].flatMap((x) => [x, String(x)]) } }] });
  if (!houseBefore) await Store.collection.deleteOne({ _id: oid(houseId) });
  await Kid.collection.deleteMany({ _id: { $in: kids } });
  await Family.collection.deleteMany({ _id: { $in: fams } });
  await User.collection.deleteMany({ _id: { $in: users } });
  await RateLimit.collection.deleteMany({ key: { $regex: `^snapfind:admin:${admin.id}` } });
  await restore();
  await restoreGiftWrap();
  await mongoose.disconnect();
}
process.exit(report());
