/**
 * Real-browser E2E (Edge) for "Elf Shop: add any time, items stay year to year" (owner 2026-12-22,
 * docs/plans/elf-shop-persist.md). FAKE vision client only (no real Anthropic call).
 *
 * Proves:
 *  1. FROZEN (for real in December; forced in the dev DB on any other day): the admin adds to the shop (service + the
 *     real /shop form); the page explains it instead of refusing; the item is in THIS season; a child can NOT add it
 *     (engine + gift page).
 *  2. CLOSED (simulated: this season's close date = today in the dev DB, restored; and with a Dec 28 clock): add works;
 *     children still can't add. RESETTING (a Jan 1 clock): the add goes straight into the NEW season.
 *  3. The Jan 1 copy (copyElfShopCatalog with a Jan 2 clock of NEXT year): shared items arrive with price, names,
 *     age, picture (the same Blob file) and their price-check date; a hidden (flagged) one stays hidden; un-shared and
 *     PRIVATE one-child items are never copied; a product already added by hand on Jan 1 is not listed twice; running it
 *     again makes no duplicates; an item un-shared in the new season does not come back (next run, or the year after);
 *     a copy with an OLD price check is shown (soft prices rule 8, owner 2026-12-25: no 14-day gate) but is NOT fresh
 *     for securing a gift until a price check re-reads it (browser-soft-funding.ts proves the wait); the year after, the items are carried on again. Review 2026-12-22: the time-budget exit, paging, a
 *     LIMITED run (itemIds) never marks/audits, an item that can't be written makes the run THROW (year not marked),
 *     the admin's manual copy outside Jan – Mar (marker + audit with the whole season's total), two runs at once.
 *  4. /shop: the "Copy last season's Elf Shop items now" button; "Waiting for a price check: N" + the per-item marker.
 *     In the real family gift browser, season OPEN (dev DB): a carried-over item shows with its picture and a child can
 *     add it; an item whose routine price check is due is still shown (rule 8) and marked on /shop.
 *
 *   family dev server on :3010 + admin on :3002, BOTH started with SOS_FAKE_VISION=1:
 *   node --conditions=react-server --env-file=apps/family/.env.local --env-file=apps/admin/.env.local \
 *        scripts/e2e/browser-elf-shop-persist.ts http://localhost:3010 http://localhost:3002
 *
 * *_dev database only (refuses anything else). It changes this year's and next year's Season documents, the Snap a
 * Gift switch, the house store's "catalogue copied" marker and (if missing) a "reset done" record for this year: ALL
 * saved first and RESTORED in `finally`. Removes everything it created (every item whose product key carries this
 * run's tag, in every season).
 */
import { randomBytes } from "node:crypto";
import mongooseLib from "mongoose";
import { chromium, type Page } from "playwright-core";
import { hashSecret } from "@repo/auth/password";
import { AuditLog, connectDb, Family, Item, Kid, Payment, PlatformSettings, Season, SeasonReset, Store, Transaction, trusted, User, WishListItem } from "@repo/db";
import { addToShop, favoriteGate, setFavoriteShared, setShopBarcode } from "@repo/families/elf-shop";
import { runPriceChecks } from "@repo/families/soft-price";
import { FAVORITE_STOCK } from "@repo/lib/limits";
import { productKey } from "@repo/lib/photo-gifts";
import { calendarDateIn, getSeasonPhase, getSeasonYear, isoDay } from "@repo/lib/season";
import { DAY_MS } from "@repo/lib/time";
import { blobStoreIds } from "@repo/storage/blob-env";
import { blobPublicHost } from "@repo/storage/image-rules";
import { copyElfShopCatalog, elfShopCarryPending } from "@repo/stores/catalog-rollover";
import { ensureHouseStore, getHouseStoreId } from "@repo/stores/house-store";
import { getSeasonState } from "@repo/stores/season";
import { fakeVisionClient } from "@repo/vision";
import { parseGiftQuery } from "@repo/wishlists/catalog";
import { addToList, softItemFresh } from "@repo/wishlists/engine";
import { adminShopItems, kidsFavorites } from "@repo/wishlists/favorites";
import { createMfaAdmin, makeChecks, mkUpc, noGiftWrap } from "./lib.ts";

const [familyBase, adminBase] = process.argv.slice(2);
if (!familyBase || !adminBase) throw new Error("usage: browser-elf-shop-persist.ts <familyUrl> <adminUrl>");
const { check, report } = makeChecks();
// Starts with a letter: an all-digit tag at the end of a LEGO link would read as a set number (productKey).
const tag = `p${randomBytes(4).toString("hex")}`;
const started = new Date();
const year = getSeasonYear(started);
const next = year + 1;
const oid = (s?: string) => new mongooseLib.Types.ObjectId(s);
const PW = `e2e persist ${randomBytes(6).toString("hex")}`;

const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
// Gift wrapping fee off for this run (its amounts are plain prices); put back last in `finally`. See lib.ts.
const restoreGiftWrap = await noGiftWrap();
// Checked BEFORE anything is changed: the family page shows pictures through next/image, which only accepts our own
// Blob host (a made-up host would crash the page render).
const blobHost = blobStoreIds().map(blobPublicHost).find((h): h is string => !!h);
if (!blobHost) throw new Error("needs BLOB_STORE_ID or MY_SANTA_STORE_ID in the env files (the picture checks use that host)");
await Store.init();
await Item.init(); // the copy refuses to run without its two unique indexes

// Clocks (noon in Chicago = 18:00 UTC, safely inside the calendar day in the season's time zone).
const at = (iso: string) => new Date(`${iso}T18:00:00Z`);
const dec28 = at(`${year}-12-28`); // closed
const jan1 = at(`${next}-01-01`); // the reset day
const jan2 = at(`${next}-01-02`); // the copy's day
const jan2After = at(`${next + 1}-01-02`); // the year after
const jan2This = at(`${year}-01-02`); // "last January": a copy INTO the season the dev servers are in
const dayOf = (d: Date) => isoDay(calendarDateIn(d));
const TODAY = dayOf(started);

// ── Save what we change (restored in finally) ────────────────────────────────────────────────────────────────────
const houseBefore = await getHouseStoreId();
const houseId = (await ensureHouseStore()).storeId;
const savedSeasons = await Season.collection.find({ year: { $in: [year, next, next + 1] } }).toArray();
const savedSettings = await PlatformSettings.collection.findOne({ key: "platform" });
const savedMarker = (await Store.collection.findOne({ _id: oid(houseId) }))?.catalogCopiedYear as number | undefined;
const hadReset = await SeasonReset.collection.findOne({ seasonYear: year });
const setMarker = (y?: number) => Store.collection.updateOne({ _id: oid(houseId) }, y === undefined ? { $unset: { catalogCopiedYear: 1 } } : { $set: { catalogCopiedYear: y } });
const restore = async () => {
  await Season.collection.deleteMany({ year: { $in: [year, next, next + 1] } });
  if (savedSeasons.length) await Season.collection.insertMany(savedSeasons);
  await PlatformSettings.collection.deleteOne({ key: "platform" });
  if (savedSettings) await PlatformSettings.collection.insertOne(savedSettings);
  await setMarker(savedMarker);
  if (!hadReset) await SeasonReset.collection.deleteOne({ seasonYear: year });
};
/** This season's document in the dev DB: no overrides (the plain calendar), plus what a phase needs. */
const seasonDoc = async (set: Record<string, unknown>) => {
  await Season.collection.deleteOne({ year });
  await Season.collection.insertOne({ year, ...set });
};
const inDays = (d: number) => dayOf(new Date(Date.now() + d * DAY_MS));
await Season.collection.deleteMany({ year: { $in: [next, next + 1] } }); // plain calendar for the simulated years
await PlatformSettings.collection.updateOne({ key: "platform" }, { $set: { key: "platform", photoGiftsEnabled: true } }, { upsert: true });
// FROZEN: the real calendar in December (Dec 1 – 25). On any other day, a freeze date of today makes it frozen.
await seasonDoc(getSeasonPhase(started) === "frozen" ? {} : { freezeDate: TODAY, closeDate: inDays(5) });
const frozenForReal = getSeasonPhase(started) === "frozen";

// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────────────────────────
const admin = await createMfaAdmin(`e2e-persistadmin-${tag}@spiritofsanta.test`);
const user = await User.create({ email: `e2e-persist-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(PW), role: "parent", status: "active" });
const fam = await Family.create({ ownerUserId: user._id, familyName: `Persist${tag}`, consent: { version: "test", acceptedAt: new Date() } });
await User.updateOne({ _id: user._id }, { $set: { familyId: fam._id } });
const parent = { id: String(user._id), familyId: String(fam._id) };
const kidDoc = await Kid.create({ familyId: fam._id, firstName: `Kai${tag}`, birthYear: 2017, displayName: "K.", itemCap: 5, registration: { status: "registered", registeredAt: new Date(), method: "card" } });
const kKai = String(kidDoc._id);
// Backed Christmas Magic: a tip 10 days old (past the 7-day hold), ledger row + balance (snap-money.ts pattern).
const pi = `pi_e2epersist${randomBytes(6).toString("hex")}`;
{
  const paidAt = new Date(Date.now() - 10 * DAY_MS);
  const cp = 5_000;
  const cents = Math.ceil((cp * 150) / 100);
  await Payment.collection.insertOne({ stripePaymentIntentId: pi, livemode: false, purpose: "tip", status: "succeeded", seasonYear: year, kidId: kidDoc._id, familyId: fam._id, fulfilment: "credited", pointsCreditedCentipoints: cp, amountCents: cents, currency: "usd", refundedCents: 0, succeededAt: paidAt, createdAt: paidAt, updatedAt: paidAt });
  await Transaction.collection.insertOne({ kidId: kidDoc._id, familyId: fam._id, seasonYear: year, type: "earn_tip", amountCentipoints: cp, cents, stripePaymentIntentId: pi, idempotencyKey: `stripe:pi:${pi}`, createdAt: paidAt });
  await Kid.updateOne({ _id: kidDoc._id }, { $inc: { availableCentipoints: cp } });
}

const lego = (slug: string) => `https://www.lego.com/en-us/product/${slug}-${tag}`;
const shopInput = (over: Record<string, unknown>) => ({ retailer: "lego", titleEs: "", taxShipCents: 0, imageUrl: "", notBlocked: true, inStock: true, recallCheckedOn: TODAY, ageGrade: "6_8", listPriceCents: 1000, ...over });
type Pub = { _id: unknown; upc?: string; seasonYear: number; status: string; name: string; nameEs?: string; priceCents: number; inventory: number; ageGrade?: string; retailer?: string; productUrl?: string; productKey?: string; privateForKidId?: unknown; photoRequestId?: unknown; copiedFromItemId?: unknown; photo?: { url?: string; pathname?: string }; favorite?: { source: string; checkedAt: Date; listPriceCents?: number; flagReason?: string; flaggedAt?: Date; lastSeenCents?: number; failCount?: number } };
const itemOf = (id: string) => Item.findById(id).lean<Pub>();
/** The copy of a source item (any season), or null. */
const copyOf = (srcId: string) => Item.findOne({ copiedFromItemId: srcId }).lean<Pub>();
const copiesOf = (srcId: string) => Item.countDocuments({ copiedFromItemId: srcId });
const publicIn = (y: number, url: string) => Item.find({ seasonYear: y, productKey: productKey(url) ?? "?", privateForKidId: null, "favorite.source": trusted({ $exists: true }) }).lean<Pub[]>();
const idOf = (r: { ok: boolean } & Record<string, unknown>) => (r.ok ? String(r.itemId) : "");
// A picture address on OUR Blob host (so next/image accepts it); the file itself doesn't exist (nothing is uploaded).
const picture = (name: string) => ({ url: `https://${blobHost}/items/${houseId}/e2e-${name}-${tag}.webp`, pathname: `items/${houseId}/e2e-${name}-${tag}.webp` });

const browser = await chromium.launch({ channel: "msedge", headless: true });
const errors: string[] = [];
const hydrated = (p: Page) =>
  p.waitForFunction(() => {
    const b = [...document.querySelectorAll("main button")].filter((x) => x.checkVisibility());
    return b.length > 0 && b.every((x) => !(x as HTMLButtonElement).disabled);
  }, undefined, { timeout: 60_000 });
const famPage = await (await browser.newContext()).newPage();
const adm = await (await browser.newContext()).newPage();
// A picture that doesn't exist answers 4xx: a network message in the console, not a page error. Page errors count.
famPage.on("pageerror", (e) => errors.push(`family: ${e.message}`));
adm.on("pageerror", (e) => errors.push(`admin: ${e.message}`));
const favIds = async () => famPage.locator('main:visible [data-testid="favorites-grid"] li[data-gift-id]').evaluateAll((els) => els.map((e) => e.getAttribute("data-gift-id") ?? ""));
const openGifts = async () => {
  await famPage.goto(`${familyBase}/kids/${kKai}/gifts?${new URLSearchParams({ q: tag })}`);
  await famPage.locator('main:visible [data-testid="gift-count"], main:visible [data-testid="kids-favorites"]').first().waitFor({ timeout: 60_000 });
};
const shopRow = (id: string) => adm.locator(`main:visible li[data-testid="shop-row"][data-id="${id}"]`);
const gate = { favoriteGate };

try {
  // ── 1. FROZEN: add works (service + browser), a child can't add ────────────────────────────────────────────────
  const s0 = await getSeasonState();
  check(`the season is frozen now (${frozenForReal ? "for real: December" : "forced in the dev DB"})`, s0.phase === "frozen" && s0.year === year, JSON.stringify({ phase: s0.phase, year: s0.year }));
  const a1 = await addToShop(admin.id, shopInput({ productUrl: lego("rocket"), title: `Rocket ${tag}`, titleEs: `Cohete ${tag}`, listPriceCents: 2000 }));
  const S1 = idOf(a1);
  const s1 = S1 ? await itemOf(S1) : null;
  check("frozen: Add to shop works (it used to answer seasonClosed)", a1.ok && !!s1, JSON.stringify(a1));
  check("frozen: the item is a shared public listing of THIS season, server-priced", !!s1 && s1.seasonYear === year && s1.status === "active" && s1.priceCents === 2200 && s1.privateForKidId == null && s1.favorite?.source === "shop" && s1.inventory === FAVORITE_STOCK);
  check("frozen: shop.add audited with the safety ticks and the recall date", !!(await AuditLog.findOne({ action: "shop.add", targetId: S1, "details.inStock": true, "details.notBlocked": true, "details.recallCheckedOn": TODAY }).lean()));
  // The safety checks are the same as in the open season.
  const bad1 = await addToShop(admin.id, shopInput({ productUrl: lego("nostock"), title: `No stock ${tag}`, inStock: false }));
  check("frozen: without the in-stock tick → invalid", !bad1.ok && bad1.error === "invalid", JSON.stringify(bad1));
  const bad2 = await addToShop(admin.id, shopInput({ productUrl: lego("oldrecall"), title: `Old recall ${tag}`, recallCheckedOn: dayOf(new Date(Date.now() - 30 * DAY_MS)) }));
  check("frozen: a recall check 30 days old → recallCheck (still needs a RECENT one)", !bad2.ok && bad2.error === "recallCheck", JSON.stringify(bad2));
  const bad3 = await addToShop(admin.id, shopInput({ productUrl: lego("rocket"), title: `Dup ${tag}` }));
  check("frozen: the same product again → exists", !bad3.ok && bad3.error === "exists", JSON.stringify(bad3));
  check("frozen: a child can NOT add it (engine: seasonNotOpen)", ((r) => !r.ok && r.error === "seasonNotOpen")(await addToList(parent, kKai, S1, undefined, gate)));

  // Admin in the browser.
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
  const note = adm.locator('main:visible [data-testid="shop-season-note"]');
  check("/shop frozen: says you can still add, and that it is ready when the season opens", (await note.count()) === 1 && (await note.innerText()).includes("You can still add to the shop"));
  check("/shop frozen (soft prices rule 8): families see a shared item as soon as the season is open; its price is checked again before any gift of it is secured", (await note.innerText()).includes("families see a shared item as soon as the season is open") && (await note.innerText()).includes("price is checked again before any gift of it is secured"));
  check("/shop frozen: the note is information (role=status), not an error", (await adm.locator('main:visible [role="status"]:has([data-testid="shop-season-note"])').count()) === 1);
  check("/shop says items stay year after year until you stop sharing", (await adm.locator('main:visible [data-testid="shop-stays-note"]').innerText()).includes("year after year"));
  check("/shop no longer shows the old 'nothing can be added to the shop' message", !(await adm.locator("main:visible").innerText()).includes("nothing can be added to the shop"));
  const form = adm.locator('main:visible [data-testid="shop-add-form"]');
  await form.locator('[name="retailer"]').selectOption("lego");
  await form.locator('[name="productUrl"]').fill(lego("fire-station"));
  await form.locator('[name="title"]').fill(`Fire Station ${tag}`);
  await form.locator('[name="titleEs"]').fill(`Estación de bomberos ${tag}`);
  await form.locator('[name="listPrice"]').fill("30.00");
  await form.locator('[name="ageGrade"]').selectOption("9_12");
  await form.locator('[name="notBlocked"]').check();
  await form.locator('[name="inStock"]').check();
  await form.locator('[name="recallCheckedOn"]').fill(TODAY);
  await form.getByRole("button", { name: "Add to the shop" }).click();
  await adm.locator("main:visible").getByText("Added to the shop at $33.00").waitFor({ timeout: 60_000 });
  const [a2] = await publicIn(year, lego("fire-station"));
  const A2 = String(a2?._id ?? "");
  check("frozen, in the browser: the /shop form adds it ($33.00, this season)", !!a2 && a2.priceCents === 3300 && a2.seasonYear === year && a2.status === "active");
  await adm.goto(`${adminBase}/shop`);
  await shopRow(A2).waitFor({ timeout: 60_000 });
  check("/shop lists both new items as Shared", (await shopRow(A2).getAttribute("data-share")) === "shared" && (await shopRow(S1).getAttribute("data-share")) === "shared");

  // Family in the browser: the child sees why it can't be added now.
  await famPage.goto(`${familyBase}/signin`);
  await hydrated(famPage);
  await famPage.fill('[name="email"]', user.email);
  await famPage.fill('[name="password"]', PW);
  await famPage.click("main:visible button[type=submit]");
  await famPage.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });
  await famPage.goto(`${familyBase}/kids/${kKai}/gifts/${S1}`);
  await famPage.locator('main:visible [data-testid="gift-cost"]').waitFor({ timeout: 60_000 });
  const frozenGift = await famPage.locator("main:visible").innerText();
  const addBtn = famPage.locator("main:visible").getByRole("button", { name: "Add to my wish list" });
  check("frozen: the child's gift page says wish lists can't change now, and has no working Add button",
    frozenGift.includes("Wish lists can be changed while the season is open") && ((await addBtn.count()) === 0 || (await addBtn.isDisabled())));
  check("frozen: nothing was put on the wish list", (await WishListItem.countDocuments({ kidId: kKai })) === 0);

  // ── 2. CLOSED (simulated) and RESETTING ──────────────────────────────────────────────────────────────────────
  await seasonDoc({ freezeDate: inDays(-3), closeDate: TODAY }); // close = FIRST closed day → closed today
  const sClosed = await getSeasonState();
  check("simulated: the season is closed today (dev DB), still this year", sClosed.phase === "closed" && sClosed.year === year, sClosed.phase);
  const c1 = await addToShop(admin.id, shopInput({ productUrl: lego("sled"), title: `Sled ${tag}` }));
  const C1 = idOf(c1);
  check("closed: Add to shop works, into THIS season (the Jan 1 copy carries it on)", c1.ok && (await itemOf(C1))?.seasonYear === year, JSON.stringify(c1));
  check("closed: a child can NOT add it", !(await addToList(parent, kKai, C1, undefined, gate)).ok);
  check("closed: the admin's shop list shows it at once", (await adminShopItems()).some((r) => r.id === C1));
  await seasonDoc(frozenForReal ? {} : { freezeDate: TODAY, closeDate: inDays(5) }); // back to frozen
  const c2 = await addToShop(admin.id, shopInput({ productUrl: lego("drum"), title: `Drum ${tag}`, recallCheckedOn: dayOf(dec28) }), { now: dec28 });
  check("Dec 28 clock (closed by the calendar): add works, this season", c2.ok && (await itemOf(idOf(c2)))?.seasonYear === year, JSON.stringify(c2));
  const sJan1 = await getSeasonState(jan1);
  // (A dev DB that already holds a finished reset record for this year would read "open" on Jan 1: also fine.)
  check("Jan 1 clock: the season year is the NEW year and the reset has not run (resetting)", sJan1.year === next && (hadReset ? sJan1.phase !== "closed" : sJan1.phase === "resetting"), JSON.stringify({ y: sJan1.year, p: sJan1.phase }));

  // ── 3. The Jan 1 copy ────────────────────────────────────────────────────────────────────────────────────────
  // Sources in THIS season. S1 gets a picture and a recent price check (as if the daily check confirmed it Dec 30).
  const pic1 = picture("rocket");
  await Item.collection.updateOne({ _id: oid(S1) }, { $set: { photo: pic1, "favorite.checkedAt": new Date(jan2.getTime() - 3 * DAY_MS) } });
  // Barcode on Elf Shop items (docs/plans/upc-match.md Part A): S1 gets a barcode number, saved the way an admin does
  // it on /shop. The Jan 1 copy must carry it (a made-up valid number, random per run: lib.ts mkUpc).
  const S1_UPC = await mkUpc();
  check("setup: an admin saves a barcode on a shared item", (await setShopBarcode(admin.id, { itemId: S1, upc: S1_UPC, seenUpc: "" })).ok && (await itemOf(S1))?.upc === S1_UPC);
  const S2 = idOf(await addToShop(admin.id, shopInput({ productUrl: lego("castle"), title: `Castle ${tag}` }))); // flagged → hidden
  const flaggedAt = new Date(Date.now() - 2 * DAY_MS);
  await Item.collection.updateOne({ _id: oid(S2) }, { $set: { status: "hidden", "favorite.flagReason": "over_price", "favorite.flaggedAt": flaggedAt, "favorite.lastSeenCents": 1900, "favorite.failCount": 1 } });
  const S3 = idOf(await addToShop(admin.id, shopInput({ productUrl: lego("boat"), title: `Boat ${tag}` }))); // un-shared = "deleted"
  check("setup: un-share an item this season", (await setFavoriteShared(admin.id, S3, false, "active")).ok);
  // S4: a PRIVATE one-child photo gift. S4b: hand-made bad data (private AND a listing): must not be copied either.
  const S4 = oid();
  const S4b = oid();
  const priv = { storeId: oid(houseId), seasonYear: year, priceCents: 900, inventory: 1, status: "active", retailer: "lego", privateForKidId: kidDoc._id, photoRequestId: oid(), createdAt: new Date(), updatedAt: new Date() };
  await Item.collection.insertOne({ _id: S4, ...priv, name: `Private Bear ${tag}`, productUrl: lego("bear"), productKey: productKey(lego("bear")), photo: picture("bear") });
  await Item.collection.insertOne({ _id: S4b, ...priv, name: `Private Fox ${tag}`, productUrl: lego("fox"), productKey: productKey(lego("fox")), favorite: { source: "request", checkedAt: new Date(), failCount: 0 } });
  const S5 = idOf(await addToShop(admin.id, shopInput({ productUrl: lego("train"), title: `Train ${tag}` }))); // also added by hand on Jan 1
  // Review 2026-12-26 (e): last season's Train HAS a barcode; the one added by hand on Jan 1 has none. The copy skips
  // the product (already listed) but must put the barcode on the hand-added listing (BARCODE BACKFILL).
  const S5_UPC = await mkUpc();
  check("setup: last season's Train gets a barcode", (await setShopBarcode(admin.id, { itemId: S5, upc: S5_UPC, seenUpc: "" })).ok);
  const r1 = await addToShop(admin.id, shopInput({ productUrl: lego("train"), title: `Train new ${tag}`, listPriceCents: 1500, recallCheckedOn: dayOf(jan1) }), { now: jan1 });
  const R1 = idOf(r1);
  check("Jan 1 (resetting, before the copy): Add to shop works and goes straight into the NEW season", r1.ok && (await itemOf(R1))?.seasonYear === next, JSON.stringify(r1));
  const S6 = idOf(await addToShop(admin.id, shopInput({ productUrl: lego("kite"), title: `Kite ${tag}` }))); // un-shared AFTER the copy
  const S7 = idOf(await addToShop(admin.id, shopInput({ productUrl: lego("globe-price-1000"), title: `Globe ${tag}` }))); // price check 40 days old
  const oldCheck = new Date(jan2.getTime() - 40 * DAY_MS);
  await Item.collection.updateOne({ _id: oid(S7) }, { $set: { "favorite.checkedAt": oldCheck } });
  const sources = [S1, S2, S3, String(S4), String(S4b), S5, S6, S7, C1, A2];
  check("setup: every source item exists", sources.every(Boolean) && !!R1);

  // (Skipped when this script itself runs in January – March: then today IS inside the window.)
  if (calendarDateIn(started).month > 3) check("outside January – March (today's clock): the copy does nothing", (await copyElfShopCatalog(started, { itemIds: sources })).status === "notQ1");
  // LIMITED runs (`itemIds`: only this run's items, on the shared dev DB): they never touch the whole-store marker and
  // write no audit row. The marker and the audit row are proven further down with full runs.
  await setMarker(undefined);
  const markerNow = async () => (await Store.findById(houseId).lean<{ catalogCopiedYear?: number }>())?.catalogCopiedYear;
  const carryAudits = (filter: Record<string, unknown> = {}) => AuditLog.find({ action: "shop.carry_over", targetId: houseId, createdAt: trusted({ $gte: started }), ...filter }).sort({ createdAt: -1 }).lean<{ actorUserId?: unknown; details: { year: number; copiesInSeason: number; lastRunCopied: number; lastRunSkipped: number; lastRunBarcodesBackfilled: number; manual: boolean } }[]>();
  const run0 = await copyElfShopCatalog(jan2, { itemIds: sources, timeBudgetMs: -1 });
  check("time budget used up: the run stops unfinished, copies nothing, marks nothing", run0.status === "done" && !run0.finished && !run0.marked && run0.copied === 0 && (await copiesOf(S1)) === 0 && (await markerNow()) === undefined, JSON.stringify(run0));
  const run1 = await copyElfShopCatalog(jan2, { itemIds: sources, batchSize: 2 }); // 7 sources in pages of 2
  check("Jan 2: the copy ran (in pages of 2): 6 copied (shared ×5 + hidden ×1), 1 skipped (already listed by hand)", run1.status === "done" && run1.year === next && run1.copied === 6 && run1.skipped === 1 && run1.finished, JSON.stringify(run1));
  const r1Audits = () => AuditLog.find({ action: "shop.barcode", targetId: R1 }).sort({ createdAt: 1 }).lean<{ actorUserId?: unknown; details: Record<string, unknown> }[]>();
  check("…and the hand-added Train got last season's BARCODE (backfill: counted, 1)", run1.status === "done" && run1.barcodes === 1 && (await itemOf(R1))?.upc === S5_UPC && (await itemOf(S5))?.upc === S5_UPC, JSON.stringify(run1));
  check("…audited on that item: op set, via carry_over, no actor (the daily job), never the number", ((a) => a.length === 1 && a[0]!.actorUserId == null && a[0]!.details.op === "set" && a[0]!.details.via === "carry_over" && !JSON.stringify(a[0]!.details).includes(S5_UPC))(await r1Audits()));
  check("a limited run does NOT mark the house store done and writes no audit row", run1.status === "done" && !run1.marked && (await markerNow()) === undefined && (await carryAudits()).length === 0);
  const c1copy = await copyOf(S1);
  const src1 = await itemOf(S1);
  check("a shared item is in the NEW season: name, Spanish name, price, age, retailer, link, key, Elf pick, shared",
    !!c1copy && c1copy.seasonYear === next && c1copy.status === "active" && c1copy.name === `Rocket ${tag}` && c1copy.nameEs === `Cohete ${tag}` && c1copy.priceCents === 2200 && c1copy.ageGrade === "6_8" &&
      c1copy.retailer === "lego" && c1copy.productUrl === lego("rocket") && c1copy.productKey === src1?.productKey && c1copy.favorite?.source === "shop" && c1copy.favorite.listPriceCents === 2000);
  check("…with its PICTURE (the same Blob file: nothing is copied or deleted)", c1copy?.photo?.url === pic1.url && c1copy.photo.pathname === pic1.pathname && (await itemOf(S1))?.photo?.pathname === pic1.pathname);
  check("…its price-check date is carried as it is (not made 'today'), stock starts fresh", c1copy?.favorite?.checkedAt.getTime() === src1?.favorite?.checkedAt.getTime() && c1copy?.inventory === FAVORITE_STOCK);
  check("…and it names no child or request", !!c1copy && c1copy.privateForKidId == null && c1copy.photoRequestId == null);
  const c1raw = await Item.collection.findOne({ copiedFromItemId: oid(S1) });
  check("…and its BARCODE number came along unchanged (it names the product, not a season)", c1copy?.upc === S1_UPC && c1raw?.upc === S1_UPC && (await itemOf(S1))?.upc === S1_UPC);
  const c7raw = await Item.collection.findOne({ copiedFromItemId: oid(S7) });
  check("…while a copy of an item WITHOUT a barcode has no barcode field at all", !!c7raw && !("upc" in c7raw));
  const c2copy = await copyOf(S2);
  check("a HIDDEN (flagged) item is copied STILL hidden, with its flag", c2copy?.seasonYear === next && c2copy.status === "hidden" && c2copy.favorite?.flagReason === "over_price" && c2copy.favorite.lastSeenCents === 1900 && c2copy.favorite.failCount === 1 && c2copy.favorite.flaggedAt?.getTime() === flaggedAt.getTime());
  check("an UN-SHARED item is NOT copied", (await copiesOf(S3)) === 0 && (await publicIn(next, lego("boat"))).length === 0);
  check("PRIVATE one-child photo gifts are NEVER copied (also not a hand-made one that looks like a listing)",
    (await copiesOf(String(S4))) === 0 && (await copiesOf(String(S4b))) === 0 && (await Item.countDocuments({ seasonYear: next, productKey: trusted({ $in: [productKey(lego("bear")), productKey(lego("fox"))] }) })) === 0 &&
      (await Item.countDocuments({ seasonYear: next, privateForKidId: kidDoc._id })) === 0);
  const trains = await publicIn(next, lego("train"));
  check("a product already added by hand on Jan 1 is NOT listed twice (the hand-added one stays)", trains.length === 1 && String(trains[0]!._id) === R1 && trains[0]!.priceCents === 1650 && (await copiesOf(S5)) === 0, JSON.stringify(trains.map((t) => t._id)));
  check("items added while FROZEN (browser) and while CLOSED are in the new season", (await copyOf(A2))?.seasonYear === next && (await copyOf(C1))?.seasonYear === next);
  check("last season's items are untouched (still there, still this year)", (await itemOf(S1))?.seasonYear === year && (await itemOf(S1))?.status === "active" && (await itemOf(S2))?.status === "hidden");

  // Shown to families? (the gift browser's own query, with a Jan 2 clock)
  const shownAt = async (now: Date) => (await kidsFavorites(parseGiftQuery({ q: tag }), now)).map((f) => f.id);
  const shown1 = await shownAt(jan2);
  check("Jan 2, gift browser query: the carried-over item with a recent price check IS shown", shown1.includes(String(c1copy?._id)), JSON.stringify(shown1));
  check("…the hidden copy is NOT shown", !shown1.includes(String(c2copy?._id)));
  const c7copy = await copyOf(S7);
  // Soft prices rule 8 (owner 2026-12-25): the 14-day gate is gone, so the copy is SHOWN. The safety moved to the
  // moment of securing: a gift only becomes fully funded on a FRESH validated price (softItemFresh; the wait and the
  // priority check are proven in browser-soft-funding.ts). The copy must keep its OLD check date (never "fresh").
  check("a copy whose price check is 40 days old IS shown (rule 8), keeps its old check date, and is NOT fresh for securing a gift", !!c7copy && c7copy.status === "active" && c7copy.favorite?.checkedAt.getTime() === oldCheck.getTime() && shown1.includes(String(c7copy._id)) && !softItemFresh(c7copy as unknown as Parameters<typeof softItemFresh>[0], jan2));
  // The daily check picks it up once the new season is open (reset done); then it is fresh.
  if (!hadReset) await SeasonReset.collection.insertOne({ seasonYear: year, status: "done", kidsReset: 0, centipointsReset: 0, retainedCents: 0, retainedCount: 0, finishedAt: jan1, createdAt: jan1, updatedAt: jan1 });
  const openJan2 = await getSeasonState(jan2);
  if (openJan2.phase === "open") {
    const rc = await runPriceChecks(jan2, { client: fakeVisionClient(), itemIds: [String(c7copy?._id), String(c2copy?._id)] });
    check("Jan 2, season open: the daily re-check re-reads the stale copy (and leaves the hidden one alone)", rc.checked === 1 && rc.same === 1, JSON.stringify(rc));
    check("…and only THEN it is fresh for securing a gift (still shown)", (await shownAt(jan2)).includes(String(c7copy?._id)) && softItemFresh((await Item.findById(String(c7copy?._id)).lean()) as unknown as Parameters<typeof softItemFresh>[0], jan2));
  } else check("Jan 2 could be opened in the dev DB for the re-check part", false, openJan2.phase);

  // Twice = no duplicates.
  const oneEach = async () => (await Promise.all([S1, S2, S6, S7, C1, A2].map(copiesOf))).every((n) => n === 1);
  const run3 = await copyElfShopCatalog(jan2, { itemIds: sources });
  check("the copy again: nothing new, exactly one copy of each, still one Train", run3.status === "done" && run3.copied === 0 && run3.skipped === 7 && (await oneEach()) && (await publicIn(next, lego("train"))).length === 1, JSON.stringify(run3));
  check("…and no barcode is written twice (the Train keeps its one, one audit row; a copy that got its number when it was made is left alone)", run3.status === "done" && run3.barcodes === 0 && (await itemOf(R1))?.upc === S5_UPC && (await r1Audits()).length === 1 && (await copyOf(S1))?.upc === S1_UPC);
  // The one-holder rule: the Train's number now sits on ANOTHER item of the new season (an admin moved it there), and
  // the Train has none. The copy must not make a second holder.
  const globeCopy = String((await copyOf(S7))?._id ?? "");
  check("setup: an admin removes the Train's barcode in the new season and saves that number on another item there", (await setShopBarcode(admin.id, { itemId: R1, upc: "", seenUpc: S5_UPC })).ok && (await setShopBarcode(admin.id, { itemId: globeCopy, upc: S5_UPC, seenUpc: "" })).ok);
  const runHeld = await copyElfShopCatalog(jan2, { itemIds: sources });
  check("the copy again: a number ANOTHER item of the new season holds is NOT backfilled (still exactly one holder)", runHeld.status === "done" && runHeld.barcodes === 0 && (await itemOf(R1))?.upc == null && (await Item.countDocuments({ seasonYear: next, upc: S5_UPC })) === 1, JSON.stringify(runHeld));

  // "Unless I delete": un-share the Kite's copy in the NEW season → it must not come back.
  const c6copy = await copyOf(S6);
  check("setup: un-share a carried-over item in the new season", (await setFavoriteShared(admin.id, String(c6copy?._id), false, "active")).ok);
  const run4 = await copyElfShopCatalog(jan2, { itemIds: sources });
  const kites = await publicIn(next, lego("kite"));
  check("the copy runs again: the un-shared item does NOT come back (one row, still un-shared)", run4.status === "done" && run4.copied === 0 && kites.length === 1 && kites[0]!.status === "archived" && (await copiesOf(S6)) === 1, JSON.stringify(run4));
  check("…and families don't see it", !(await shownAt(jan2)).includes(String(c6copy?._id)));

  // FULL runs (the whole dev shop; every copy made since this script started is removed in `finally`).
  // (a) Bad hand-made data: a value that can't be stored. The run must FAIL loudly and must NOT mark the year done.
  const B1 = oid();
  await Item.collection.insertOne({ _id: B1, storeId: oid(houseId), seasonYear: year, name: `Broken ${tag}`, priceCents: 500, inventory: 1, status: "active", retailer: "lego", productUrl: lego("broken"), productKey: productKey(lego("broken")), favorite: { source: "shop", checkedAt: "not a date", failCount: 0 }, createdAt: new Date(), updatedAt: new Date() });
  const thrown = await copyElfShopCatalog(jan2).then(() => null, (e: unknown) => (e instanceof Error ? e.name : "error"));
  check("an item that can't be written: the run THROWS (not silently skipped) and the year is NOT marked done", thrown !== null && (await markerNow()) === undefined && (await copiesOf(String(B1))) === 0 && (await carryAudits()).length === 0, String(thrown));
  await Item.collection.deleteOne({ _id: B1 });
  // (b) A missed January – March: the automatic run does nothing in July, the admin's button does it.
  const july = at(`${next}-07-01`);
  check("July: the automatic run does nothing (outside Jan 1 – Mar 31)", (await copyElfShopCatalog(july)).status === "notQ1" && (await markerNow()) === undefined);
  check("July: /shop would offer the copy (last season's items are waiting)", (await elfShopCarryPending(july)).pending >= 7);
  const manual = await copyElfShopCatalog(july, { manual: { adminId: admin.id } });
  const inNext = await Item.countDocuments({ storeId: houseId, seasonYear: next, copiedFromItemId: trusted({ $exists: true }) });
  const [manAudit] = await carryAudits();
  check("July: the admin's 'copy now' finishes the year and marks it done; our items are not copied twice", manual.status === "done" && manual.finished && manual.marked && (await markerNow()) === next && (await oneEach()), JSON.stringify(manual));
  check("…audited with the admin as actor and the WHOLE season's total (counted in the database), this run's counters named as such",
    !!manAudit && String(manAudit.actorUserId) === admin.id && manAudit.details.manual === true && manAudit.details.year === next && manAudit.details.copiesInSeason === inNext && inNext >= 6 &&
      manual.status === "done" && manAudit.details.lastRunCopied === manual.copied && manAudit.details.lastRunSkipped === manual.skipped && manAudit.details.lastRunBarcodesBackfilled === manual.barcodes, JSON.stringify(manAudit?.details));
  check("…then nothing is waiting, and pressing again does nothing", (await elfShopCarryPending(july)).pending === 0 && (await copyElfShopCatalog(july, { manual: { adminId: admin.id } })).status === "alreadyDone" && (await carryAudits()).length === 1);
  check("the daily run after that: already done (one small read)", (await copyElfShopCatalog(jan2)).status === "alreadyDone");
  // A copy removed from the database by hand: the marker keeps the daily run from re-making it.
  await Item.collection.deleteOne({ _id: (await copyOf(C1))?._id as mongooseLib.Types.ObjectId });
  check("a copy deleted by hand is not re-made by the next daily run (marker)", (await copyElfShopCatalog(jan2)).status === "alreadyDone" && (await copiesOf(C1)) === 0);
  // (c) The automatic run in January (marker cleared): marks + audits with no actor; two at once are safe.
  await setMarker(undefined);
  const both = await Promise.all([copyElfShopCatalog(jan2), copyElfShopCatalog(jan2)]);
  const autoAudits = await carryAudits({ actorUserId: null });
  check("two automatic runs at the same moment: no duplicates, no crash, ONE of them marks the year and writes ONE audit row (no actor)",
    both.every((r) => r.status === "done" || r.status === "alreadyDone") && both.filter((r) => r.status === "done" && r.marked).length === 1 && (await oneEach()) && (await markerNow()) === next && autoAudits.length === 1 && autoAudits[0]!.details.manual === false, JSON.stringify(both));

  // The year after: carried on again; the un-shared one is gone for good.
  const nextIds = (await Item.find({ seasonYear: next, productKey: trusted({ $regex: tag }) }).select("_id").lean()).map((r) => String(r._id));
  const run5 = await copyElfShopCatalog(jan2After, { itemIds: nextIds });
  const after1 = await publicIn(next + 1, lego("rocket"));
  const after2 = await publicIn(next + 1, lego("castle"));
  check("the year after: items are carried on again (Rocket with its picture, Castle still hidden, hand-added Train too)",
    run5.status === "done" && run5.year === next + 1 && run5.copied === 7 && after1.length === 1 && after1[0]!.photo?.pathname === pic1.pathname && after1[0]!.status === "active" &&
      after2.length === 1 && after2[0]!.status === "hidden" && after2[0]!.favorite?.flagReason === "over_price" && (await publicIn(next + 1, lego("train"))).length === 1, JSON.stringify(run5));
  check("the year after: the un-shared Kite and the un-shared Boat are NOT there", (await publicIn(next + 1, lego("kite"))).length === 0 && (await publicIn(next + 1, lego("boat"))).length === 0);
  check("no private item in any later season", (await Item.countDocuments({ seasonYear: trusted({ $gt: year }), privateForKidId: kidDoc._id })) === 0);

  // ── 4. /shop "copy now" button + the family gift browser, season OPEN: a carried-over item with its picture ────
  const picL = picture("sleigh");
  const L1 = oid();
  await Item.collection.insertOne({ _id: L1, storeId: oid(houseId), seasonYear: year - 1, name: `Sleigh ${tag}`, nameEs: `Trineo ${tag}`, priceCents: 1100, inventory: 4, status: "active", retailer: "lego", productUrl: lego("sleigh"), productKey: productKey(lego("sleigh")), ageGrade: "6_8", photo: picL, favorite: { source: "shop", checkedAt: new Date(), listPriceCents: 1000, taxShipCents: 0, bufferBps: 1000, failCount: 0 }, stats: { views: 0 }, createdAt: new Date(Date.now() - 300 * DAY_MS), updatedAt: new Date() });
  // The Drum (added with the Dec 28 clock) gets an OLD price check: its routine check is due. Families still see it
  // (rule 8); /shop marks it.
  const DRUM = idOf(c2);
  await Item.collection.updateOne({ _id: oid(DRUM) }, { $set: { "favorite.checkedAt": new Date(Date.now() - 20 * DAY_MS), "soft.checkedAt": new Date(Date.now() - 20 * DAY_MS) } });
  await setMarker(undefined); // "the January copy was missed": last season's Sleigh is waiting
  await adm.goto(`${adminBase}/shop`);
  await adm.locator('main:visible [data-testid="shop-carry"]').waitFor({ timeout: 60_000 });
  await hydrated(adm);
  check("/shop offers 'Copy last season's Elf Shop items now' while last season's items are waiting", (await adm.locator('main:visible [data-testid="shop-carry"]').innerText()).includes("not been copied into this season yet"));
  const dueCount = adm.locator('main:visible [data-testid="shop-due-count"]');
  check("/shop counts the shared items whose routine price check is due and says a gift is only secured after a fresh check",
    Number(await dueCount.getAttribute("data-count")) >= 1 && (await dueCount.innerText()).includes("Routine price check due:") && (await adm.locator('main:visible [data-testid="shop-items"]').innerText()).includes("a gift is only secured after a fresh price check"));
  check("…and marks WHICH item is due (its re-price form is open); a freshly checked one is not marked",
    (await shopRow(DRUM).getAttribute("data-due")) === "yes" && (await shopRow(DRUM).locator('[data-testid="shop-due"]').innerText()).includes("Routine price check due") && (await shopRow(DRUM).locator('[data-testid="shop-reprice-details"]').getAttribute("open")) !== null && (await shopRow(DRUM).locator('[data-testid="shop-barcode-details"]').getAttribute("open")) === null &&
      (await shopRow(C1).getAttribute("data-due")) === "no" && (await shopRow(C1).locator('[data-testid="shop-due"]').count()) === 0);
  await adm.locator('main:visible [data-testid="carry-form"]').getByRole("button", { name: "Copy last season's Elf Shop items now" }).click();
  await adm.locator("main:visible").getByText(/Done: \d+ copied/).waitFor({ timeout: 60_000 });
  const lCopy = await copyOf(String(L1));
  const LC = String(lCopy?._id ?? "");
  const pressAudit = await AuditLog.findOne({ action: "shop.carry_over", targetId: houseId, actorUserId: oid(admin.id), "details.year": year, "details.manual": true }).lean();
  check("the button copied last season's item into THIS season, marked the year and is audited with the admin", lCopy?.seasonYear === year && lCopy.photo?.url === picL.url && (await markerNow()) === year && !!pressAudit);
  await adm.goto(`${adminBase}/shop`);
  await shopRow(LC).waitFor({ timeout: 60_000 });
  check("…and the button is gone once the year is done", (await adm.locator('main:visible [data-testid="shop-carry"]').count()) === 0 && (await adm.getByRole("button", { name: "Copy last season's Elf Shop items now" }).count()) === 0);
  await seasonDoc({ freezeDate: inDays(20), forceFrozen: false }); // OPEN in the dev DB (like browser-snap-favorites)
  const sOpen = await getSeasonState();
  check("the season is open in the dev DB now", sOpen.phase === "open", sOpen.phase);
  await openGifts();
  const ids = await favIds();
  check("gift browser (open season): the carried-over item is in Kids' favorites", ids.includes(LC), JSON.stringify(ids));
  check("…and so are the items the admin added during the freeze", ids.includes(S1) && ids.includes(A2));
  check("…and the shared item whose routine price check is due is shown too (rule 8: no 14-day gate)", ids.includes(DRUM));
  const card = famPage.locator(`main:visible [data-testid="favorites-grid"] li[data-gift-id="${LC}"]`);
  const imgSrc = (await card.locator("img").count()) > 0 ? `${await card.locator("img").first().getAttribute("src")} ${await card.locator("img").first().getAttribute("srcset")}` : "";
  check("…with its picture (the same file as last season's item)", decodeURIComponent(imgSrc).includes(picL.url));
  check("…and the 'Elf pick' badge", (await card.locator('[data-testid="favorite-badge"]').innerText()).includes("Elf pick"));
  await famPage.goto(`${familyBase}/kids/${kKai}/gifts/${LC}`);
  await famPage.locator('main:visible [data-testid="gift-cost"]').waitFor({ timeout: 60_000 });
  await hydrated(famPage);
  await famPage.locator("main:visible").getByRole("button", { name: "Add to my wish list" }).click();
  await famPage.locator("main:visible").getByText("Added to the wish list!").waitFor({ timeout: 60_000 });
  const wish = await WishListItem.findOne({ kidId: kKai, itemId: LC }).lean<{ status: string; costCentipoints: number; seasonYear: number }>();
  check("open season: the child adds the carried-over item in the browser (secured at once)", wish?.status === "fully_funded" && wish.costCentipoints === 1100 && wish.seasonYear === year);
  check("open season: an item added during the freeze can be added too (engine)", (await addToList(parent, kKai, S1, undefined, gate)).ok);

  // ── 5. Spanish (last: /es sets the locale cookie) ──────────────────────────────────────────────────────────────
  await seasonDoc(frozenForReal ? {} : { freezeDate: TODAY, closeDate: inDays(5) });
  await adm.goto(`${adminBase}/es/shop`);
  await adm.locator('main:visible [data-testid="shop-items"]').waitFor({ timeout: 60_000 });
  const es = await adm.locator("main:visible").innerText();
  check("Spanish /shop: the add-any-time note and the year-to-year note", es.includes("Aun así puedes agregar a la Tienda de los duendes") && es.includes("año tras año") && es.includes("dejas de compartir") && !es.includes("en cuanto abra la temporada"));
  check("Spanish /shop: the price-check count and the per-item marker", es.includes("Revisión de precio de rutina pendiente:") && es.includes("solo se asegura después de una revisión de precio reciente"));
  check("no page errors in the browser", errors.length === 0, errors.join(" | "));
} catch (e) {
  check("ran to the end", false, e instanceof Error ? e.message.split("\n")[0] : String(e));
} finally {
  await browser.close();
  // Every item of this run, in every season (copies keep the product key), plus the private fixtures.
  const itemIds = (await Item.collection.find({ $or: [{ productKey: { $regex: tag } }, { privateForKidId: kidDoc._id }] }).project({ _id: 1 }).toArray()).map((r) => r._id);
  await WishListItem.collection.deleteMany({ $or: [{ kidId: kidDoc._id }, { itemId: { $in: itemIds } }] });
  await Transaction.collection.deleteMany({ kidId: kidDoc._id });
  await Payment.collection.deleteMany({ stripePaymentIntentId: pi });
  await Item.collection.deleteMany({ _id: { $in: itemIds } });
  // The FULL runs copied the whole dev shop: remove every copy made since this script started (ours are gone already).
  await Item.collection.deleteMany({ seasonYear: { $in: [year, next, next + 1] }, copiedFromItemId: { $exists: true }, createdAt: { $gte: started } });
  // The FULL runs may also have BACKFILLED a barcode onto an item of the dev shop that is not ours (review 2026-12-26 e):
  // take it off again (each backfill wrote a shop.barcode audit row with via "carry_over"), then remove those rows.
  const backfills = await AuditLog.collection.find({ action: "shop.barcode", "details.via": "carry_over", createdAt: { $gte: started } }).project({ _id: 1, targetId: 1 }).toArray();
  await Item.collection.updateMany({ _id: { $in: backfills.map((b) => b.targetId) } }, { $unset: { upc: "" } });
  await AuditLog.collection.deleteMany({ _id: { $in: backfills.map((b) => b._id) } });
  const adminOid = oid(admin.id);
  await AuditLog.collection.deleteMany({
    $or: [
      { actorUserId: { $in: [adminOid, user._id] } },
      { targetId: { $in: [...itemIds, kidDoc._id, adminOid, user._id].flatMap((x) => [x, String(x)]) } },
      { action: "shop.carry_over", createdAt: { $gte: started } },
    ],
  });
  if (!houseBefore) await Store.collection.deleteOne({ _id: oid(houseId) });
  await Kid.collection.deleteOne({ _id: kidDoc._id });
  await Family.collection.deleteOne({ _id: fam._id });
  await User.collection.deleteMany({ _id: { $in: [adminOid, user._id] } });
  await restore();
  await restoreGiftWrap();
  await mongoose.disconnect();
}
process.exit(report());
