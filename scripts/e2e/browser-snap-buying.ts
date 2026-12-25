/**
 * Real-browser E2E (Edge) for Snap a Gift S3 (buying online): the admin /fulfilment "To buy online" list, "Mark bought",
 * the printable sort labels, and "Received" without a store payout, then "Sent to family".
 *
 *   admin dev server on :3002 (restart after model changes), then:
 *   node --conditions=react-server --env-file=apps/admin/.env.local scripts/e2e/browser-snap-buying.ts http://localhost:3002
 *
 * Hand-seeds (no open season needed: a LOCKED gift is past every season window) the house store (only if missing,
 * ensureHouseStore), a test family + child, two PRIVATE house items (one with a good LEGO link, one with a bad stored
 * link that must never become a clickable link) and their locked gifts, plus a partner-store locked gift (positive
 * control: never in "To buy online", never "bought online").
 * S3 review checks: a deleted family's locked house gift is never listed / bought; house gifts received before their
 * ship window (seasonYear = newest shippable + 1, so the season document is never touched) wait read-only under
 * "Held at the warehouse" and markSentToFamily refuses them (notYet), while a deleted family's held gift can be kept.
 * *_dev database only. Removes everything it created (the house store too, unless it existed before the run).
 */
import { randomBytes } from "node:crypto";
import mongooseLib from "mongoose";
import { chromium, type Page } from "playwright-core";
import { AuditLog, connectDb, Family, Item, Kid, Store, trusted, User, WishListItem } from "@repo/db";
import { getSeasonYear, newestShippableYear } from "@repo/lib/season";
import { getSeasonState } from "@repo/stores/season";
import { ensureHouseStore, getHouseStoreId } from "@repo/stores/house-store";
import { adminFulfilment, markBoughtOnline, markSentToFamily, orderRef as ref } from "@repo/wishlists/fulfilment";
import { owedByStore, seasonMoney } from "@repo/wishlists/payouts";
import { createMfaAdmin, makeChecks, noGiftWrap } from "./lib.ts";

const [base] = process.argv.slice(2);
if (!base) throw new Error("usage: browser-snap-buying.ts <adminUrl>");
const { check, report } = makeChecks();
const tag = randomBytes(4).toString("hex");
const year = getSeasonYear();
// S3 review: house gifts go to families only once their ship window is open (canShipGift). The gift we send uses the
// newest season that may ship NOW (works any month); the "held" gifts use the season after it (never shippable yet).
// Nothing about the season itself is changed.
const sendYear = newestShippableYear(await getSeasonState());
const heldYear = sendYear + 1;
const oid = () => new mongooseLib.Types.ObjectId();

const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
// Gift wrapping fee off for this run (its amounts are plain prices); put back last in `finally`. See lib.ts.
const restoreGiftWrap = await noGiftWrap();
await Store.init(); // the "one house store" unique index must exist before seeding
const houseBefore = await getHouseStoreId();
const house = await ensureHouseStore();
const houseId = new mongooseLib.Types.ObjectId(house.storeId);

// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────────────────────────
const admin = await createMfaAdmin(`e2e-snapbuy-${tag}@spiritofsanta.test`);
const parent = await User.create({ email: `e2e-snapbuy-parent-${tag}@spiritofsanta.test`, passwordHash: "x".repeat(60), role: "parent", status: "active" });
const fam = await Family.create({ ownerUserId: parent._id, familyName: `Buy${tag}`, consent: { version: "test", acceptedAt: new Date() } });
await User.updateOne({ _id: parent._id }, { $set: { familyId: fam._id } });
const kid = await Kid.create({ familyId: fam._id, firstName: `Rio${tag}`, birthYear: 2017, displayName: "R.", registration: { status: "registered", registeredAt: new Date(), method: "card" } });
const partnerId = oid();
await Store.collection.insertOne({ _id: partnerId, name: `Buy Partner ${tag}`, slug: `e2e-snapbuy-${tag}`, category: "toys", status: "approved", contact: { email: `e2e-snapbuy-shop-${tag}@spiritofsanta.test` }, createdAt: new Date(), updatedAt: new Date() });

const LINK = `https://www.lego.com/en-us/product/e2e-castle-${tag}`;
const itemIds: mongooseLib.Types.ObjectId[] = [];
const mkItem = async (storeId: mongooseLib.Types.ObjectId, name: string, extra: Record<string, unknown> = {}) => {
  const _id = oid();
  // collection.insertOne on purpose: seeds data the S5 admin path will create (and a BAD link it must refuse).
  await Item.collection.insertOne({ _id, storeId, seasonYear: year, name: `${name} ${tag}`, priceCents: 2500, inventory: 1, status: "active", createdAt: new Date(), updatedAt: new Date(), ...extra });
  itemIds.push(_id);
  return _id;
};
const castle = await mkItem(houseId, "Snap Castle", { privateForKidId: kid._id, photoRequestId: oid(), retailer: "lego", productUrl: LINK });
const badLink = await mkItem(houseId, "Snap Bad Link", { privateForKidId: kid._id, photoRequestId: oid(), retailer: "target", productUrl: "javascript:alert(1)" });
const partnerItem = await mkItem(partnerId, "Partner Sled", { payoutCents: 2000 });

const wishIds: mongooseLib.Types.ObjectId[] = [];
const mkLocked = async (itemId: mongooseLib.Types.ObjectId, storeId: mongooseLib.Types.ObjectId, extra: Record<string, unknown> = {}) => {
  const _id = oid();
  const day = 86_400_000;
  await WishListItem.collection.insertOne({
    _id, kidId: kid._id, familyId: fam._id, itemId, storeId, seasonYear: sendYear, costCentipoints: 2500, fundedCentipoints: 2500,
    status: "locked", inventoryReserved: true, fullyFundedAt: new Date(Date.now() - 3 * day), lockedAt: new Date(Date.now() - 2 * day), createdAt: new Date(), updatedAt: new Date(),
    ...extra,
  });
  wishIds.push(_id);
  return String(_id);
};
const wCastle = await mkLocked(castle, houseId);
const wBad = await mkLocked(badLink, houseId);
const wPartner = await mkLocked(partnerItem, partnerId);
// S3 review fixtures. (a) A locked house gift of a family that deleted its account: never bought.
const goneItem = await mkItem(houseId, "Snap Gone", { privateForKidId: kid._id, photoRequestId: oid(), retailer: "lego", productUrl: LINK });
const wGone = await mkLocked(goneItem, houseId, { familyDeletedAt: new Date() });
// (b) House gifts already bought + received, of a season whose ship window is NOT open yet: held at the warehouse.
const boughtReceived = (cost: number) => ({ status: "shipped", seasonYear: heldYear, shippedAt: new Date(), receivedAt: new Date(), orderedOnline: { at: new Date(), byUserId: oid(), vendor: "lego", vendorOrderRef: `HELD-${tag}`, actualCostCents: cost } });
const heldItem = await mkItem(houseId, "Snap Held", { privateForKidId: kid._id, photoRequestId: oid(), retailer: "lego", productUrl: LINK });
const wHeld = await mkLocked(heldItem, houseId, boughtReceived(2500));
// (c) The same, but the family is truly gone (no family/child left): "Keep" only closes the row, so it never waits.
const heldGoneItem = await mkItem(houseId, "Snap Held Gone", { retailer: "lego", productUrl: LINK });
const wHeldGone = await mkLocked(heldGoneItem, houseId, { ...boughtReceived(2500), kidId: oid(), familyId: oid(), familyDeletedAt: new Date() });
const moneyBefore = await seasonMoney(sendYear);

const browser = await chromium.launch({ channel: "msedge", headless: true });
const errors: string[] = [];
const ctx = await browser.newContext();
const page = await ctx.newPage();
page.on("pageerror", (e) => errors.push(e.message));
const hydrated = (p: Page) =>
  p.waitForFunction(() => {
    const b = [...document.querySelectorAll("main button")].filter((x) => x.checkVisibility());
    return b.length > 0 && b.every((x) => !(x as HTMLButtonElement).disabled);
  }, undefined, { timeout: 60_000 });
const section = (p: Page, id: string) => p.locator(`main:visible [data-testid="${id}"]`);
const row = (id: string, wishId: string, p: Page = page) => section(p, id).locator(`li[data-ref="${ref(wishId)}"]`);
const get = (id: string) => WishListItem.findById(id).lean();

try {
  // 0. Admin only: signed out → sign-in (page AND labels).
  await page.goto(`${base}/fulfilment/labels`);
  await page.waitForURL(/\/signin/, { timeout: 60_000 }).catch(() => {});
  check("signed-out visitor is sent to sign-in from /fulfilment/labels", page.url().includes("/signin"));
  await hydrated(page);
  await page.fill('[name="email"]', admin.email);
  await page.fill('[name="password"]', admin.password);
  await page.fill('[name="code"]', await admin.nextCode());
  await page.click("main:visible button[type=submit]");
  await page.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });

  // 1. To buy online: the house gifts with who they're for, the SoS-<ref> order note, link, price + max.
  await page.goto(`${base}/fulfilment`);
  await section(page, "to-buy-online").waitFor({ timeout: 60_000 });
  const r1 = row("to-buy-online", wCastle);
  const r1Text = await r1.innerText();
  check("to buy online: the locked house gift is listed with the child's first name + family name", r1Text.includes(`Rio${tag}`) && r1Text.includes(`Buy${tag}`), r1Text.replace(/\s+/g, " ").slice(0, 200));
  check("to buy online: the retailer order note is exactly SoS-<ref>", (await r1.locator('[data-testid="order-note"]').innerText()) === `SoS-${ref(wCastle)}`);
  check("to buy online: product link opens the LEGO page in a new tab, no referrer", (await r1.locator('[data-testid="product-link"]').getAttribute("href")) === LINK && (await r1.locator('[data-testid="product-link"]').getAttribute("rel")) === "noopener noreferrer");
  check("to buy online: price $25.00, pay at most $35.00 (absorb $10)", (await r1.locator('[data-testid="price"]').innerText()).includes("$25.00") && (await r1.locator('[data-testid="price"]').innerText()).includes("$35.00"));
  check("to buy online: the page states the SoS-only privacy rule", (await section(page, "to-buy-online").locator('[data-testid="buy-rule"]').innerText()).includes("ONLY"));
  const rBad = row("to-buy-online", wBad);
  check("a stored link that fails the allowlist is NEVER rendered as a link", (await rBad.locator('[data-testid="product-link"]').count()) === 0 && (await rBad.locator('[data-testid="no-product-link"]').count()) === 1 && (await rBad.locator('a[href^="javascript"]').count()) === 0);
  check("a partner-store locked gift is NOT in To buy online", (await row("to-buy-online", wPartner).count()) === 0);
  check("vendor drop-down defaults to the item's retailer", (await r1.getByLabel("Bought from").inputValue()) === "lego");
  check("S3 review: a deleted family's locked house gift is NOT in To buy online (nothing is bought for nobody)", (await row("to-buy-online", wGone).count()) === 0);

  // 1b. Spanish copy (separate context: /es sets the locale cookie for the whole context).
  const esCtx = await browser.newContext();
  await esCtx.addCookies(await ctx.cookies());
  const es = await esCtx.newPage();
  es.on("pageerror", (e) => errors.push(e.message));
  await es.goto(`${base}/es/fulfilment`);
  await section(es, "to-buy-online").waitFor({ timeout: 60_000 });
  const esText = await section(es, "to-buy-online").innerText();
  check("Spanish: heading + order note label + Mark bought button", esText.includes("Para comprar en línea") && esText.includes("Nota de pedido para el comercio") && esText.includes("Marcar como comprado") && esText.includes(`SoS-${ref(wCastle)}`));
  await esCtx.close();

  // 2. Mark bought over the absorb limit → refused, nothing written, typed values kept.
  const orderNo = `E2E-${tag}`;
  await hydrated(page);
  await r1.getByLabel("Retailer order number").fill(orderNo);
  await r1.getByLabel("What we paid (USD)").fill("35.01");
  await r1.getByRole("button", { name: "Mark bought" }).click();
  await r1.getByRole("alert").waitFor({ timeout: 60_000 });
  const overText = await r1.getByRole("alert").innerText();
  const still = await get(wCastle);
  check("over the limit ($35.01 > $35.00): refused with the maximum named", overText.includes("$35.00"), overText);
  check("over the limit: still locked, nothing recorded, no audit row", still?.status === "locked" && !still.orderedOnline && (await AuditLog.countDocuments({ targetId: trusted({ $in: [wCastle] }), action: "wish.order_online" })) === 0);
  check("over the limit: the typed order number and cost are kept", (await r1.getByLabel("Retailer order number").inputValue()) === orderNo && (await r1.getByLabel("What we paid (USD)").inputValue()) === "35.01");

  // 3. A valid cost ($27.50: $2.50 absorbed) → bought: moves to In transit with vendor + order number.
  await hydrated(page);
  await r1.getByLabel("What we paid (USD)").fill("27.50");
  await r1.getByRole("button", { name: "Mark bought" }).click();
  await row("in-transit", wCastle).waitFor({ timeout: 60_000 });
  check("Mark bought: the row leaves To buy online", (await row("to-buy-online", wCastle).count()) === 0);
  const transitText = await row("in-transit", wCastle).locator('[data-testid="bought-online"]').innerText();
  check("In transit shows: bought online from LEGO, order number, paid $27.50", transitText.includes("LEGO") && transitText.includes(orderNo) && transitText.includes("$27.50"), transitText);
  const b = await get(wCastle);
  const oo = b?.orderedOnline;
  check("DB: shipped (= bought), by this admin, orderedOnline recorded", b?.status === "shipped" && String(b.shippedByUserId) === admin.id && oo?.vendor === "lego" && oo.vendorOrderRef === orderNo && oo.actualCostCents === 2750 && String(oo.byUserId) === admin.id && !!oo.at);
  const audit = await AuditLog.findOne({ targetId: trusted({ $in: [wCastle] }), action: "wish.order_online" }).lean<{ actorUserId: unknown; details: Record<string, unknown> }>();
  check("audit: wish.order_online with vendor + cents only (no order number)", String(audit?.actorUserId) === admin.id && audit?.details.vendor === "lego" && audit.details.actualCostCents === 2750 && audit.details.priceCents === 2500 && audit.details.absorbedCents === 250 && !JSON.stringify(audit.details).includes(orderNo));

  // 4. Server refuses: twice (changed), partner gift (notFound), bad input (invalid), bad id (notFound), over limit.
  const input = { vendor: "lego", vendorOrderRef: "X-1", actualCostCents: 2500 };
  const [twice, partner, bad, badId, over, gone] = [
    await markBoughtOnline(admin.id, wCastle, input),
    await markBoughtOnline(admin.id, wPartner, input),
    await markBoughtOnline(admin.id, wBad, { ...input, vendorOrderRef: "has space" }),
    await markBoughtOnline(admin.id, "not-an-id", input),
    await markBoughtOnline(admin.id, wBad, { ...input, actualCostCents: 3501 }),
    await markBoughtOnline(admin.id, wGone, input),
  ];
  check("server: bought twice → changed", !twice.ok && twice.error === "changed");
  check("server: a partner-store gift can't be 'bought online' → notFound", !partner.ok && partner.error === "notFound" && (await get(wPartner))?.status === "locked");
  check("server: bad order number → invalid; bad id → notFound", !bad.ok && bad.error === "invalid" && !badId.ok && badId.error === "notFound");
  check("server: over the absorb limit → overLimit (max 3500), still locked", !over.ok && over.error === "overLimit" && "maxCents" in over && over.maxCents === 3500 && (await get(wBad))?.status === "locked");
  const goneRow = await get(wGone);
  check("S3 review, server: a deleted family's house gift can't be marked bought → changed, still locked, nothing recorded", !gone.ok && gone.error === "changed" && goneRow?.status === "locked" && !goneRow.orderedOnline && (await AuditLog.countDocuments({ targetId: trusted({ $in: [wGone] }), action: "wish.order_online" })) === 0);

  // 5. Sort labels: the bought gift with ref + family + child + item; nothing else of ours.
  await page.goto(`${base}/fulfilment/labels`);
  await page.locator('main:visible [data-testid="labels"]').waitFor({ timeout: 60_000 });
  const label = page.locator(`main:visible [data-testid="labels"] li[data-ref="${ref(wCastle)}"]`);
  const labelText = await label.innerText();
  check("labels: ref + family name + child first name + item, stage 'bought'", labelText.includes(ref(wCastle)) && labelText.includes(`Buy${tag} family`) && labelText.includes(`For Rio${tag}`) && labelText.includes(`Snap Castle ${tag}`) && (await label.locator("[data-stage]").getAttribute("data-stage")) === "bought", labelText.replace(/\s+/g, " "));
  check("labels: not-yet-bought and partner gifts have no label", (await page.locator(`main:visible li[data-ref="${ref(wBad)}"]`).count()) === 0 && (await page.locator(`main:visible li[data-ref="${ref(wPartner)}"]`).count()) === 0);
  check("labels: a Print button", (await page.getByRole("button", { name: "Print labels" }).count()) === 1);
  // 2026-12-15: a seeded gift has no stored ref → the OLD code is still shown (printed labels keep matching); this
  // family gave no address → the label says so (full sort/address checks: browser-warehouse-labels.ts).
  check("labels: gift without a stored ref keeps its old 6-character code", /^[0-9A-F]{6}$/.test(ref(wCastle)));
  check("labels: family without an address → 'Address not given yet'", (await label.locator('[data-address="missing"]').innerText()) === "Address not given yet");

  // 6. Received → To send, with NO store payout amount; no house row in payouts; season money line.
  await page.goto(`${base}/fulfilment`);
  await section(page, "in-transit").waitFor({ timeout: 60_000 });
  await hydrated(page);
  await row("in-transit", wCastle).getByRole("button", { name: "Received" }).click();
  await row("to-send", wCastle).waitFor({ timeout: 60_000 });
  const rec = await get(wCastle);
  check("Received: moves to To send, receivedAt by this admin", !!rec?.receivedAt && String(rec.receivedByUserId) === admin.id);
  check("Received: NO payoutOwedCents and no payout (house gift owes no store)", rec?.payoutOwedCents == null && rec?.payoutId == null);
  check("owedByStore: no house-store row", !(await owedByStore()).some((o) => o.storeId === house.storeId));
  const moneyAfter = await seasonMoney(sendYear);
  check(
    "seasonMoney: Bought online +1 gift, +$27.50 cost, retail +$25.00; net −$27.50; partner figures unchanged",
    moneyAfter.boughtOnline.count === moneyBefore.boughtOnline.count + 1 &&
      moneyAfter.boughtOnline.costCents === moneyBefore.boughtOnline.costCents + 2750 &&
      moneyAfter.boughtOnline.retailCents === moneyBefore.boughtOnline.retailCents + 2500 &&
      moneyAfter.netCents === moneyBefore.netCents - 2750 &&
      JSON.stringify(moneyAfter.gifts) === JSON.stringify(moneyBefore.gifts),
    `${JSON.stringify(moneyBefore.boughtOnline)} → ${JSON.stringify(moneyAfter.boughtOnline)}`,
  );
  check("To send still shows how it was bought", (await row("to-send", wCastle).locator('[data-testid="bought-online"]').count()) === 1);
  await page.goto(`${base}/fulfilment/labels`);
  await page.locator('main:visible [data-testid="labels"]').waitFor({ timeout: 60_000 });
  check("labels: stage now 'received' (at the warehouse)", (await page.locator(`main:visible li[data-ref="${ref(wCastle)}"] [data-stage]`).getAttribute("data-stage")) === "received");

  // 6b. S3 review: house gifts received before their December ship window wait, read-only, under "Held at the
  // warehouse": no address, no button, not in "To send"; the server refuses an early send (notYet). A deleted family's
  // held gift is still closable ("Keep for Spirit of Santa": nothing is sent).
  await page.goto(`${base}/fulfilment`);
  await section(page, "held-at-warehouse").waitFor({ timeout: 60_000 });
  const heldRow = row("held-at-warehouse", wHeld);
  const heldText = await heldRow.innerText();
  check("held: the early house gift is listed under Held at the warehouse, with who it's for + how it was bought", heldText.includes(`Rio${tag}`) && (await heldRow.locator('[data-testid="bought-online"]').count()) === 1, heldText.replace(/\s+/g, " ").slice(0, 200));
  check("held: no address shown and no button on the held row", (await heldRow.locator("address, [data-testid=address], [data-testid=address-missing], button").count()) === 0);
  check("held: NOT in To send", (await row("to-send", wHeld).count()) === 0);
  check("held: a deleted family's held gift is in To send with only the Keep step", (await row("to-send", wHeldGone).locator('[data-testid="family-deleted"]').count()) === 1 && (await row("to-send", wHeldGone).getByRole("button", { name: "Keep for Spirit of Santa" }).count()) === 1);
  const f6 = await adminFulfilment(admin.id);
  check("held (server list): held row carries no address; To send excludes it", f6.heldAtWarehouse.rows.some((r) => r.id === wHeld && r.address === undefined) && !f6.toSend.rows.some((r) => r.id === wHeld));
  const early = await markSentToFamily(admin.id, wHeld);
  const earlyRow = await get(wHeld);
  check("held (server): Sent to family before the window → notYet, still shipped, no wish.deliver audit", !early.ok && early.error === "notYet" && earlyRow?.status === "shipped" && !earlyRow.deliveredAt && (await AuditLog.countDocuments({ targetId: trusted({ $in: [wHeld] }), action: "wish.deliver" })) === 0);
  const keep = await markSentToFamily(admin.id, wHeldGone);
  check("held (server): a deleted family's held gift can be closed (Keep) → delivered", keep.ok && (await get(wHeldGone))?.status === "delivered");

  // 7. Sent to family (unchanged step) → delivered; no label left.
  await page.goto(`${base}/fulfilment`);
  await section(page, "to-send").waitFor({ timeout: 60_000 });
  await hydrated(page);
  await row("to-send", wCastle).getByRole("button", { name: "Sent to family" }).click();
  await row("delivered", wCastle).waitFor({ timeout: 60_000 });
  const d = await get(wCastle);
  check("Sent to family: delivered, payout fields still empty", d?.status === "delivered" && d.payoutOwedCents == null && d.payoutId == null);

  // 8. Payouts page shows the Bought online line.
  await page.goto(`${base}/payouts`);
  await page.locator('main:visible [data-testid="bought-online"]').waitFor({ timeout: 60_000 });
  check("payouts page: a 'Bought online' cost line", (await page.locator('main:visible [data-testid="money"]').innerText()).includes("Bought online by Spirit of Santa"));

  check("no browser errors", errors.length === 0);
  if (errors.length) console.log(errors);
} finally {
  await browser.close();
  await Promise.all([
    WishListItem.collection.deleteMany({ _id: { $in: wishIds } }),
    AuditLog.collection.deleteMany({ $or: [{ targetId: { $in: wishIds } }, { actorUserId: new mongooseLib.Types.ObjectId(admin.id) }] }),
    Item.collection.deleteMany({ _id: { $in: itemIds } }),
    Store.collection.deleteOne({ _id: partnerId }),
    Kid.deleteOne({ _id: kid._id }),
    Family.deleteOne({ _id: fam._id }),
    User.deleteMany({ _id: trusted({ $in: [parent._id, admin.id] }) }),
  ]);
  if (!houseBefore) await Store.collection.deleteOne({ _id: houseId }); // we seeded it: leave the DB as we found it
  await restoreGiftWrap();
  await mongoose.disconnect();
}
process.exitCode = report();
