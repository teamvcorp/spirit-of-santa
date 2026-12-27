/**
 * Real-browser E2E (Edge) for Elf Shop SOFT PRICES, part 2: the MONEY side (owner 2026-12-25,
 * docs/plans/soft-prices.md rules 5 - 8 + the owner's margin rules). FAKE vision client only: the fake page check
 * reads the price from a marker in the offer's LINK ("price-3000" = $30.00, "recheck-fail" = the page won't load).
 *
 * Proves:
 *  1. FRESH price → an Elf Shop gift is fully funded the moment it is added, at the soft price (no page read).
 *  2. A fully funded / locked gift NEVER changes price, whatever the item does afterwards.
 *  3. STALE price → the gift WAITS in "checking the price": all its Magic stays in escrow on it, the item is queued
 *     for a PRIORITY check, nothing is double-booked when the engine runs again; the check runs (1 paid read) and the
 *     gift locks at the validated price. A second child on the same item costs NO extra read (cost per item).
 *  4. +10% → the gift "needs a little more" (kid page + admin + the parent's daily summary email); a later lower read
 *     lowers what it needs; more Magic → it locks at the validated price.
 *  5. −10% → the extra Magic is released and flows to the child's other gift (the existing surplus rule).
 *  6. +30% → item hidden, old price kept, the child's gift is held ("a child is waiting" on /shop); un-sharing is
 *     refused meanwhile; admin KEEP (browser) → locks at the old price; admin ACCEPT → needs more.
 *  7. PAY-UP (frozen season; THE FROZEN RULE, review 2026-12-26): the parent is charged the STORED missing amount, no
 *     page read. Then the review's sequence: the price rises while Checkout is open (flagged, never applied), the
 *     flag does not block pay-up, the admin accepts the higher price (existing gift unchanged), the payment lands
 *     (signed webhook on the dev server) and the gift is fully funded at the amount the parent was shown.
 *     A covered gift that waited for its price is secured at its stored amount while frozen.
 *  8. END OF PAY-UP: a covered gift nobody settled yet is HELD, not dropped (an ordinary unfinished gift drops as
 *     always); the next settle secures it. When the season is CLOSED a still-held gift drops, counted loudly.
 *  9. PARTNER-store gifts are untouched: no soft flag, cost fixed even when the store's item price changes.
 * 10. An OLD one-link item (made before soft prices) still funds; a child's PRIVATE copy borrows a fresh check.
 * 11. Admin "to buy": days waiting, the current price when it rose after the gift was secured (loud), the counter.
 *
 *   family dev server on :3010 + admin on :3002, BOTH started with SOS_FAKE_VISION=1:
 *   SOS_FAKE_VISION=1 node --conditions=react-server --env-file=apps/family/.env.local --env-file=apps/admin/.env.local \
 *        scripts/e2e/browser-soft-funding.ts http://localhost:3010 http://localhost:3002
 *
 * *_dev database only (refuses anything else). Changes this year's Season document and PlatformSettings: saved first
 * and RESTORED in `finally`. Like browser-family-payup.ts it runs the real drop-off job (closeUnfunded) on the dev
 * database. Removes everything it created.
 */
import { randomBytes } from "node:crypto";
import mongooseLib from "mongoose";
import Stripe from "stripe";
import { chromium, type Page } from "playwright-core";
import { hashSecret } from "@repo/auth/password";
import { AuditLog, connectDb, Family, Item, Kid, Payment, PlatformSettings, RateLimit, Season, Store, StripeEvent, Transaction, trusted, User, WishListItem, withTransaction } from "@repo/db";
import { sendFamilyDigests } from "@repo/families/digest";
import { addToShop, favoriteGate, setFavoriteShared } from "@repo/families/elf-shop";
import { startPayUp } from "@repo/families/payup";
import { checkItemPrice, reviewFlaggedPrice, runPriceChecks } from "@repo/families/soft-price";
import { productKey } from "@repo/lib/photo-gifts";
import { calendarDateIn, getSeasonYear, isoDay } from "@repo/lib/season";
import { DAY_MS } from "@repo/lib/time";
import { buildPaymentMetadata } from "@repo/payments/checkout";
import { ensureHouseStore, getHouseStoreId } from "@repo/stores/house-store";
import { getSeasonState } from "@repo/stores/season";
import { fakeVisionClient } from "@repo/vision";
import { kidWishList } from "@repo/wishlists/catalog";
import { addToList, lockGiftsInSession, settleItemRows, settleKid } from "@repo/wishlists/engine";
import { adminPrivateWaiting, adminShopItems } from "@repo/wishlists/favorites";
import { adminFulfilment, lockedNotBoughtCount } from "@repo/wishlists/fulfilment";
import { expectedBalances } from "@repo/wishlists/ledger-check";
import { closeUnfunded, payUpOptions, payUpWindow } from "@repo/wishlists/payup";
import { createMfaAdmin, makeChecks, noGiftWrap } from "./lib.ts";

const [familyBase, adminBase] = process.argv.slice(2);
if (!familyBase || !adminBase) throw new Error("usage: browser-soft-funding.ts <familyUrl> <adminUrl>");
// The pay-up check uses the default vision client: it must be the FAKE one in this process too.
// eslint-disable-next-line turbo/no-undeclared-env-vars
if (process.env.SOS_FAKE_VISION !== "1") throw new Error("run with SOS_FAKE_VISION=1 (no real AI calls in tests)");
// eslint-disable-next-line turbo/no-undeclared-env-vars
const whsec = process.env.STRIPE_WEBHOOK_SECRET ?? "";
if (!whsec.startsWith("whsec_")) throw new Error("STRIPE_WEBHOOK_SECRET missing");
const { check, report } = makeChecks();
const tag = `f${randomBytes(4).toString("hex")}`;
const started = new Date();
const year = getSeasonYear(started);
const oid = (s?: string) => new mongooseLib.Types.ObjectId(s);
const PW = `e2e soft ${randomBytes(6).toString("hex")}`;
const H = 3_600_000;

const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
// Gift wrapping fee off for this run (its amounts are plain prices); put back last in `finally`. See lib.ts.
const restoreGiftWrap = await noGiftWrap();
await Store.init();
await Item.init();
await WishListItem.init();

const dayOf = (d: Date) => isoDay(calendarDateIn(d));
const TODAY = dayOf(started);
const inDays = (d: number) => dayOf(new Date(Date.now() + d * DAY_MS));

// ── Save what we change (restored in finally) ────────────────────────────────────────────────────────────────────
const houseBefore = await getHouseStoreId();
const houseId = (await ensureHouseStore()).storeId;
const savedSeasons = await Season.collection.find({ year }).toArray();
const savedSettings = await PlatformSettings.collection.findOne({ key: "platform" });
const restore = async () => {
  await Season.collection.deleteMany({ year });
  if (savedSeasons.length) await Season.collection.insertMany(savedSeasons);
  await PlatformSettings.collection.deleteOne({ key: "platform" });
  if (savedSettings) await PlatformSettings.collection.insertOne(savedSettings);
};
const seasonDoc = async (set: Record<string, unknown>) => {
  await Season.collection.deleteOne({ year });
  await Season.collection.insertOne({ year, ...set });
};
await PlatformSettings.collection.updateOne({ key: "platform" }, { $set: { key: "platform", photoGiftsEnabled: true }, $unset: { priceBuffer: "" } }, { upsert: true });
await seasonDoc({ freezeDate: inDays(20), forceFrozen: false }); // OPEN in the dev DB

// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────────────────────────
const admin = await createMfaAdmin(`e2e-softfund-admin-${tag}@spiritofsanta.test`);
const user = await User.create({ email: `e2e-softfund-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(PW), role: "parent", status: "active", locale: "en" });
const fam = await Family.create({ ownerUserId: user._id, familyName: `Soft${tag}`, consent: { version: "test", acceptedAt: new Date() }, notify: { lastDigestAt: new Date(Date.now() - 2 * H) } });
await User.updateOne({ _id: user._id }, { $set: { familyId: fam._id } });
const parent = { id: String(user._id), familyId: String(fam._id) };
const piIds: string[] = [];
const evtIds: string[] = [];
const kidIds: unknown[] = [];
/** A registered child with `cp` centipoints of BACKED Christmas Magic (a tip 10 days old: past the 7-day hold). */
const mkKid = async (name: string, cp: number) => {
  const k = await Kid.create({ familyId: fam._id, firstName: `${name}${tag}`, birthYear: 2017, displayName: `${name[0]}.`, itemCap: 8, registration: { status: "registered", registeredAt: new Date(), method: "card" } });
  kidIds.push(k._id);
  if (cp > 0) await give(String(k._id), cp, 10);
  return String(k._id);
};
/** A tip (ledger row + payment + balance), `daysAgo` old. */
const give = async (kidId: string, cp: number, daysAgo: number) => {
  const pi = `pi_e2esoft${randomBytes(6).toString("hex")}`;
  piIds.push(pi);
  const paidAt = new Date(Date.now() - daysAgo * DAY_MS);
  const cents = Math.ceil((cp * 150) / 100);
  await Payment.collection.insertOne({ stripePaymentIntentId: pi, livemode: false, purpose: "tip", status: "succeeded", seasonYear: year, kidId: oid(kidId), familyId: fam._id, fulfilment: "credited", pointsCreditedCentipoints: cp, amountCents: cents, currency: "usd", refundedCents: 0, succeededAt: paidAt, createdAt: paidAt, updatedAt: paidAt });
  await Transaction.collection.insertOne({ kidId: oid(kidId), familyId: fam._id, seasonYear: year, type: "earn_tip", amountCentipoints: cp, cents, stripePaymentIntentId: pi, idempotencyKey: `stripe:pi:${pi}`, createdAt: paidAt });
  await Kid.updateOne({ _id: kidId }, { $inc: { availableCentipoints: cp } });
};
const lego = (slug: string) => `https://www.lego.com/en-us/product/${slug}-${tag}`;
const shopInput = (over: Record<string, unknown>) => ({ retailer: "lego", titleEs: "", taxShipCents: 0, imageUrl: "", notBlocked: true, inStock: true, recallCheckedOn: TODAY, ageGrade: "6_8", listPriceCents: 1000, ...over });
const created: string[] = [];
/** A shared Elf Shop item whose page reads `readCents` (retail), priced from `listCents`; `staleDays` old check. */
const mkItem = async (slug: string, listCents: number, readCents: number | string, staleDays = 0) => {
  const r = await addToShop(admin.id, shopInput({ productUrl: lego(`${slug}-${typeof readCents === "number" ? `price-${readCents}` : readCents}`), title: `${slug} ${tag}`, listPriceCents: listCents }));
  const id = r.ok ? String(r.itemId) : "";
  if (!id) throw new Error(`fixture item ${slug}: ${JSON.stringify(r)}`);
  created.push(id);
  if (staleDays > 0) await age(id, staleDays * 24);
  return id;
};
/** Make the item's last price check `hours` old (the item AND its offers). */
const age = (id: string, hours: number) => {
  const at = new Date(Date.now() - hours * H);
  return Item.collection.updateOne({ _id: oid(id) }, { $set: { "soft.checkedAt": at, "favorite.checkedAt": at, "offers.0.checkedAt": at } });
};
const pageNow = (id: string, url: string) => Item.collection.updateOne({ _id: oid(id) }, { $set: { "offers.0.url": url } });
type Row = { _id: unknown; status: string; costCentipoints: number; fundedCentipoints: number; soft?: boolean; priceCents?: number; priceCheckSince?: Date; priceUpAt?: Date; ref?: string; inventoryReserved?: boolean; needsSubstitute?: boolean; lockedAt?: Date };
const rowOf = (kidId: string, itemId: string) => WishListItem.findOne({ kidId, itemId }).lean<Row>();
const itemOf = (id: string) => Item.findById(id).lean<{ status: string; priceCents: number; soft?: { priorityAt?: Date; flagReason?: string; pendingCents?: number; checkedAt?: Date; confirmedCents?: number } }>();
const kidOf = (id: string) => Kid.findById(id).lean<{ availableCentipoints: number; escrowedCentipoints: number }>();
const client = fakeVisionClient();
const gate = { favoriteGate };
const add = (kidId: string, itemId: string) => addToList(parent, kidId, itemId, undefined, gate);
const checkNow = (ids: string[]) => runPriceChecks(new Date(), { routine: "shop", client, itemIds: ids });
/** The ledger agrees with the balances (nothing double-booked, nothing lost). */
const ledgerOk = async (kidId: string) => {
  const [k, rows] = await Promise.all([kidOf(kidId), Transaction.find({ kidId }).lean()]);
  const e = expectedBalances(rows);
  return !!k && k.availableCentipoints === e.available && k.escrowedCentipoints === e.escrowed;
};
/** A pay-up paid through the dev server's signed webhook (like browser-family-payup.ts). */
const paid = async (wishId: string, kidId: string, cents: number) => {
  const piId = `pi_e2esoftpay${randomBytes(6).toString("hex")}`;
  const evtId = `evt_e2esoftpay${randomBytes(6).toString("hex")}`;
  piIds.push(piId);
  evtIds.push(evtId);
  const md = buildPaymentMetadata({ sos_purpose: "payup", sos_kid_id: kidId, sos_family_id: String(fam._id), sos_wish_list_item_id: wishId });
  const now = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({ id: evtId, object: "event", type: "payment_intent.succeeded", livemode: false, created: now, data: { object: { id: piId, object: "payment_intent", amount: cents, amount_received: cents, currency: "usd", status: "succeeded", livemode: false, metadata: md, created: now } } });
  const r = await fetch(`${familyBase}/api/webhooks/stripe`, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": Stripe.webhooks.generateTestHeaderString({ payload: body, secret: whsec }) }, body });
  if (r.status !== 200) throw new Error(`webhook ${r.status}`);
};
/** Run fn, capturing the dev-mode emails it prints: to → full printed text (family-digest.ts pattern). */
async function capture<T>(fn: () => Promise<T>): Promise<{ result: T; mails: Map<string, string> }> {
  const lines: string[] = [];
  const orig = console.info;
  console.info = (...a: unknown[]) => lines.push(a.map(String).join(" "));
  try {
    const result = await fn();
    const mails = new Map<string, string>();
    for (const block of lines.join("\n").split("[email:dev] ---- end")) {
      const to = /\[email:dev\] to=(\S+)/.exec(block)?.[1];
      if (to) mails.set(to, block);
    }
    return { result, mails };
  } finally {
    console.info = orig;
  }
}

// A partner store with one item (the "untouched" proof).
const partnerStore = await Store.collection.insertOne({ name: `Partner ${tag}`, slug: `e2e-softfund-${tag}`, status: "approved", createdAt: new Date(), updatedAt: new Date() });
const PARTNER = oid();
await Item.collection.insertOne({ _id: PARTNER, storeId: partnerStore.insertedId, seasonYear: year, name: `Partner Bike ${tag}`, priceCents: 9000, inventory: 5, status: "active", createdAt: new Date(), updatedAt: new Date() });

const browser = await chromium.launch({ channel: "msedge", headless: true });
const errors: string[] = [];
const hydrated = (p: Page) =>
  p.waitForFunction(() => {
    const b = [...document.querySelectorAll("main button")].filter((x) => x.checkVisibility());
    return b.length > 0 && b.every((x) => !(x as HTMLButtonElement).disabled);
  }, undefined, { timeout: 60_000 });
const famPage = await (await browser.newContext()).newPage();
const adm = await (await browser.newContext()).newPage();
famPage.on("pageerror", (e) => errors.push(`family: ${e.message}`));
adm.on("pageerror", (e) => errors.push(`admin: ${e.message}`));
const shopRow = (id: string) => adm.locator(`main:visible li[data-testid="shop-row"][data-id="${id}"]`);
const openShop = async (id: string) => {
  await adm.goto(`${adminBase}/shop`);
  await shopRow(id).waitFor({ timeout: 60_000 });
  await hydrated(adm);
};
const kidPage = async (kidId: string) => {
  await famPage.goto(`${familyBase}/kids/${kidId}`);
  await famPage.locator('main:visible [data-testid="wish-list"]').waitFor({ timeout: 60_000 });
  return famPage.locator('main:visible [data-testid="wish-list"]');
};

try {
  check("the season is open in the dev DB", (await getSeasonState()).phase === "open");
  // Sign in: family + admin.
  await famPage.goto(`${familyBase}/signin`);
  await hydrated(famPage);
  await famPage.fill('[name="email"]', user.email);
  await famPage.fill('[name="password"]', PW);
  await famPage.click("main:visible button[type=submit]");
  await famPage.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });
  await adm.goto(`${adminBase}/signin`);
  await hydrated(adm);
  await adm.fill('[name="email"]', admin.email);
  await adm.fill('[name="password"]', admin.password);
  await adm.fill('[name="code"]', await admin.nextCode());
  await adm.click("main:visible button[type=submit]");
  await adm.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });

  // ── 1 + 2. Fresh price: funded at once; a fully funded / locked gift never changes ─────────────────────────────
  const kKai = await mkKid("Kai", 30_000);
  const FRESH = await mkItem("Robot", 2000, 2000);
  const a1 = await add(kKai, FRESH);
  const r1 = await rowOf(kKai, FRESH);
  check("fresh price: the gift is fully funded the moment it is added, at the soft price ($22.00), no waiting", a1.ok && !a1.waitingForPrice && r1?.status === "fully_funded" && r1.costCentipoints === 2200 && r1.soft === true && r1.priceCents === 2200 && !!r1.ref && r1.inventoryReserved === true, JSON.stringify(a1));
  await pageNow(FRESH, lego("Robot-price-2200")); // the retailer is now +10%
  await age(FRESH, 8 * 24);
  const up1 = await checkNow([FRESH]);
  await settleItemRows(FRESH);
  check("the item's price goes up 10% ($24.20)…", up1.up === 1 && (await itemOf(FRESH))?.priceCents === 2420, JSON.stringify(up1));
  check("…and the FULLY FUNDED gift keeps its price (rule 6)", ((r) => r?.costCentipoints === 2200 && r.fundedCentipoints === 2200 && r.status === "fully_funded")(await rowOf(kKai, FRESH)));
  await withTransaction((s) => lockGiftsInSession([{ _id: r1!._id, kidId: oid(kKai), familyId: fam._id, seasonYear: year, fundedCentipoints: 2200, costCentipoints: 2200 }], s, new Date()));
  await pageNow(FRESH, lego("Robot-price-1900"));
  await age(FRESH, 8 * 24);
  await checkNow([FRESH]);
  await settleKid(kKai);
  check("…a LOCKED gift keeps it too, when the item later gets cheaper", ((r) => r?.costCentipoints === 2200 && r.fundedCentipoints === 2200 && r.status === "locked")(await rowOf(kKai, FRESH)) && (await itemOf(FRESH))?.priceCents === 2090);

  // ── 3. Stale price: the gift waits, the priority check runs, it locks at the validated price ──────────────────
  const WAIT = await mkItem("Castle", 3000, 3000, 3);
  const before = await kidOf(kKai);
  // In the real browser: the gift page says the price can move, the add says "checking the price".
  await famPage.goto(`${familyBase}/kids/${kKai}/gifts/${WAIT}`);
  await famPage.locator('main:visible [data-testid="gift-cost"]').waitFor({ timeout: 60_000 });
  await hydrated(famPage);
  check("gift page (Elf Shop item): says the needed Christmas Magic can change a little until it is fully funded", (await famPage.locator('main:visible [data-testid="soft-price-note"]').innerText()).includes("can change a little"));
  check("a 3-day-old price check no longer hides or blocks the item (rule 8: the 14-day gate is gone; the page opened)", true);
  await famPage.locator("main:visible").getByRole("button", { name: "Add to my wish list" }).click();
  await famPage.locator('main:visible [data-testid="add-done"]').waitFor({ timeout: 60_000 });
  check("browser: the add answers 'checking the price' (not 'secured')", (await famPage.locator('main:visible [data-testid="add-done"]').getAttribute("data-waiting")) === "yes" && (await famPage.locator('main:visible [data-testid="add-done"]').innerText()).includes("checking the price"));
  const w1 = await rowOf(kKai, WAIT);
  const after = await kidOf(kKai);
  check("the gift WAITS: still active, ALL its Magic in escrow on it, marked 'checking the price'", w1?.status === "active" && w1.fundedCentipoints === 3300 && w1.costCentipoints === 3300 && !!w1.priceCheckSince && !w1.ref && after!.availableCentipoints === before!.availableCentipoints - 3300 && after!.escrowedCentipoints === before!.escrowedCentipoints + 3300);
  check("the item is queued for a PRIORITY price check", !!(await itemOf(WAIT))?.soft?.priorityAt);
  await settleKid(kKai);
  await settleKid(kKai);
  check("running the engine again changes nothing (idempotent: one escrow row, same wait mark, ledger = balances)", (await Transaction.countDocuments({ wishListItemId: w1!._id, type: "escrow" })) === 1 && (await rowOf(kKai, WAIT))?.priceCheckSince?.getTime() === w1?.priceCheckSince?.getTime() && (await ledgerOk(kKai)));
  const wl = await kidPage(kKai);
  check("kid page: 'Checking the price' and the elves note", (await wl.locator('[data-testid="price-checking"]').count()) === 1 && (await wl.innerText()).includes("Checking the price"));
  check("the wish list API marks it (priceState checking)", (await kidWishList(parent, kKai))?.rows.find((r) => r.itemId === WAIT)?.priceState === "checking");
  await openShop(WAIT);
  check("/shop: 'waiting for a price check' + 'a child is waiting' (1)", (await shopRow(WAIT).locator('[data-testid="shop-waiting-check"]').count()) === 1 && (await shopRow(WAIT).locator('[data-testid="shop-child-waiting"]').getAttribute("data-count")) === "1");
  const pr = await checkNow([WAIT]);
  const w2 = await rowOf(kKai, WAIT);
  check("the PRIORITY check runs (1 paid read, item not due for a routine check) and the gift locks at the validated price", pr.priority === 1 && pr.lookups === 1 && pr.same === 1 && w2?.status === "fully_funded" && w2.costCentipoints === 3300 && !!w2.ref && w2.inventoryReserved === true && !w2.priceCheckSince, JSON.stringify(pr));
  check("…the queue mark is cleared and the ledger still agrees", !(await itemOf(WAIT))?.soft?.priorityAt && (await ledgerOk(kKai)));
  const kMo = await mkKid("Mo", 5_000);
  const a2 = await add(kMo, WAIT);
  check("a second child on the same item right after: funded at once, NO extra page read (cost per item, not per child)", a2.ok && !a2.waitingForPrice && (await rowOf(kMo, WAIT))?.status === "fully_funded" && (await checkNow([WAIT])).lookups === 0);

  // ── 4. +10%: needs a little more; lower again; then funded ────────────────────────────────────────────────────
  const kUma = await mkKid("Uma", 4_400);
  const UP = await mkItem("Train", 4000, 4400, 3);
  check("Uma adds a stale-priced gift with exactly enough: it waits", ((r) => r.ok && r.waitingForPrice === true)(await add(kUma, UP)));
  const upRun = await checkNow([UP]);
  const u1 = await rowOf(kUma, UP);
  check("the check finds +10% ($48.40): the gift now NEEDS that, keeps what it has, and is collecting again", upRun.up === 1 && u1?.status === "active" && u1.costCentipoints === 4840 && u1.fundedCentipoints === 4400 && u1.priceCents === 4840 && !!u1.priceUpAt && !u1.priceCheckSince, JSON.stringify(upRun));
  check("…the ledger still agrees with the balances", await ledgerOk(kUma));
  const ul = await kidPage(kUma);
  check("kid page: 'needs 4.4 more Christmas Magic' (the shop's price went up)", (await ul.locator('[data-testid="price-up"]').innerText()).includes("4.4 more Christmas Magic"));
  await openShop(UP);
  check("/shop: one child's gift needs a little more", (await shopRow(UP).locator('[data-testid="shop-child-collecting"]').getAttribute("data-count")) === "1");
  const dig = await capture(() => sendFamilyDigests(new Date(Date.now() + 15 * 60_000)));
  const mail = dig.mails.get(user.email) ?? "";
  check("the parent's DAILY SUMMARY email says a gift needs a little more because the price went up (no other channel)", mail.includes(`Uma${tag}: 1 gift needs a little more Christmas Magic because the shop's price went up`), mail.slice(0, 400));
  check("…and it is not repeated the next day", !(await capture(() => sendFamilyDigests(new Date(Date.now() + 30 * 60_000)))).mails.has(user.email));
  await pageNow(UP, lego("Train-price-4200"));
  await age(UP, 8 * 24);
  const lower = await checkNow([UP]);
  check("a later, lower read ($46.20) LOWERS what the saving child needs", lower.checked === 1 && ((r) => r?.costCentipoints === 4620 && r.fundedCentipoints === 4400 && r.status === "active")(await rowOf(kUma, UP)), JSON.stringify(lower));
  await give(kUma, 220, 10);
  await settleKid(kUma);
  check("more Magic arrives → the gift locks at the validated price ($46.20)", ((r) => r?.status === "fully_funded" && r.costCentipoints === 4620 && r.fundedCentipoints === 4620 && !!r.ref)(await rowOf(kUma, UP)) && (await ledgerOk(kUma)));

  // ── 5. −10%: the extra Magic flows on (existing surplus rule); 9. a partner gift is untouched ─────────────────
  const kDee = await mkKid("Dee", 5_600);
  const DOWN = await mkItem("Drone", 5000, 4500, 3);
  check("Dee adds the Elf Shop gift (waits) and then a partner-store gift (collecting)", (await add(kDee, DOWN)).ok && (await add(kDee, String(PARTNER))).ok);
  const pRow0 = await rowOf(kDee, String(PARTNER));
  check("the PARTNER gift is an ordinary row: not soft, the store's price, the spare Magic on it", pRow0?.soft !== true && pRow0?.costCentipoints === 9000 && pRow0.priceCents === 9000 && pRow0.fundedCentipoints === 100);
  const dn = await checkNow([DOWN]);
  const d1 = await rowOf(kDee, DOWN);
  check("the check finds −10% ($49.50): the gift locks at the LOWER price", dn.down === 1 && d1?.status === "fully_funded" && d1.costCentipoints === 4950 && d1.fundedCentipoints === 4950, JSON.stringify(dn));
  check("…the extra 5.5 is released (ledger) and flows to the child's next gift (the partner one)", (await Transaction.countDocuments({ wishListItemId: d1!._id, type: "release", amountCentipoints: 550 })) === 1 && (await rowOf(kDee, String(PARTNER)))?.fundedCentipoints === 650 && (await ledgerOk(kDee)));
  await Item.collection.updateOne({ _id: PARTNER }, { $set: { priceCents: 12_000 } });
  await settleKid(kDee);
  check("PARTNER gift: its cost never follows the item (even if a store price changed in the database)", ((r) => r?.costCentipoints === 9000 && r.status === "active" && !r.priceCheckSince && !r.priceUpAt)(await rowOf(kDee, String(PARTNER))));
  check("PARTNER item: never queued or checked", ((i) => !i?.soft)(await itemOf(String(PARTNER))) && (await checkItemPrice(String(PARTNER), { client })).lookups === 0);

  // ── 6. +30%: hidden, the child's gift is held; keep (browser) / accept ────────────────────────────────────────
  const kJo = await mkKid("Jo", 2_200);
  const kJa = await mkKid("Jax", 2_200);
  const JUMP = await mkItem("Kite", 2000, 2600, 3);
  const JUMP2 = await mkItem("Boat", 2000, 2600, 3);
  await add(kJo, JUMP);
  await add(kJa, JUMP2);
  const jr = await checkNow([JUMP, JUMP2]);
  check("+30%: both items hidden for the admin, old price kept", jr.flagged === 2 && ((i) => i?.status === "hidden" && i.priceCents === 2200 && i.soft?.pendingCents === 2860)(await itemOf(JUMP)), JSON.stringify(jr));
  check("…the children's gifts are HELD: still active with all their Magic (nothing lost, nothing locked at an unvalidated price)", ((r) => r?.status === "active" && r.fundedCentipoints === 2200 && !!r.priceCheckSince)(await rowOf(kJo, JUMP)) && (await ledgerOk(kJo)));
  check("un-sharing is refused while a child's gift waits on the item", ((r) => !r.ok && r.error === "childrenWaiting")(await setFavoriteShared(admin.id, JUMP, false, "hidden")));
  await openShop(JUMP);
  const firstTwo = await adm.locator('main:visible li[data-testid="shop-row"]').evaluateAll((els) => els.slice(0, 2).map((e) => e.getAttribute("data-id")));
  check("/shop: a flagged item a child is waiting on comes FIRST, with 'A child is waiting'", [JUMP, JUMP2].every((x) => firstTwo.includes(x)) && (await shopRow(JUMP).locator('[data-testid="shop-child-waiting"]').innerText()).includes("A child is waiting"), JSON.stringify(firstTwo));
  await shopRow(JUMP).locator('[data-testid="review-keep"] button').click();
  await adm.waitForFunction((id) => document.querySelector(`li[data-testid="shop-row"][data-id="${id}"]`)?.getAttribute("data-share") === "shared", JUMP, { timeout: 60_000 });
  check("admin KEEP (browser): the waiting gift locks at once at the old price (a human took the difference)", ((r) => r?.status === "fully_funded" && r.costCentipoints === 2200)(await rowOf(kJo, JUMP)));
  check("admin ACCEPT (service): the gift needs the new price", ((r) => r.ok && r.priceCents === 2860)(await reviewFlaggedPrice(admin.id, JUMP2, { decision: "accept", seenPriceCents: 2200, seenPendingCents: 2860 })) && ((r) => r?.status === "active" && r.costCentipoints === 2860 && r.fundedCentipoints === 2200)(await rowOf(kJa, JUMP2)));

  // ── 10. Old one-link item; a private copy borrows a fresh check ───────────────────────────────────────────────
  const OLD = oid();
  await Item.collection.insertOne({ _id: OLD, storeId: oid(houseId), seasonYear: year, inventory: 1000, status: "active", retailer: "lego", stats: { views: 0 }, name: `Old Sled ${tag}`, priceCents: 1100, productUrl: lego("sled-price-1000"), productKey: productKey(lego("sled-price-1000")), favorite: { source: "shop", checkedAt: new Date(Date.now() - 40 * DAY_MS), listPriceCents: 1000, taxShipCents: 0, bufferBps: 1000, failCount: 0 }, createdAt: new Date(Date.now() - 60 * DAY_MS), updatedAt: new Date() });
  created.push(String(OLD));
  check("an OLD one-link item with a 40-day-old check: a child may add it (it waits; nothing is bought blind)", ((r) => r.ok && r.waitingForPrice === true)(await add(kMo, String(OLD))));
  const oldRun = await checkNow([String(OLD)]);
  check("…its one page is read and the gift locks; the item now stores its offer", oldRun.lookups === 1 && (await rowOf(kMo, String(OLD)))?.status === "fully_funded" && (await Item.findById(OLD).lean<{ offers?: unknown[] }>())?.offers?.length === 1, JSON.stringify(oldRun));
  const pub = await Item.findById(WAIT).lean<{ productKey: string; offers: Record<string, unknown>[]; name: string }>();
  const PRIV = oid();
  await Item.collection.insertOne({ _id: PRIV, storeId: oid(houseId), seasonYear: year, inventory: 1, status: "active", retailer: "lego", name: `Private Castle ${tag}`, priceCents: 3300, productUrl: lego("Castle-price-3000"), productKey: pub!.productKey, privateForKidId: oid(kMo), photoRequestId: oid(), offers: pub!.offers.map((o) => ({ ...o, checkedAt: new Date(Date.now() - 5 * DAY_MS) })), soft: { confirmedCents: 3300, checkedAt: new Date(Date.now() - 5 * DAY_MS), failCount: 0 }, createdAt: new Date(), updatedAt: new Date() });
  created.push(String(PRIV));
  const borrow = await checkItemPrice(String(PRIV), { client });
  check("a child's PRIVATE copy of the same product borrows the fresh check: validated with NO page read", borrow.outcome === "price" && borrow.borrowed === true && borrow.lookups === 0, JSON.stringify(borrow));

  // ── 11. Admin "to buy": days waiting, drift, the counter ──────────────────────────────────────────────────────
  // Kai's Robot was funded at $22.00 and locked; make the lock 20 days old and the item dearer since ($24.20 again).
  await WishListItem.collection.updateOne({ _id: r1!._id }, { $set: { lockedAt: new Date(Date.now() - 20 * DAY_MS), fullyFundedAt: new Date(Date.now() - 20 * DAY_MS) } });
  await pageNow(FRESH, lego("Robot-price-2200"));
  await age(FRESH, 8 * 24);
  await checkNow([FRESH]);
  const ful = await adminFulfilment(admin.id);
  const buy = ful.toBuyOnline.rows.find((r) => r.id === String(r1!._id));
  check("to buy: funded price $22.00, 20 days waiting, the current price $24.20 (validated after it was secured)", buy?.toBuy?.priceCents === 2200 && buy.toBuy.daysLocked === 20 && buy.toBuy.nowPriceCents === 2420, JSON.stringify(buy?.toBuy));
  check("to buy: gifts whose price rose since they were secured come first", ((rows) => rows.findIndex((r) => r.id === String(r1!._id)) <= rows.findIndex((r) => (r.toBuy?.nowPriceCents ?? 0) <= (r.toBuy?.priceCents ?? 0)) || rows.every((r) => (r.toBuy?.nowPriceCents ?? 0) > (r.toBuy?.priceCents ?? 0)))(ful.toBuyOnline.rows));
  check("the daily counter sees it (locked more than 14 days ago, not bought)", ((c) => c.count >= 1 && c.days === 14)(await lockedNotBoughtCount()));
  await adm.goto(`${adminBase}/fulfilment`);
  const buyLi = adm.locator(`main:visible [data-testid="to-buy-online"] li[data-ref="${buy?.ref}"]`);
  await buyLi.waitFor({ timeout: 60_000 });
  check("/fulfilment: loud line 'price is now $24.20, above the $22.00 it was funded at' + days waiting + 'not bought yet'", ((x) => x.includes("$24.20") && x.includes("$22.00"))(await buyLi.locator('[data-testid="price-drift"]').innerText()) && (await buyLi.locator('[data-testid="days-locked"]').getAttribute("data-days")) === "20" && (await buyLi.locator('[data-testid="buy-late"]').count()) === 1);
  check("a locked gift is never reopened: still $22.00, locked", ((r) => r?.status === "locked" && r.costCentipoints === 2200)(await rowOf(kKai, FRESH)));
  check("no private row needs the admin now", (await adminPrivateWaiting()).every((p) => !p.name.includes(tag)));

  // ── 7. Pay-up (frozen): the STORED amount is charged, and nothing can raise it afterwards (the frozen rule) ──────
  // Jax's Boat needs 6.6 more (accepted at $28.60, holds $22.00). Fay, Gil and Hal each hold a gift that WAITS.
  const kFay = await mkKid("Fay", 1_100);
  const kGil = await mkKid("Gil", 1_100);
  const kHal = await mkKid("Hal", 1_100);
  const HOLD = await mkItem("Bell", 1000, "recheck-fail", 3); // its page won't load: a check can't complete
  const HOLD2 = await mkItem("Drum", 1000, "recheck-fail", 3);
  const HOLD3 = await mkItem("Horn", 1000, "recheck-fail", 3);
  const kIvy = await mkKid("Ivy", 1_100);
  const HOLD4 = await mkItem("Gong", 1000, "recheck-fail", 3); // review 2 (M2): flagged "out of stock" during the freeze
  await add(kIvy, HOLD4);
  await add(kFay, HOLD);
  await add(kGil, HOLD2);
  await add(kHal, HOLD3);
  await give(kFay, 100, 10);
  const fayAdd = await add(kFay, String(PARTNER)); // an ordinary unfinished gift (1 of 90 Magic): dropped at the end of pay-up
  check("(open season) the three gifts wait for their price check", (await Promise.all([rowOf(kFay, HOLD), rowOf(kGil, HOLD2), rowOf(kHal, HOLD3)])).every((r) => r?.status === "active" && r.fundedCentipoints === 1100 && !!r.priceCheckSince));
  // Review 2 (M1): an admin's EMERGENCY force-freeze (any time of year) must not secure a gift at a price nobody
  // validated. Only the December freeze (by its date) waives the fresh price check.
  await seasonDoc({ freezeDate: inDays(20), forceFrozen: true });
  await settleKid(kFay);
  const forcedRow = await rowOf(kFay, HOLD);
  check("emergency force-freeze: a covered gift still WAITS for its price check (not secured)", ((s) => s.phase === "frozen" && s.phaseSource === "forced")(await getSeasonState()) && forcedRow?.status === "active" && forcedRow.fundedCentipoints === 1100 && !!forcedRow.priceCheckSince, JSON.stringify({ s: forcedRow?.status }));
  await seasonDoc({ freezeDate: TODAY, closeDate: inDays(10), forceFrozen: false }); // FROZEN, pay-up day 1
  const win = await payUpWindow();
  check("the season is frozen and pay-up is open (dev DB: no community gift waiting to be shared out)", (await getSeasonState()).phase === "frozen" && win.open, JSON.stringify({ open: win.open, waitingForSplit: win.waitingForSplit }));
  const opts = await payUpOptions(parent);
  const jaxRow = await rowOf(kJa, JUMP2);
  check("pay-up lists the gift that needs more (6.6 Christmas Magic = $9.90), NOT the gifts that only wait for their price", opts.options.some((o) => o.wishId === String(jaxRow!._id) && o.missingCentipoints === 660 && o.cents === 990) && !opts.options.some((o) => ["Bell", "Drum", "Horn"].some((n) => o.itemName.includes(n))), JSON.stringify(opts.options.map((o) => [o.itemName, o.cents])));
  // (a) NO page read in pay-up: the item's page can't be loaded and its last check is 20 h old. The parent still pays.
  await pageNow(JUMP2, lego("Boat-recheck-fail"));
  await age(JUMP2, 20);
  const checkedBefore = (await itemOf(JUMP2))?.soft?.checkedAt;
  const payBefore = await Payment.countDocuments({ familyId: fam._id });
  const start1 = await startPayUp(parent, String(jaxRow!._id), familyBase, (p) => p);
  check("pay-up charges the STORED missing amount (6.6 Magic = $9.90) with NO page read, even when the page can't be loaded", start1.ok && start1.amountCents === 990 && String((await itemOf(JUMP2))?.soft?.checkedAt) === String(checkedBefore) && (await Payment.countDocuments({ familyId: fam._id })) === payBefore, JSON.stringify(start1.ok ? { amount: start1.amountCents } : start1));
  // (b) The review's sequence (H1): the Checkout page is open; NOW the retailer's price rises 5%.
  await pageNow(JUMP2, lego("Boat-price-2730")); // $27.30 + 10% = $30.03
  await Item.collection.updateOne({ _id: oid(JUMP2) }, { $set: { "soft.failCount": 0 } });
  const rise = await checkItemPrice(JUMP2, { client });
  await settleItemRows(JUMP2);
  const flagged = await itemOf(JUMP2);
  check("frozen: a price check that finds a RISE never applies it: flagged for the admin, the item keeps $28.60", rise.outcome === "flag" && flagged?.priceCents === 2860 && flagged.soft?.flagReason === "price_jump" && flagged.soft.pendingCents === 3003, JSON.stringify({ rise, price: flagged?.priceCents, soft: flagged?.soft }));
  // (c) A flagged (hidden) item does not block the payment (M2).
  const start2 = await startPayUp(parent, String(jaxRow!._id), familyBase, (p) => p);
  check("the flag does NOT block pay-up: still the stored amount ($9.90)", start2.ok && start2.amountCents === 990, JSON.stringify(start2.ok ? { amount: start2.amountCents } : start2));
  // (d) The admin ACCEPTS the higher price while the payment is on its way.
  const acc = await reviewFlaggedPrice(admin.id, JUMP2, { decision: "accept", seenPriceCents: 2860, seenPendingCents: 3003 });
  const jax2 = await rowOf(kJa, JUMP2);
  check("frozen: the admin accepts $30.03 for the ITEM, but the child's existing gift still needs $28.60 (never more once frozen)", acc.ok && (await itemOf(JUMP2))?.priceCents === 3003 && jax2?.status === "active" && jax2.costCentipoints === 2860 && jax2.fundedCentipoints === 2200, JSON.stringify({ acc, cost: jax2?.costCentipoints }));
  await settleKid(kJa);
  check("…and another settle (the daily sweep) does not raise it either", (await rowOf(kJa, JUMP2))?.costCentipoints === 2860);
  // (e) The payment lands (signed webhook): the amount the parent was shown completes the gift.
  await paid(String(jaxRow!._id), kJa, 990);
  const jax3 = await rowOf(kJa, JUMP2);
  check("paid $9.90 (signed webhook) AFTER the rise: the gift is fully funded at the amount the parent was shown; ledger agrees", jax3?.status === "fully_funded" && jax3.costCentipoints === 2860 && jax3.fundedCentipoints === 2860 && (await ledgerOk(kJa)), JSON.stringify({ s: jax3?.status, c: jax3?.costCentipoints, f: jax3?.fundedCentipoints }));
  // A gift that has everything and only waited for its price: nothing is owed, and (frozen) it is secured right there.
  const fayPay = await startPayUp(parent, String((await rowOf(kFay, HOLD))!._id), familyBase, (p) => p);
  const fayNow = await rowOf(kFay, HOLD);
  check("frozen: a covered gift that waited for its price check is SECURED at its stored amount at the next settle (its page still can't be read); nothing to pay", !fayPay.ok && fayPay.error === "notNeeded" && fayNow?.status === "fully_funded" && fayNow.costCentipoints === 1100 && !fayNow.priceCheckSince && (await ledgerOk(kFay)), JSON.stringify({ fayPay, s: fayNow?.status }));

  // Review 2 (M2): the freeze waives only the FRESHNESS test. Ivy's Gong is flagged "out of stock" (hidden): her
  // paid-for gift is still secured, but as "needs a substitute", and NO stock is taken: a person decides.
  await Item.collection.updateOne({ _id: oid(HOLD4) }, { $set: { status: "hidden", "soft.flagReason": "out_of_stock", "soft.flaggedAt": new Date(), "favorite.flagReason": "out_of_stock", "favorite.flaggedAt": new Date() } });
  const gongStock = (await Item.findById(HOLD4).lean<{ inventory: number }>())?.inventory;
  await settleKid(kIvy);
  const ivy = await rowOf(kIvy, HOLD4);
  check("frozen + item flagged out of stock: the covered gift is secured as 'needs a substitute', no stock reserved, stock unchanged", ivy?.status === "fully_funded" && ivy.costCentipoints === 1100 && ivy.needsSubstitute === true && !ivy.inventoryReserved && (await Item.findById(HOLD4).lean<{ inventory: number }>())?.inventory === gongStock && (await ledgerOk(kIvy)), JSON.stringify({ s: ivy?.status, sub: ivy?.needsSubstitute, res: ivy?.inventoryReserved }));
  check("…while Fay's gift (item still sold) took one from stock as always", ((r) => r?.inventoryReserved === true && !r.needsSubstitute)(await rowOf(kFay, HOLD)));

  // ── 8. The end of pay-up, and the close ───────────────────────────────────────────────────────────────────────
  await seasonDoc({ freezeDate: inDays(-5), closeDate: inDays(5), forceFrozen: false }); // frozen, pay-up over
  const fayPartner0 = await rowOf(kFay, String(PARTNER));
  const closeRun = await closeUnfunded();
  const gilHold = await rowOf(kGil, HOLD2);
  check("end of pay-up: covered gifts nobody settled yet are HELD, not dropped (all their Magic still on them)", closeRun.heldForPrice >= 2 && gilHold?.status === "active" && gilHold.fundedCentipoints === 1100 && (await rowOf(kHal, HOLD3))?.status === "active" && (await ledgerOk(kGil)), JSON.stringify({ held: closeRun.heldForPrice, dropped: closeRun.dropped }));
  check("…while an ordinary unfinished gift of the same child drops off as always", fayPartner0?.status === "active" && (await rowOf(kFay, String(PARTNER)))?.status === "unfunded", JSON.stringify({ fayAdd, before: fayPartner0?.status, close: closeRun }));
  await settleKid(kGil); // what the daily sweep does for every child with an unfinished Elf Shop gift
  check("frozen, after pay-up: the next settle secures the held gift at its stored amount (no page read needed)", ((r) => r?.status === "fully_funded" && r.costCentipoints === 1100)(await rowOf(kGil, HOLD2)) && (await ledgerOk(kGil)));
  await pageNow(HOLD2, lego("Drum-price-1100")); // +10% now
  await Item.collection.updateOne({ _id: oid(HOLD2) }, { $set: { "soft.failCount": 0 } });
  const lateUp = await checkItemPrice(HOLD2, { client });
  check("frozen: a later RISE is flagged for the admin, the item keeps its price, the secured gift is untouched", lateUp.outcome === "flag" && ((i) => i?.priceCents === 1100 && i.soft?.flagReason === "price_jump")(await itemOf(HOLD2)) && ((r) => r?.status === "fully_funded" && r.costCentipoints === 1100 && r.fundedCentipoints === 1100)(await rowOf(kGil, HOLD2)), JSON.stringify(lateUp));
  await seasonDoc({ freezeDate: inDays(-10), closeDate: TODAY, forceFrozen: false }); // CLOSED
  check("the season is closed in the dev DB", (await getSeasonState()).phase === "closed");
  const closed = await closeUnfunded();
  check("season CLOSED with a gift still held (never settled): it drops like every unfinished gift, counted separately (loud in the daily job)", closed.droppedWhileHeld >= 1 && (await rowOf(kHal, HOLD3))?.status === "unfunded" && (await ledgerOk(kHal)), JSON.stringify({ droppedWhileHeld: closed.droppedWhileHeld }));

  check("the admin shop list still loads with every state above", (await adminShopItems()).some((r) => r.id === WAIT));
  check("no page errors in the browser", errors.length === 0, errors.join(" | "));
} catch (e) {
  check("ran to the end", false, e instanceof Error ? e.message.split("\n")[0] : String(e));
} finally {
  await browser.close();
  const more = (await Item.collection.find({ $or: [{ productKey: { $regex: tag } }, { name: { $regex: tag } }] }).project({ _id: 1 }).toArray()).map((r) => r._id);
  const all = [...created.filter(Boolean).map((x) => oid(x)), PARTNER, ...more];
  await WishListItem.collection.deleteMany({ $or: [{ kidId: { $in: kidIds } }, { itemId: { $in: all } }] });
  await Transaction.collection.deleteMany({ kidId: { $in: kidIds } });
  await Payment.collection.deleteMany({ $or: [{ stripePaymentIntentId: { $in: piIds } }, { familyId: fam._id }] });
  await StripeEvent.collection.deleteMany({ eventId: { $in: evtIds } });
  await RateLimit.collection.deleteMany({ key: { $regex: String(user._id) } });
  await Item.collection.deleteMany({ _id: { $in: all } });
  await Store.collection.deleteOne({ _id: partnerStore.insertedId });
  const adminOid = oid(admin.id);
  await AuditLog.collection.deleteMany({ $or: [{ actorUserId: { $in: [adminOid, user._id] } }, { targetId: { $in: [...all, ...kidIds, adminOid, user._id].flatMap((x) => [x, String(x)]) } }] });
  if (!houseBefore) await Store.collection.deleteOne({ _id: oid(houseId) });
  await Kid.collection.deleteMany({ _id: { $in: kidIds } });
  await Family.collection.deleteOne({ _id: fam._id });
  await User.collection.deleteMany({ _id: { $in: [adminOid, user._id] } });
  await restore();
  await restoreGiftWrap();
  await mongoose.disconnect();
}
void trusted;
process.exit(report());
