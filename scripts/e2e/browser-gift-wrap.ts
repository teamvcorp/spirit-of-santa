/**
 * Real-browser E2E (Edge) for the GIFT WRAPPING FEE (owner 2026-12-25, docs/plans/soft-prices.md "B"):
 * "on parent page we need mark up for wrapping gifts, parents can toggle this on or off, default on, adding 3 dollars
 * per gift, but let that amount be set and changed in admin".
 *
 * Proves:
 *  1. DEFAULT ON, default fee $3.00: a partner-store gift needs price + 3 Christmas Magic; the gift page says so
 *     BEFORE the add; the wish list says which part is wrapping.
 *  2. The parent switches it OFF in the real parent area (PIN): gifts NOT yet fully funded drop by the fee (extra
 *     Christmas Magic is released by the existing surplus rule and a now-covered gift becomes fully funded); a gift
 *     that was already fully funded KEEPS its wrapping and its fee. Audited (on/off only). Back ON: only unfunded change.
 *  3. The admin changes the fee to $4.00 on /settings (real form): only gifts not yet fully funded change. Audited.
 *  4. Fee 0 = not offered: no switch in the parent area, no wrapping part anywhere, the service refuses a forged save.
 *  5. The fee is OURS: a store payout is wholesale on the PRICE part only (same with and without wrapping); the most
 *     we pay a retailer for an Elf Shop gift is measured on the price part; the admin money summary has its own line.
 *  6. Elf Shop gift: backed Christmas Magic must cover price + wrapping; a parent's switch is not a "price went up".
 *  7. A parent's SURPRISE carries the wrapping part too.
 *  7b. A surprise is ALWAYS wrapped and always carries the fee, also with the family's switch OFF (owner 2026-12-25);
 *      the frozen rule still holds for a surprise from before that rule; the team's list reads WRAP for it.
 *  8. Warehouse labels + admin fulfilment lists show WRAP / NO WRAP from the SNAPSHOT (not from today's switch).
 * 6b. SNAP A GIFT counts the wrapping part too (review 2026-12-26): the child's tile, the parent's Yes/No and waiting
 *     list, and the admin's queue all show price + wrapping, the amount the engine really takes.
 * 6c. FROZEN SEASON (review 2026-12-26): switching wrapping ON is refused, OFF still works (amounts only go down), and
 *     the engine never raises an existing unfinished gift whatever the stored choice says.
 *  9. Another family's id is refused (the family always comes from the session; the write re-checks ownership);
 *     bad input is refused; Spanish copy.
 *
 *   family dev server on :3010 + admin on :3002 (both with SOS_FAKE_VISION=1, restarted after the model change):
 *   SOS_FAKE_VISION=1 node --conditions=react-server --env-file=apps/family/.env.local --env-file=apps/admin/.env.local \
 *        scripts/e2e/browser-gift-wrap.ts http://localhost:3010 http://localhost:3002
 *
 * *_dev database only (refuses anything else). Changes this year's Season document and PlatformSettings: saved first
 * and RESTORED in `finally`. Note: saving the fee on /settings brings EVERY unfinished gift of the open season in the
 * dev database in step with it (that is the feature); they are re-synced to the restored fee by the next daily sweep.
 * Removes everything it created.
 */
import { randomBytes } from "node:crypto";
import mongooseLib from "mongoose";
import { chromium, type Page } from "playwright-core";
import { hashSecret } from "@repo/auth/password";
import { AuditLog, connectDb, Family, Item, Kid, Payment, PhotoGiftRequest, PlatformSettings, RateLimit, Season, Store, Transaction, User, WishListItem, withTransaction } from "@repo/db";
import { addToShop, favoriteGate } from "@repo/families/elf-shop";
import { adminPhotoGiftQueue } from "@repo/families/photo-gift-admin";
import { kidSnapTiles, parentSnapView } from "@repo/families/photo-gifts";
import { getGiftWrap, setGiftWrap } from "@repo/families/settings";
import { maxOnlineCostCents } from "@repo/lib/photo-gifts";
import { calendarDateIn, getSeasonYear, isoDay } from "@repo/lib/season";
import { wholesaleCents } from "@repo/lib/store";
import { DAY_MS } from "@repo/lib/time";
import { getPlatformSettings, updateGiftWrap } from "@repo/payments/settings";
import { ensureHouseStore, getHouseStoreId } from "@repo/stores/house-store";
import { getSeasonState } from "@repo/stores/season";
import { addSurprise, addToList, lockGiftsInSession, resyncWrapFees, settleKid } from "@repo/wishlists/engine";
import { adminFulfilment, houseSortLabels, markBoughtOnline, markReceived } from "@repo/wishlists/fulfilment";
import { expectedBalances } from "@repo/wishlists/ledger-check";
import { seasonMoney } from "@repo/wishlists/payouts";
import { createMfaAdmin, healGiftWrap, makeChecks } from "./lib.ts";

const [familyBase, adminBase] = process.argv.slice(2);
if (!familyBase || !adminBase) throw new Error("usage: browser-gift-wrap.ts <familyUrl> <adminUrl>");
const { check, report } = makeChecks();
const tag = `w${randomBytes(4).toString("hex")}`;
const started = new Date();
const year = getSeasonYear(started);
const oid = (s?: string) => new mongooseLib.Types.ObjectId(s);
const PW = `e2e wrap ${randomBytes(6).toString("hex")}`;
const PIN = "8164";

const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
await healGiftWrap(); // an earlier E2E that was killed may have left the fee switched off (lib.ts)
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
// The fee was NEVER SET (the default must apply); Snap a Gift on (Elf Shop gifts); the season OPEN in the dev DB.
await PlatformSettings.collection.updateOne({ key: "platform" }, { $set: { key: "platform", photoGiftsEnabled: true }, $unset: { giftWrapCents: "", priceBuffer: "" } }, { upsert: true });
await Season.collection.deleteOne({ year });
await Season.collection.insertOne({ year, freezeDate: inDays(20), forceFrozen: false });
/**
 * The DECEMBER freeze in the dev DB: a real freeze DATE (today), never the admin's emergency switch. Review 2 (M1):
 * a force-freeze keeps the open-season rules, so it can no longer stand in for "frozen" in these checks.
 */
const dateFreeze = (on: boolean) =>
  Season.collection.updateOne({ year }, on ? { $set: { freezeDate: TODAY, closeDate: inDays(10), forceFrozen: false } } : { $set: { freezeDate: inDays(20), forceFrozen: false }, $unset: { closeDate: "" } });

// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────────────────────────
const admin = await createMfaAdmin(`e2e-wrap-admin-${tag}@spiritofsanta.test`);
const piIds: string[] = [];
const kidIds: unknown[] = [];
const mkFamily = async (name: string) => {
  const user = await User.create({ email: `e2e-wrap-${name}-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(PW), role: "parent", status: "active", locale: "en" });
  // No giftWrap field: a family from BEFORE the feature (the default must be ON).
  const fam = await Family.create({ ownerUserId: user._id, familyName: `Wrap${name}${tag}`, parentPinHash: await hashSecret(PIN), consent: { version: "test", acceptedAt: new Date() } });
  await User.updateOne({ _id: user._id }, { $set: { familyId: fam._id } });
  return { user, fam, parent: { id: String(user._id), familyId: String(fam._id) } };
};
const A = await mkFamily("A");
const B = await mkFamily("B");
/** A tip (ledger row + payment + balance) 10 days old: BACKED Christmas Magic (past the 7-day hold). */
const give = async (f: typeof A, kidId: string, cp: number) => {
  const pi = `pi_e2ewrap${randomBytes(6).toString("hex")}`;
  piIds.push(pi);
  const paidAt = new Date(Date.now() - 10 * DAY_MS);
  const cents = Math.ceil((cp * 150) / 100);
  await Payment.collection.insertOne({ stripePaymentIntentId: pi, livemode: false, purpose: "tip", status: "succeeded", seasonYear: year, kidId: oid(kidId), familyId: f.fam._id, fulfilment: "credited", pointsCreditedCentipoints: cp, amountCents: cents, currency: "usd", refundedCents: 0, succeededAt: paidAt, createdAt: paidAt, updatedAt: paidAt });
  await Transaction.collection.insertOne({ kidId: oid(kidId), familyId: f.fam._id, seasonYear: year, type: "earn_tip", amountCentipoints: cp, cents, stripePaymentIntentId: pi, idempotencyKey: `stripe:pi:${pi}`, createdAt: paidAt });
  await Kid.updateOne({ _id: kidId }, { $inc: { availableCentipoints: cp } });
};
const mkKid = async (f: typeof A, name: string, cp: number) => {
  const k = await Kid.create({ familyId: f.fam._id, firstName: `${name}${tag}`, birthYear: 2017, displayName: `${name[0]}.`, itemCap: 8, registration: { status: "registered", registeredAt: new Date(), method: "card" } });
  kidIds.push(k._id);
  if (cp > 0) await give(f, String(k._id), cp);
  return String(k._id);
};
// A partner store with a 20% discount (wholesale = 80% of the PRICE) and three items.
const partner = await Store.collection.insertOne({ name: `Wrap Partner ${tag}`, slug: `e2e-wrap-${tag}`, status: "approved", discountBps: 2000, createdAt: new Date(), updatedAt: new Date() });
const itemIds: mongooseLib.Types.ObjectId[] = [];
const mkPartnerItem = async (name: string, priceCents: number) => {
  const _id = oid();
  await Item.collection.insertOne({ _id, storeId: partner.insertedId, seasonYear: year, name: `${name} ${tag}`, priceCents, inventory: 9, status: "active", createdAt: new Date(), updatedAt: new Date() });
  itemIds.push(_id);
  return String(_id);
};
const BIKE = await mkPartnerItem("Bike", 2000);
const BALL = await mkPartnerItem("Ball", 1000);
const KITE = await mkPartnerItem("Kite", 1500);
const lego = (slug: string) => `https://www.lego.com/en-us/product/${slug}-${tag}`;
/** A shared Elf Shop item, $10.00 retail + 10% buffer = $11.00, price check fresh (just added). */
const mkElf = async (slug: string) => {
  const r = await addToShop(admin.id, { retailer: "lego", productUrl: lego(`${slug}-price-1000`), title: `${slug} ${tag}`, titleEs: "", listPriceCents: 1000, taxShipCents: 0, imageUrl: "", notBlocked: true, inStock: true, recallCheckedOn: TODAY, ageGrade: "6_8" });
  if (!r.ok) throw new Error(`fixture elf item: ${JSON.stringify(r)}`);
  itemIds.push(oid(String(r.itemId)));
  return String(r.itemId);
};

type Row = { _id: unknown; status: string; costCentipoints: number; fundedCentipoints: number; priceCents?: number; wrapCents?: number; wrap?: boolean; wrapOfCents?: number; soft?: boolean; ref?: string; priceUpAt?: Date; priceCheckSince?: Date; payoutOwedCents?: number | null; surprise?: boolean };
const rowOf = (kidId: string, itemId: string) => WishListItem.findOne({ kidId, itemId }).lean<Row>();
const kidOf = (id: string) => Kid.findById(id).lean<{ availableCentipoints: number; escrowedCentipoints: number }>();
const ledgerOk = async (kidId: string) => {
  const [k, rows] = await Promise.all([kidOf(kidId), Transaction.find({ kidId }).lean()]);
  const e = expectedBalances(rows);
  return !!k && k.availableCentipoints === e.available && k.escrowedCentipoints === e.escrowed;
};
const is = (r: Row | null, status: string, cost: number, funded: number, wrapCents: number, wrap: boolean) => r?.status === status && r.costCentipoints === cost && r.fundedCentipoints === funded && (r.wrapCents ?? 0) === wrapCents && Boolean(r.wrap) === wrap;
const lock = async (f: typeof A, kidId: string, r: Row) => withTransaction((s) => lockGiftsInSession([{ _id: r._id, kidId: oid(kidId), familyId: f.fam._id, seasonYear: year, fundedCentipoints: r.fundedCentipoints, costCentipoints: r.costCentipoints }], s, new Date()));
const gate = { favoriteGate };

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
/**
 * Open /parent (types the PIN when asked). The PIN gate redirects in the browser, so the address can read "/parent"
 * for a moment before it becomes "/parent/pin": wait for something only ONE of the two pages has (the PIN field or
 * the parent area's own header link), never for the address alone.
 */
const openParent = async (path = "/parent") => {
  await fam.goto(`${familyBase}${path}`);
  const pin = fam.locator('main:visible [name="pin"]');
  const area = fam.locator('main:visible [data-testid="helpers-link"]');
  await pin.or(area).first().waitFor({ timeout: 60_000 });
  if (await pin.count()) {
    await hydrated(fam);
    await pin.fill(PIN);
    await fam.click("main:visible button[type=submit]");
    await area.waitFor({ timeout: 60_000 });
  }
  await hydrated(fam);
};

try {
  check("the season is open in the dev DB", (await getSeasonState()).phase === "open");
  check("never set: the fee in force is the default $3.00, and a family from before the feature has wrapping ON", (await getPlatformSettings()).giftWrapCents === 300 && ((w) => w?.on === true && w.feeCents === 300 && w.wrapCents === 300)(await getGiftWrap(A.parent)));
  const moneyBefore = await seasonMoney(year);

  await fam.goto(`${familyBase}/signin`);
  await hydrated(fam);
  await fam.fill('[name="email"]', A.user.email);
  await fam.fill('[name="password"]', PW);
  await fam.click("main:visible button[type=submit]");
  await fam.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });
  await adm.goto(`${adminBase}/signin`);
  await hydrated(adm);
  await adm.fill('[name="email"]', admin.email);
  await adm.fill('[name="password"]', admin.password);
  await adm.fill('[name="code"]', await admin.nextCode());
  await adm.click("main:visible button[type=submit]");
  await adm.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });

  // ── 1. Default ON: price + $3.00 ───────────────────────────────────────────────────────────────────────────────
  const K1 = await mkKid(A, "Ana", 2_500); // 25 Christmas Magic
  const K2 = await mkKid(A, "Ben", 1_250);
  await fam.goto(`${familyBase}/kids/${K1}/gifts/${BIKE}`);
  await fam.locator('main:visible [data-testid="gift-cost"]').waitFor({ timeout: 60_000 });
  const part = fam.locator('main:visible [data-testid="wrap-part"]');
  check("gift page, BEFORE the add: '20 Christmas Magic' + '3 Christmas Magic for gift wrapping = 23 in all'", (await fam.locator('main:visible [data-testid="gift-cost"]').innerText()).includes("20 Christmas Magic") && (await part.innerText()).includes("+ 3 Christmas Magic for gift wrapping = 23 in all") && (await part.getAttribute("data-total")) === "2300", await part.innerText());
  const a1 = await addToList(A.parent, K1, BIKE);
  const bike1 = await rowOf(K1, BIKE);
  check("default ON adds the fee: a $20.00 gift needs 23 Christmas Magic and is fully funded at 23 (price part 20, wrapping 3, WRAP)", a1.ok && a1.costCentipoints === 2300 && is(bike1, "fully_funded", 2300, 2300, 300, true) && bike1?.priceCents === 2000 && !!bike1.ref, JSON.stringify(bike1));
  const a2 = await addToList(A.parent, K1, BALL);
  check("the next gift ($10.00) needs 13 and holds the 2 left", a2.ok && is(await rowOf(K1, BALL), "active", 1300, 200, 300, true));
  check("Ben's gift ($10.00) needs 13 and holds his 12.5", (await addToList(A.parent, K2, BALL)).ok && is(await rowOf(K2, BALL), "active", 1300, 1250, 300, true));
  await fam.goto(`${familyBase}/kids/${K1}`);
  const wl = fam.locator('main:visible [data-testid="wish-list"]');
  await wl.waitFor({ timeout: 60_000 });
  check("wish list: both gifts say 'Includes 3 Christmas Magic for gift wrapping'; the Ball shows 2 of 13", (await wl.locator('[data-testid="wrap-included"]').count()) === 2 && (await wl.innerText()).includes("Includes 3 Christmas Magic for gift wrapping") && /2\D+13/.test(await wl.innerText()));

  // ── 2. The parent switches it OFF (real parent area, PIN) ─────────────────────────────────────────────────────
  await openParent();
  const card = fam.locator('main:visible [data-testid="wrap-card"]');
  await card.waitFor({ timeout: 60_000 }); // (a cold dev server compiles /parent on the first visit)
  check("parent area: 'Gift wrapping' card, one sentence with the cost per gift and that it applies to gifts not yet fully funded", (await card.locator('[data-testid="wrap-intro"]').innerText()).includes("Wrapping adds 3 Christmas Magic to what each gift needs") && (await card.locator('[data-testid="wrap-intro"]').innerText()).includes("applies to gifts that are not yet fully funded"));
  check("the switch is ON by default", await card.locator('[data-testid="wrap-switch"]').isChecked());
  await card.locator('[data-testid="wrap-switch"]').uncheck();
  await card.getByRole("button", { name: "Save the wrapping choice" }).click();
  await fam.locator('main:visible [data-testid="wrap-saved"][data-on="no"]').waitFor({ timeout: 60_000 });
  check("browser: 'Saved: no gift wrapping...'", (await fam.locator('main:visible [data-testid="wrap-saved"]').innerText()).includes("Saved: no gift wrapping"));
  check("the family's switch is stored OFF", (await Family.findById(A.fam._id).lean<{ giftWrap?: boolean }>())?.giftWrap === false);
  check("a gift NOT yet fully funded drops by the fee (13 → 10), no wrapping", is(await rowOf(K1, BALL), "active", 1000, 200, 0, false));
  check("a gift that was ALREADY fully funded keeps its wrapping and its fee (23, WRAP)", is(await rowOf(K1, BIKE), "fully_funded", 2300, 2300, 300, true));
  const benBall = await rowOf(K2, BALL);
  const ben = await kidOf(K2);
  check("Ben's gift held 12.5 of 13: now it needs 10, so it is fully funded at 10 (NO WRAP) and the extra 2.5 is released (existing surplus rule)", is(benBall, "fully_funded", 1000, 1000, 0, false) && ben?.availableCentipoints === 250 && ben.escrowedCentipoints === 1000 && (await Transaction.countDocuments({ wishListItemId: benBall!._id, type: "release", amountCentipoints: 250 })) === 1 && (await ledgerOk(K2)), JSON.stringify({ benBall, ben }));
  const offAudit = await AuditLog.findOne({ action: "family.gift_wrap", targetId: String(A.fam._id) }).sort({ _id: -1 }).lean<{ details?: Record<string, unknown>; actorUserId?: unknown }>();
  check("audited: who (the parent's account id) and on/off only, nothing personal", String(offAudit?.actorUserId) === A.parent.id && JSON.stringify(offAudit?.details) === JSON.stringify({ on: false }));
  await fam.goto(`${familyBase}/kids/${K1}/gifts/${KITE}`);
  await fam.locator('main:visible [data-testid="gift-cost"]').waitFor({ timeout: 60_000 });
  check("gift page with wrapping off: no wrapping part", (await fam.locator('main:visible [data-testid="wrap-part"]').count()) === 0);
  // Back ON (the service the form calls).
  const backOn = await setGiftWrap(A.parent, { on: true });
  check("back ON: the unfunded gift needs 13 again; Ben's gift, fully funded WITHOUT wrapping, stays as it was", backOn.ok && backOn.failed === 0 && is(await rowOf(K1, BALL), "active", 1300, 200, 300, true) && is(await rowOf(K2, BALL), "fully_funded", 1000, 1000, 0, false));
  check("a parent switching wrapping on is not a 'price went up' (no note for the daily summary)", !(await rowOf(K1, BALL))?.priceUpAt);

  // ── 9a. Another family's id / bad input ───────────────────────────────────────────────────────────────────────
  const forged = await setGiftWrap({ id: A.parent.id, familyId: B.parent.familyId }, { on: false });
  check("a signed-in parent naming ANOTHER family's id is refused, and that family is untouched", !forged.ok && forged.error === "noFamily" && (await Family.findById(B.fam._id).lean<{ giftWrap?: boolean }>())?.giftWrap === undefined && (await AuditLog.countDocuments({ action: "family.gift_wrap", targetId: String(B.fam._id) })) === 0);
  check("bad input is refused (Zod): a string, a missing value", ((r) => !r.ok && r.error === "invalid")(await setGiftWrap(A.parent, { on: "off" })) && ((r) => !r.ok && r.error === "invalid")(await setGiftWrap(A.parent, {})));

  // ── 3. The admin changes the fee to $4.00 (real /settings form) ───────────────────────────────────────────────
  await adm.goto(`${adminBase}/settings`);
  const feeForm = adm.locator('main:visible [data-testid="wrap-fee-form"]');
  await feeForm.waitFor({ timeout: 60_000 });
  await hydrated(adm);
  check("/settings shows the fee in force ($3.00)", (await feeForm.locator('[name="fee"]').inputValue()) === "3.00");
  await feeForm.locator('[name="fee"]').fill("25");
  await feeForm.getByRole("button", { name: "Save the wrapping fee" }).click();
  await adm.locator("main:visible").getByText("Enter the fee in dollars").waitFor({ timeout: 60_000 });
  check("/settings refuses a fee above the limit ($25.00): nothing saved", (await getPlatformSettings()).giftWrapCents === 300);
  await adm.locator('main:visible [data-testid="wrap-fee-form"] [name="fee"]').fill("4");
  await adm.locator('main:visible [data-testid="wrap-fee-form"]').getByRole("button", { name: "Save the wrapping fee" }).click();
  await adm.locator('main:visible [data-testid="wrap-fee-saved"]').waitFor({ timeout: 60_000 });
  check("/settings saved $4.00", (await getPlatformSettings()).giftWrapCents === 400);
  await resyncWrapFees(new Date(), { kidIds: [K1, K2] }); // (the form already ran it for the whole dev DB; this makes the check independent of its time budget)
  const ball4 = await rowOf(K1, BALL);
  check("fee $4.00: the gift NOT yet fully funded now needs 14 (wrapping 4)", is(ball4, "active", 1400, 200, 400, true) && ball4?.wrapOfCents === 400);
  check("…the gifts already fully funded keep what they were funded with (23 with $3.00 wrapping; 10 without)", is(await rowOf(K1, BIKE), "fully_funded", 2300, 2300, 300, true) && is(await rowOf(K2, BALL), "fully_funded", 1000, 1000, 0, false));
  const feeAudit = await AuditLog.findOne({ action: "settings.update", actorUserId: oid(admin.id), "details.giftWrapCents.to": 400 }).lean<{ details?: { giftWrapCents?: { from: number; to: number } } }>();
  check("the fee change is audited (from 300 to 400)", feeAudit?.details?.giftWrapCents?.from === 300);
  await fam.goto(`${familyBase}/kids/${K1}/gifts/${KITE}`);
  await fam.locator('main:visible [data-testid="wrap-part"]').waitFor({ timeout: 60_000 });
  check("gift page now says '+ 4 Christmas Magic for gift wrapping = 19 in all'", (await fam.locator('main:visible [data-testid="wrap-part"]').innerText()).includes("+ 4 Christmas Magic for gift wrapping = 19 in all"));

  // ── 3b. From the freeze on, the fee cannot be changed (parents are paying to complete gifts at the shown amounts) ─
  await dateFreeze(true);
  check("(the dev season is frozen for a moment)", (await getSeasonState()).phase === "frozen");
  await adm.goto(`${adminBase}/settings`);
  await adm.locator('main:visible [data-testid="wrap-fee-form"]').waitFor({ timeout: 60_000 });
  await hydrated(adm);
  await adm.locator('main:visible [data-testid="wrap-fee-form"] [name="fee"]').fill("5");
  await adm.locator('main:visible [data-testid="wrap-fee-form"]').getByRole("button", { name: "Save the wrapping fee" }).click();
  await adm.locator("main:visible").getByText("can't be changed during the December freeze").waitFor({ timeout: 60_000 });
  check("frozen season: /settings refuses a NEW fee (still $4.00), and the unfinished gift is untouched", (await getPlatformSettings()).giftWrapCents === 400 && is(await rowOf(K1, BALL), "active", 1400, 200, 400, true));
  await dateFreeze(false);
  check("(the dev season is open again)", (await getSeasonState()).phase === "open");

  // ── 4. Fee 0 = not offered ────────────────────────────────────────────────────────────────────────────────────
  check("admin sets 0", (await updateGiftWrap(admin.id, { cents: 0 })).ok);
  await resyncWrapFees(new Date(), { kidIds: [K1, K2] });
  check("fee 0: the unfunded gift needs just its price (10), no wrapping", is(await rowOf(K1, BALL), "active", 1000, 200, 0, false));
  await openParent();
  check("fee 0: the parent area shows NO wrapping card or switch", (await fam.locator('main:visible [data-testid="wrap-card"]').count()) === 0 && (await fam.locator('main:visible [data-testid="wrap-switch"]').count()) === 0);
  check("fee 0: a forged save is refused (notOffered), the family's stored choice is unchanged", ((r) => !r.ok && r.error === "notOffered")(await setGiftWrap(A.parent, { on: false })) && (await Family.findById(A.fam._id).lean<{ giftWrap?: boolean }>())?.giftWrap === true);
  await fam.goto(`${familyBase}/kids/${K1}/gifts/${KITE}`);
  await fam.locator('main:visible [data-testid="gift-cost"]').waitFor({ timeout: 60_000 });
  check("fee 0: no wrapping part on the gift page", (await fam.locator('main:visible [data-testid="wrap-part"]').count()) === 0);
  check("bounds (service): -1, 2001 cents and 1.5 cents are refused", !(await updateGiftWrap(admin.id, { cents: -1 })).ok && !(await updateGiftWrap(admin.id, { cents: 2001 })).ok && !(await updateGiftWrap(admin.id, { cents: 1.5 })).ok);
  check("admin sets $3.00 again", (await updateGiftWrap(admin.id, { cents: 300 })).ok);
  await resyncWrapFees(new Date(), { kidIds: [K1, K2] });
  check("…the unfunded gift needs 13 again (the family's stored choice survived the 'not offered' time)", is(await rowOf(K1, BALL), "active", 1300, 200, 300, true));

  // ── 5. The fee is ours: store payout on the PRICE part only ───────────────────────────────────────────────────
  // Ana's Bike (funded 23 = 20 + 3 wrapping) and Ben's Ball (funded 10, no wrapping) are locked, shipped by the
  // store (raw: the store app is not part of this test) and received by the admin.
  await lock(A, K1, (await rowOf(K1, BIKE))!);
  await lock(A, K2, (await rowOf(K2, BALL))!);
  await WishListItem.collection.updateMany({ kidId: { $in: [oid(K1), oid(K2)] }, status: "locked" }, { $set: { status: "shipped", shippedAt: new Date(), trackingNote: "e2e" } });
  await adm.goto(`${adminBase}/fulfilment`);
  const transit = adm.locator('main:visible [data-testid="in-transit"]');
  await transit.waitFor({ timeout: 60_000 });
  const refBike = (await rowOf(K1, BIKE))!.ref!;
  const refBall = (await rowOf(K2, BALL))!.ref!;
  check("/fulfilment (in transit): the gift funded with wrapping shows WRAP, the one funded without shows NO WRAP (from the snapshot)",
    (await transit.locator(`li[data-ref="${refBike}"] [data-testid="wrap-badge"]`).getAttribute("data-wrap")) === "yes" && (await transit.locator(`li[data-ref="${refBike}"] [data-testid="wrap-badge"]`).innerText()) === "WRAP" &&
      (await transit.locator(`li[data-ref="${refBall}"] [data-testid="wrap-badge"]`).getAttribute("data-wrap")) === "no" && (await transit.locator(`li[data-ref="${refBall}"] [data-testid="wrap-badge"]`).innerText()) === "NO WRAP");
  const m0 = await seasonMoney(year);
  check("admin receives both gifts", (await markReceived(admin.id, String((await rowOf(K1, BIKE))!._id))).ok && (await markReceived(admin.id, String((await rowOf(K2, BALL))!._id))).ok);
  const owedBike = (await rowOf(K1, BIKE))?.payoutOwedCents;
  check("STORE PAYOUT unchanged by wrapping: owed for the $20.00 Bike is $16.00 (80% of the price), not 80% of 23", owedBike === wholesaleCents(2000, 2000) && owedBike === 1600);
  check("…and $8.00 for the $10.00 Ball without wrapping (the same rule)", (await rowOf(K2, BALL))?.payoutOwedCents === 800);
  const m1 = await seasonMoney(year);
  check("money summary: retail value counts the PRICE parts only (+$30.00, not +$33.00); wholesale owed +$24.00", m1.gifts.retailCents - m0.gifts.retailCents === 3000 && m1.gifts.wholesaleOwedCents - m0.gifts.wholesaleOwedCents === 2400, JSON.stringify({ retail: m1.gifts.retailCents - m0.gifts.retailCents }));

  // ── 6. Elf Shop gift: backed Magic must cover price + wrapping; the retailer limit is on the price part ───────
  const ELF = await mkElf("Robot"); // $11.00
  const K3 = await mkKid(A, "Cy", 1_399); // 13.99: one cent short of 11 + 3
  check("Elf Shop gift ($11.00) with wrapping needs 14: 13.99 backed Christmas Magic is not enough", ((r) => !r.ok && r.error === "notEnoughMagic")(await addToList(A.parent, K3, ELF, undefined, gate)));
  await give(A, K3, 1);
  const e1 = await addToList(A.parent, K3, ELF, undefined, gate);
  const elf1 = await rowOf(K3, ELF);
  check("…with 14.00 it is fully funded at 14 (price part 11, wrapping 3, WRAP)", e1.ok && is(elf1, "fully_funded", 1400, 1400, 300, true) && elf1?.priceCents === 1100 && elf1.soft === true, JSON.stringify(elf1));
  // Family B turns wrapping OFF, then buys the same Elf Shop gift: 11, NO WRAP.
  check("family B switches wrapping off", (await setGiftWrap(B.parent, { on: false })).ok);
  const K4 = await mkKid(B, "Di", 1_100);
  check("family B (wrapping off): the same gift is fully funded at 11, NO WRAP", (await addToList(B.parent, K4, ELF, undefined, gate)).ok && is(await rowOf(K4, ELF), "fully_funded", 1100, 1100, 0, false));
  await lock(A, K3, elf1!);
  await lock(B, K4, (await rowOf(K4, ELF))!);
  const ful = await adminFulfilment(admin.id);
  const buy = ful.toBuyOnline.rows.find((r) => r.id === String(elf1!._id));
  check("to buy online: the funded price is the PRICE part ($11.00) and the most we pay is measured on it (never on 14)", buy?.toBuy?.priceCents === 1100 && buy.toBuy.maxCostCents === maxOnlineCostCents(1100) && buy.wrap === true, JSON.stringify(buy?.toBuy));
  check("buying above the limit of the PRICE part is refused (the fee is not retailer money)", ((r) => !r.ok && r.error === "overLimit")(await markBoughtOnline(admin.id, String(elf1!._id), { vendor: "lego", vendorOrderRef: "E2E-1001", actualCostCents: maxOnlineCostCents(1100) + 1 })));
  check("bought at $11.00 (both)", (await markBoughtOnline(admin.id, String(elf1!._id), { vendor: "lego", vendorOrderRef: "E2E-1001", actualCostCents: 1100 })).ok && (await markBoughtOnline(admin.id, String((await rowOf(K4, ELF))!._id), { vendor: "lego", vendorOrderRef: "E2E-1002", actualCostCents: 1100 })).ok);
  check("an Elf Shop gift never gets a store payout amount, with or without wrapping", (await rowOf(K3, ELF))?.payoutOwedCents == null);

  // ── 6b. Snap a Gift: every amount is price + wrapping (the engine's sum) ──────────────────────────────────────
  // Family A has wrapping ON ($3.00). Sam has 11.00 backed Christmas Magic; his snapped gift is priced $10.00.
  const K5 = await mkKid(A, "Sam", 1_100);
  const snapItem = oid();
  itemIds.push(snapItem);
  await Item.collection.insertOne({ _id: snapItem, storeId: oid(houseId), seasonYear: year, name: `Snapped ${tag}`, priceCents: 1000, inventory: 1, status: "active", privateForKidId: oid(K5), retailer: "lego", productUrl: lego("snapped-price-909"), createdAt: new Date(), updatedAt: new Date() });
  const AI = { category: "toy", screenPhoto: false, brand: "LEGO", productName: "Snapped set", visibleIdentifiers: [], ageGrade: "6_8", confidence: "high" };
  const [readyReq] = await PhotoGiftRequest.create([{ familyId: A.fam._id, kidId: K5, seasonYear: year, status: "ready_needs_magic", ai: AI, itemId: snapItem, listing: { retailer: "lego", listPriceCents: 909, taxShipCents: 0, bufferBps: 1000, priceCents: 1000, exactMatch: true, displayName: "Snapped set", capturedAt: new Date() } }]);
  const [askReq] = await PhotoGiftRequest.create([{ familyId: A.fam._id, kidId: K5, seasonYear: year, status: "pending_parent", ai: AI, listing: { retailer: "lego", listPriceCents: 1818, taxShipCents: 0, bufferBps: 1000, priceCents: 2000, exactMatch: false, displayName: "Close match", capturedAt: new Date() } }]);
  const tile = (await kidSnapTiles(A.parent, K5)).find((t) => t.id === String(readyReq!._id));
  check("child's tile: 11 backed, the gift needs 10 + 3 wrapping → 'needs 2 more' (before the fix: 'checking' for ever)", tile?.kind === "needsMagic" && tile.needCentipoints === 200, JSON.stringify(tile));
  const pv = await parentSnapView(A.parent);
  check("parent view: the wrapping part (3) comes with the amounts; price parts 10 (waiting) and 20 (Yes / No)", pv.wrapCents === 300 && pv.waiting.some((w) => w.id === String(readyReq!._id) && w.priceCents === 1000) && pv.confirm.some((c) => c.id === String(askReq!._id) && c.priceCents === 2000), JSON.stringify({ wrap: pv.wrapCents }));
  const qRow = (await adminPhotoGiftQueue()).rows.find((r) => r.id === String(readyReq!._id));
  check("admin queue: the row carries the family's wrapping part (needs 13, not 10)", qRow?.wrapCents === 300 && qRow.listing?.priceCents === 1000 && qRow.backedCentipoints === 1100, JSON.stringify({ wrap: qRow?.wrapCents, backed: qRow?.backedCentipoints }));
  await openParent();
  const confirmCard = fam.locator('main:visible [data-testid="snap-confirms"]');
  await confirmCard.waitFor({ timeout: 60_000 });
  const confirmText = await confirmCard.innerText();
  check("parent area, Yes / No card: the amount is 23 Christmas Magic (20 + 3) and it says which part is wrapping", confirmText.includes("23") && !/\b20 Christmas Magic\b/.test(confirmText) && (await confirmCard.locator('[data-testid="snap-confirm-wrap"]').innerText()).includes("Each amount includes 3 Christmas Magic for gift wrapping"), confirmText.slice(0, 300));
  const waitingCard = fam.locator('main:visible [data-testid="snap-waiting"]');
  check("parent area, waiting list: 13 Christmas Magic (10 + 3) with the same wrapping note", (await waitingCard.locator(`[data-testid="snap-waiting-item"][data-id="${String(readyReq!._id)}"]`).innerText()).includes("13") && (await waitingCard.locator('[data-testid="snap-waiting-wrap"]').count()) === 1);
  await PhotoGiftRequest.collection.deleteMany({ _id: { $in: [readyReq!._id, askReq!._id] } });

  // ── 6c. Frozen season: wrapping can go OFF, never ON; no existing gift ever needs more ────────────────────────
  // Family B has wrapping OFF. Eve's Kite ($15.00) holds 2 of 15. Family A has it ON: Ana's Ball holds 2 of 13.
  const K6 = await mkKid(B, "Eve", 200);
  check("(open season) Eve's Kite needs 15, no wrapping", (await addToList(B.parent, K6, KITE)).ok && is(await rowOf(K6, KITE), "active", 1500, 200, 0, false));
  // An admin's EMERGENCY force-freeze is not the December freeze (review 2, M1): the open-season rules stay.
  await Season.collection.updateOne({ year }, { $set: { forceFrozen: true } });
  const forcedState = await getSeasonState();
  check("emergency force-freeze: wrapping can still be switched ON and the unfinished gift follows (15 → 18), then OFF again (15)", forcedState.phase === "frozen" && forcedState.phaseSource === "forced" && (await setGiftWrap(B.parent, { on: true })).ok && is(await rowOf(K6, KITE), "active", 1800, 200, 300, true) && (await setGiftWrap(B.parent, { on: false })).ok && is(await rowOf(K6, KITE), "active", 1500, 200, 0, false));
  await Season.collection.updateOne({ year }, { $set: { forceFrozen: false } });
  await dateFreeze(true);
  check("(the dev season is frozen by its DATE)", ((s) => s.phase === "frozen" && s.phaseSource !== "forced")(await getSeasonState()));
  // The parent's wrap card while frozen (family A, wrapping on): honest about what "on" means now (review 2, L4 + L5).
  await openParent();
  check("frozen: the wrap card says gifts already on a list stay as they are (wrapping counts from the next season), and that OFF can't be undone during the freeze",
    (await fam.locator('main:visible [data-testid="wrap-next-season"]').innerText()).includes("from the next season on") && (await fam.locator('main:visible [data-testid="wrap-freeze-note"]').innerText()).includes("not back on"));
  check("frozen: switching wrapping ON is refused ('frozen'); the family's choice and the gift are unchanged", ((r) => !r.ok && r.error === "frozen")(await setGiftWrap(B.parent, { on: true })) && (await Family.findById(B.fam._id).lean<{ giftWrap?: boolean }>())?.giftWrap === false && is(await rowOf(K6, KITE), "active", 1500, 200, 0, false));
  // The engine's own guard, whatever wrote the choice: force it ON in the database and settle.
  await Family.collection.updateOne({ _id: B.fam._id }, { $set: { giftWrap: true } });
  await settleKid(K6);
  check("frozen, engine rule: even with the stored choice ON, an existing unfinished gift does NOT rise (still 15, no wrapping)", is(await rowOf(K6, KITE), "active", 1500, 200, 0, false));
  await Family.collection.updateOne({ _id: B.fam._id }, { $set: { giftWrap: false } });
  check("frozen: saving ON when it is already on is fine (nothing changes)", (await setGiftWrap(A.parent, { on: true })).ok && is(await rowOf(K1, BALL), "active", 1300, 200, 300, true));
  check("frozen: switching OFF still works: the unfinished gift drops by the fee (13 → 10)", (await setGiftWrap(A.parent, { on: false })).ok && is(await rowOf(K1, BALL), "active", 1000, 200, 0, false));
  check("frozen: …and it can not be switched back ON until the season reopens", ((r) => !r.ok && r.error === "frozen")(await setGiftWrap(A.parent, { on: true })) && is(await rowOf(K1, BALL), "active", 1000, 200, 0, false));
  await dateFreeze(false);
  check("(open again) ON works: the gift needs 13 again", (await getSeasonState()).phase === "open" && (await setGiftWrap(A.parent, { on: true })).ok && is(await rowOf(K1, BALL), "active", 1300, 200, 300, true));
  check("ledger agrees after the frozen steps", (await ledgerOk(K1)) && (await ledgerOk(K6)));

  // ── 8. Warehouse labels ───────────────────────────────────────────────────────────────────────────────────────
  // Today family A switches wrapping OFF and family B ON: the labels must still show what each gift was FUNDED with.
  await setGiftWrap(A.parent, { on: false });
  await setGiftWrap(B.parent, { on: true });
  const labels = (await houseSortLabels(admin.id)).labels;
  const refA = (await rowOf(K3, ELF))!.ref!;
  const refB = (await rowOf(K4, ELF))!.ref!;
  check("labels (service): WRAP for the gift funded with wrapping, NO WRAP for the other, whatever the switches say today", labels.find((l) => l.ref === refA)?.wrap === true && labels.find((l) => l.ref === refB)?.wrap === false);
  await adm.goto(`${adminBase}/fulfilment/labels`);
  const sheet = adm.locator('main:visible [data-testid="labels"]');
  await sheet.waitFor({ timeout: 60_000 });
  check("labels page: 'WRAP' on one label, 'NO WRAP' on the other",
    (await sheet.locator(`li[data-ref="${refA}"] [data-testid="label-wrap"]`).innerText()) === "WRAP" && (await sheet.locator(`li[data-ref="${refA}"] [data-testid="label-wrap"]`).getAttribute("data-wrap")) === "yes" &&
      (await sheet.locator(`li[data-ref="${refB}"] [data-testid="label-wrap"]`).innerText()) === "NO WRAP");
  await setGiftWrap(A.parent, { on: true });

  // ── 7. A parent's surprise carries the wrapping part too ──────────────────────────────────────────────────────
  const s1 = await addSurprise(A.parent, K1, KITE);
  const kite = await rowOf(K1, KITE);
  check("a surprise ($15.00) needs 18 with wrapping", s1.ok && kite?.surprise === true && kite.costCentipoints === 1800 && kite.wrapCents === 300 && kite.wrap === true, JSON.stringify(kite));
  await settleKid(K1);
  check("the ledger agrees with every balance after all of it", (await ledgerOk(K1)) && (await ledgerOk(K2)) && (await ledgerOk(K3)) && (await ledgerOk(K4)));

  // ── 5b. Money summary line ────────────────────────────────────────────────────────────────────────────────────
  const moneyAfter = await seasonMoney(year);
  check("money summary: gift wrapping has its OWN line: +2 wrapped gifts, +$6.00 in fees (Bike + Robot; the gifts funded without wrapping are not counted)", moneyAfter.wrapping.count - moneyBefore.wrapping.count === 2 && moneyAfter.wrapping.feeCents - moneyBefore.wrapping.feeCents === 600 && moneyAfter.wrapping.valueCents >= moneyAfter.wrapping.feeCents, JSON.stringify(moneyAfter.wrapping));
  check("…online purchases: gift prices count the PRICE part (+$22.00 for two $11.00 gifts)", moneyAfter.boughtOnline.retailCents - moneyBefore.boughtOnline.retailCents === 2200 && moneyAfter.boughtOnline.costCents - moneyBefore.boughtOnline.costCents === 2200);
  await adm.goto(`${adminBase}/payouts`);
  const feesRow = adm.locator('main:visible [data-testid="wrap-fees"]');
  await feesRow.waitFor({ timeout: 60_000 });
  check("/payouts shows the 'Gift wrapping fees' line", (await adm.locator("main:visible").innerText()).includes("Gift wrapping fees:") && (await adm.locator("main:visible").innerText()).includes("Ours: in no store payout"));

  // ── 7b. A surprise is ALWAYS wrapped, whatever the family's switch says (owner 2026-12-25) ───────────────────────
  // (After the money summary on purpose: this funds one more wrapped gift.)
  check("family B switches wrapping OFF: its own gifts carry nothing, a surprise still carries the fee (parent view)", (await setGiftWrap(B.parent, { on: false })).ok && ((w) => w?.on === false && w.wrapCents === 0 && w.surpriseWrapCents === 300)(await getGiftWrap(B.parent)));
  const s2 = await addSurprise(B.parent, K6, BALL);
  const sRow = () => rowOf(K6, BALL);
  check("switch OFF: a surprise ($10.00) still needs 13 = price + wrapping, marked WRAP; the child's own Kite stays at 15 with no wrapping", s2.ok && (await sRow())?.surprise === true && is(await sRow(), "active", 1300, 0, 300, true) && is(await rowOf(K6, KITE), "active", 1500, 200, 0, false), JSON.stringify(await sRow()));
  // A surprise from BEFORE this rule (added with the switch off: 10, no wrapping), seen while the season is frozen.
  await WishListItem.collection.updateOne({ _id: (await sRow())!._id as never }, { $set: { costCentipoints: 1000, wrapCents: 0, wrap: false } });
  await dateFreeze(true);
  await settleKid(K6);
  check("frozen rule: an existing surprise from before the rule does NOT rise while the season is frozen (still 10)", (await getSeasonState()).phase === "frozen" && is(await sRow(), "active", 1000, 0, 0, false));
  await dateFreeze(false);
  await settleKid(K6);
  check("open season: the next sync brings it to 13 with wrapping", (await getSeasonState()).phase === "open" && is(await sRow(), "active", 1300, 0, 300, true));
  // Fund both of Eve's gifts (oldest first: Kite needs 13 more, then the surprise 13), send them, look at the team's list.
  await give(B, K6, 2_600);
  await settleKid(K6);
  check("both fully funded: the surprise at 13 with WRAP, the Kite at 15 with NO WRAP (switch still off)", is(await sRow(), "fully_funded", 1300, 1300, 300, true) && is(await rowOf(K6, KITE), "fully_funded", 1500, 1500, 0, false) && (await ledgerOk(K6)));
  await lock(B, K6, (await sRow())!);
  await lock(B, K6, (await rowOf(K6, KITE))!);
  await WishListItem.collection.updateMany({ kidId: oid(K6), status: "locked" }, { $set: { status: "shipped", shippedAt: new Date(), trackingNote: "e2e" } });
  await adm.goto(`${adminBase}/fulfilment`);
  const transit2 = adm.locator('main:visible [data-testid="in-transit"]');
  await transit2.waitFor({ timeout: 60_000 });
  const refSurprise = (await sRow())!.ref!;
  const refKite = (await rowOf(K6, KITE))!.ref!;
  check("/fulfilment: the surprise of a switch-OFF family shows WRAP; the same family's own gift shows NO WRAP",
    (await transit2.locator(`li[data-ref="${refSurprise}"] [data-testid="wrap-badge"]`).getAttribute("data-wrap")) === "yes" && (await transit2.locator(`li[data-ref="${refSurprise}"] [data-testid="wrap-badge"]`).innerText()) === "WRAP" &&
      (await transit2.locator(`li[data-ref="${refKite}"] [data-testid="wrap-badge"]`).getAttribute("data-wrap")) === "no");
  // The parent's pages (family A in the browser), with A's switch OFF.
  check("family A switches wrapping OFF", (await setGiftWrap(A.parent, { on: false })).ok);
  await openParent();
  check("open season: the 'from the next season on' line is NOT shown", (await fam.locator('main:visible [data-testid="wrap-next-season"]').count()) === 0 && (await fam.locator('main:visible [data-testid="wrap-freeze-note"]').count()) === 1);
  check("parent area: the wrapping card says the choice does not apply to surprise gifts", (await fam.locator('main:visible [data-testid="wrap-surprise-note"]').innerText()).includes("does not apply to surprise gifts"));
  await fam.goto(`${familyBase}/kids/${K1}/surprise`);
  const always = fam.locator('main:visible [data-testid="surprise-always-wrapped"]');
  await always.waitFor({ timeout: 60_000 });
  check("surprise page (switch OFF): says surprises are always wrapped and what it adds (3)", ((s) => s.includes("always wrapped") && s.includes("3 Christmas Magic"))(await always.innerText()), await always.innerText());
  await fam.goto(`${familyBase}/kids/${K1}/surprise/${BIKE}`);
  const sPart = fam.locator('main:visible [data-testid="wrap-part"]');
  await sPart.waitFor({ timeout: 60_000 });
  check("surprise gift page (switch OFF): the $20.00 gift shows + 3 for wrapping = 23 in all, 'always wrapped'", (await sPart.getAttribute("data-total")) === "2300" && (await sPart.innerText()).includes("Surprise gifts are always wrapped"), await sPart.innerText());
  check("family A switches wrapping back ON", (await setGiftWrap(A.parent, { on: true })).ok);

  // ── 9b. Spanish ───────────────────────────────────────────────────────────────────────────────────────────────
  await openParent("/es/parent");
  const es = await fam.locator('main:visible [data-testid="wrap-card"]').innerText();
  check("Spanish parent area: 'Envoltura de regalos', the cost in Magia Navideña, 'Envolver nuestros regalos'", es.includes("Envoltura de regalos") && es.includes("La envoltura agrega 3 de Magia Navideña") && es.includes("Envolver nuestros regalos") && es.includes("aún no están completos"), es.slice(0, 200));
  await adm.goto(`${adminBase}/es/settings`);
  await adm.locator('main:visible [data-testid="wrap-fee-form"]').waitFor({ timeout: 60_000 });
  check("Spanish /settings: 'Tarifa de envoltura de regalos'", (await adm.locator("main:visible").innerText()).includes("Tarifa de envoltura de regalos") && (await adm.locator("main:visible").innerText()).includes("Tarifa por regalo envuelto"));
  check("no page errors in the browser", errors.length === 0, errors.join(" | "));
} catch (e) {
  check("ran to the end", false, e instanceof Error ? e.message.split("\n")[0] : String(e));
} finally {
  await browser.close();
  // The shared documents go back FIRST and on their own: if the network drops during the clean-up below, the dev
  // season and settings are already as they were (a run once died here on a connection reset).
  await restore().catch((e) => console.error("RESTORE FAILED: put the dev Season + PlatformSettings back by hand", e instanceof Error ? e.message : e));
  const adminOid = oid(admin.id);
  const users = [A.user._id, B.user._id, adminOid];
  await WishListItem.collection.deleteMany({ kidId: { $in: kidIds } });
  await PhotoGiftRequest.collection.deleteMany({ kidId: { $in: kidIds } });
  await Transaction.collection.deleteMany({ kidId: { $in: kidIds } });
  await Payment.collection.deleteMany({ stripePaymentIntentId: { $in: piIds } });
  await RateLimit.collection.deleteMany({ key: { $regex: `${String(A.user._id)}|${String(B.user._id)}` } });
  await Item.collection.deleteMany({ $or: [{ _id: { $in: itemIds } }, { name: { $regex: tag } }] });
  await Store.collection.deleteOne({ _id: partner.insertedId });
  await AuditLog.collection.deleteMany({ $or: [{ actorUserId: { $in: users } }, { targetId: { $in: [...kidIds, ...itemIds, A.fam._id, B.fam._id].flatMap((x) => [x, String(x)]) } }] });
  if (!houseBefore) await Store.collection.deleteOne({ _id: oid(houseId) });
  await Kid.collection.deleteMany({ _id: { $in: kidIds } });
  await Family.collection.deleteMany({ _id: { $in: [A.fam._id, B.fam._id] } });
  await User.collection.deleteMany({ _id: { $in: users } });
  await mongoose.disconnect();
}
process.exit(report());
