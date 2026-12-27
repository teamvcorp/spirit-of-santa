/**
 * Real-browser E2E (Edge) for Elf Shop SOFT PRICES (owner 2026-12-25, docs/plans/soft-prices.md).
 * FAKE vision client only (no real Anthropic call): the fake page check reads the price from a marker in the offer's
 * LINK ("price-2300" = $23.00; "recheck-gone" = out of stock; "recheck-3p" = a marketplace seller; "recheck-other" =
 * a different product), so each step below just points an offer at another link and runs the real price-check job.
 *
 * P1 proves (the offers model, the pure price rule end to end, the daily check, the admin screens):
 *  1. three offers → the HIGHEST validated one + the buffer is our price; a lower one never sets it;
 *  2. an out-of-stock / third-party / wrong-product offer is ignored (reason kept for the admin), the next valid sets it;
 *  3. +10% and −10% move the price by themselves; the limit is measured from the last ADMIN-confirmed price (a second
 *     small step that ends beyond 20% of it is flagged); +30% hides the item and KEEPS the old price until an admin
 *     accepts (browser) or keeps;
 *  4. no valid offer → hidden for the admin; one failed page load → retried, twice → flagged;
 *  5. an OLD one-link item (made before soft prices, no `offers`) still works with no data script; an old item whose
 *     price parts are unknown fails closed (hidden, no paid lookup);
 *  6. a PARTNER store's item is never read, checked or re-priced (even when it carries a retailer link);
 *  7. the buffer is the admin's setting (Settings form, audited, bounds) and nothing is re-priced by saving it;
 *  8. every automatic change is audited with cents only (no links); /shop shows the offers, verdicts, the computed
 *     price and the review buttons, in English and Spanish.
 *
 *   admin dev server on :3002 started with SOS_FAKE_VISION=1 (the family app is not needed for the P1 part):
 *   node --conditions=react-server --env-file=apps/family/.env.local --env-file=apps/admin/.env.local \
 *        scripts/e2e/browser-soft-prices.ts http://localhost:3010 http://localhost:3002
 *
 * *_dev database only (refuses anything else). It changes this year's Season document and PlatformSettings: both
 * saved first and RESTORED in `finally`. Removes everything it created.
 */
import { randomBytes } from "node:crypto";
import mongooseLib from "mongoose";
import { chromium, type Page } from "playwright-core";
import { AuditLog, connectDb, Item, PlatformSettings, Season, Store, trusted, User } from "@repo/db";
import { addToShop } from "@repo/families/elf-shop";
import { addOffer, checkItemPrice, removeOffer, reviewFlaggedPrice, runPriceChecks } from "@repo/families/soft-price";
import { SOFT_PRICE_BUFFER_MIN_BPS, SOFT_PRICE_MAX_OFFERS } from "@repo/lib/limits";
import { productKey } from "@repo/lib/photo-gifts";
import { calendarDateIn, getSeasonPhase, getSeasonYear, isoDay } from "@repo/lib/season";
import { DAY_MS } from "@repo/lib/time";
import { getPriceBuffer, updatePriceBuffer } from "@repo/payments/settings";
import { ensureHouseStore, getHouseStoreId } from "@repo/stores/house-store";
import { getSeasonState } from "@repo/stores/season";
import { fakeVisionClient } from "@repo/vision";
import { adminShopItems } from "@repo/wishlists/favorites";
import { createMfaAdmin, makeChecks } from "./lib.ts";

const [familyBase, adminBase] = process.argv.slice(2);
if (!familyBase || !adminBase) throw new Error("usage: browser-soft-prices.ts <familyUrl> <adminUrl>");
const { check, report } = makeChecks();
// Starts with a letter: an all-digit tag at the end of a LEGO link would read as a set number (productKey).
const tag = `s${randomBytes(4).toString("hex")}`;
const digits = String(10_000_000 + (parseInt(randomBytes(3).toString("hex"), 16) % 80_000_000));
const started = new Date();
const year = getSeasonYear(started);
const oid = (s?: string) => new mongooseLib.Types.ObjectId(s);

const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
await Store.init();
await Item.init();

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
const frozenForReal = getSeasonPhase(started) === "frozen";
// Snap a Gift on; the DEFAULT buffer (10%, no minimum) whatever the dev DB holds, so the sums below are exact.
await PlatformSettings.collection.updateOne({ key: "platform" }, { $set: { key: "platform", photoGiftsEnabled: true }, $unset: { priceBuffer: "" } }, { upsert: true });
await seasonDoc({ freezeDate: inDays(20), forceFrozen: false }); // OPEN in the dev DB (like browser-snap-favorites)

// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────────────────────────
const admin = await createMfaAdmin(`e2e-softadmin-${tag}@spiritofsanta.test`);
const lego = (slug: string) => `https://www.lego.com/en-us/product/${slug}-${tag}`;
const walmart = (slug: string, n = 0) => `https://www.walmart.com/ip/${slug}-${tag}/${Number(digits) + n}`;
const target = (slug: string, n = 0) => `https://www.target.com/p/${slug}-${tag}/-/A-${Number(digits) + n}`;
const amazon = (slug: string) => `https://www.amazon.com/${slug}/dp/B0${tag.toUpperCase().padEnd(8, "X").slice(0, 8)}`;
const shopInput = (over: Record<string, unknown>) => ({ retailer: "lego", titleEs: "", taxShipCents: 0, imageUrl: "", notBlocked: true, inStock: true, recallCheckedOn: TODAY, ageGrade: "6_8", listPriceCents: 1000, ...over });
const offerInput = (over: Record<string, unknown>) => ({ taxShipCents: 0, sameProduct: true, inStock: true, ...over });
type Offer = { retailer: string; url: string; key: string; listPriceCents?: number; taxShipCents?: number; checkedAt?: Date; verdict: string; lastSeenCents?: number };
type Doc = { _id: unknown; status: string; priceCents: number; storeId: unknown; offers?: Offer[]; favorite?: { checkedAt?: Date; flagReason?: string; listPriceCents?: number }; soft?: { confirmedCents?: number; pendingCents?: number; flagReason?: string; failCount?: number; checkedAt?: Date } };
const itemOf = (id: string) => Item.findById(id).lean<Doc>();
const idOf = (r: { ok: boolean } & Record<string, unknown>) => (r.ok ? String(r.itemId) : "");
const created: string[] = [];
const client = fakeVisionClient();
const eightDaysAgo = () => new Date(Date.now() - 8 * DAY_MS);
/** Point one retailer's offer at another link (= "the page now says something else") and make the item due. */
const pageNow = async (id: string, retailer: string, url: string) => {
  await Item.collection.updateOne({ _id: oid(id), "offers.retailer": retailer }, { $set: { "offers.$.url": url } });
};
const due = (id: string) => Item.collection.updateOne({ _id: oid(id) }, { $set: { "favorite.checkedAt": eightDaysAgo(), "soft.checkedAt": eightDaysAgo() } });
/** One run of the REAL daily job, limited to one item (shared dev DB). */
const runFor = async (id: string) => {
  await due(id);
  return runPriceChecks(new Date(), { routine: "shop", client, itemIds: [id] });
};
const lastAudit = (id: string) => AuditLog.findOne({ action: "shop.recheck", targetId: oid(id) }).sort({ createdAt: -1, _id: -1 }).lean<{ details?: Record<string, unknown> }>();

const browser = await chromium.launch({ channel: "msedge", headless: true });
const errors: string[] = [];
const hydrated = (p: Page) =>
  p.waitForFunction(() => {
    const b = [...document.querySelectorAll("main button")].filter((x) => x.checkVisibility());
    return b.length > 0 && b.every((x) => !(x as HTMLButtonElement).disabled);
  }, undefined, { timeout: 60_000 });
const adm = await (await browser.newContext()).newPage();
adm.on("pageerror", (e) => errors.push(`admin: ${e.message}`));
const shopRow = (id: string) => adm.locator(`main:visible li[data-testid="shop-row"][data-id="${id}"]`);
const offerEl = (id: string, retailer: string) => shopRow(id).locator(`[data-testid="shop-offer"][data-retailer="${retailer}"]`);
const openShop = async (id: string) => {
  await adm.goto(`${adminBase}/shop`);
  await shopRow(id).waitFor({ timeout: 60_000 });
  await hydrated(adm);
};

// A partner store with an item that even carries a retailer link (hand-made worst case): soft prices must ignore it.
const partner = await Store.collection.insertOne({ name: `Partner ${tag}`, slug: `e2e-soft-${tag}`, status: "active", createdAt: new Date(), updatedAt: new Date() });
const PARTNER = oid();
await Item.collection.insertOne({ _id: PARTNER, storeId: partner.insertedId, seasonYear: year, name: `Partner Toy ${tag}`, priceCents: 1000, inventory: 5, status: "active", retailer: "lego", productUrl: lego("partner-price-5000"), productKey: productKey(lego("partner-price-5000")), favorite: { source: "shop", checkedAt: eightDaysAgo(), listPriceCents: 900, taxShipCents: 0, failCount: 0 }, offers: [{ retailer: "lego", url: lego("partner-price-5000"), key: productKey(lego("partner-price-5000")), listPriceCents: 900, taxShipCents: 0, checkedAt: eightDaysAgo(), verdict: "ok" }], createdAt: new Date(), updatedAt: new Date() });

try {
  const s0 = await getSeasonState();
  check("the season is open in the dev DB", s0.phase === "open" && s0.year === year, JSON.stringify({ phase: s0.phase, year: s0.year, frozenForReal }));
  check("the default buffer is 10% with no minimum (nothing is re-priced by the deploy)", ((b) => b.bps === 1000 && b.minCents === 0)(await getPriceBuffer()));

  // ── 1. Three offers → the highest validated one sets the price ────────────────────────────────────────────────
  const I1 = idOf(await addToShop(admin.id, shopInput({ productUrl: lego("robot-price-2000"), title: `Robot ${tag}`, listPriceCents: 2000 })));
  created.push(I1);
  const a = await itemOf(I1);
  check("Add to shop: one offer, price = retail + 10%, and that price is the ADMIN-confirmed base", a?.priceCents === 2200 && a.offers?.length === 1 && a.offers[0]?.verdict === "ok" && a.soft?.confirmedCents === 2200, JSON.stringify(a?.offers));
  const o2 = await addOffer(admin.id, I1, offerInput({ retailer: "walmart", productUrl: walmart("robot-price-2300"), listPriceCents: 2300, seenPriceCents: 2200 }));
  check("a second, dearer offer (Walmart $23.00) → the price follows the HIGHEST: $25.30", o2.ok && o2.priceCents === 2530, JSON.stringify(o2));
  const o3 = await addOffer(admin.id, I1, offerInput({ retailer: "target", productUrl: target("robot-price-1800"), listPriceCents: 1800, seenPriceCents: 2530 }));
  check("a third, cheaper offer (Target $18.00) never sets the price", o3.ok && o3.priceCents === 2530 && (await itemOf(I1))?.offers?.length === 3, JSON.stringify(o3));
  check("the same product link twice → exists", ((r) => !r.ok && r.error === "exists")(await addOffer(admin.id, I1, offerInput({ retailer: "target", productUrl: target("robot-price-1800"), listPriceCents: 1800, seenPriceCents: 2530 }))));
  check("a stale tab (the price it saw is not the price now) changes nothing", ((r) => !r.ok && r.error === "changed")(await addOffer(admin.id, I1, offerInput({ retailer: "amazon", productUrl: amazon("robot-price-2000"), listPriceCents: 2000, seenPriceCents: 2200 }))));
  check("a link that is not that retailer's product page → invalid", ((r) => !r.ok && r.error === "invalid")(await addOffer(admin.id, I1, offerInput({ retailer: "walmart", productUrl: `https://www.walmart.example.com/ip/x/${digits}`, listPriceCents: 2000, seenPriceCents: 2530 }))));
  check("without the admin's 'same product' tick → invalid", ((r) => !r.ok && r.error === "invalid")(await addOffer(admin.id, I1, offerInput({ retailer: "amazon", productUrl: amazon("robot-price-2000"), listPriceCents: 2000, seenPriceCents: 2530, sameProduct: false }))));
  check("offer changes are audited (shop.offer, cents only)", ((d) => !!d && d.details?.to === 2530 && !JSON.stringify(d.details).includes("http"))(await AuditLog.findOne({ action: "shop.offer", targetId: oid(I1), "details.op": "add", "details.retailer": "walmart" }).lean<{ details?: Record<string, unknown> }>()));

  const r1 = await runFor(I1);
  const b = await itemOf(I1);
  check("daily check, nothing changed: 3 page reads, price the same", r1.checked === 1 && r1.lookups === 3 && r1.same === 1 && b?.priceCents === 2530 && b.status === "active", JSON.stringify(r1));
  check("the audit row holds cents and counts only: no link, no retailer page", ((d) => !!d && d.details?.outcome === "price" && d.details.from === 2530 && d.details.to === 2530 && d.details.offers === 3 && !JSON.stringify(d).includes("http") && !JSON.stringify(d).includes(tag))(await lastAudit(I1)));

  // ── 2. Invalid offers are ignored, the next valid one sets the price ──────────────────────────────────────────
  for (const [marker, verdict] of [["recheck-gone", "out_of_stock"], ["recheck-3p", "third_party"], ["recheck-other", "wrong_product"]] as const) {
    await pageNow(I1, "walmart", walmart(`robot-price-2300-${marker}`));
    const r = await runFor(I1);
    const it = await itemOf(I1);
    const w = it?.offers?.find((o) => o.retailer === "walmart");
    check(`the highest offer is ${verdict} → ignored (reason kept), the next valid offer sets the price ($22.00)`, r.checked === 1 && it?.priceCents === 2200 && it.status === "active" && w?.verdict === verdict && it.soft?.confirmedCents === 2530, JSON.stringify({ r, verdict: w?.verdict, price: it?.priceCents }));
  }
  check("…and the audit row names WHY an offer was ignored", ((d) => JSON.stringify(d?.details?.ignored) === JSON.stringify(["wrong_product"]) && d?.details?.valid === 2)(await lastAudit(I1)));
} catch (e) {
  check("part 1 ran to the end", false, e instanceof Error ? e.message.split("\n")[0] : String(e));
}

try {
  const I1 = created[0]!;
  await adm.goto(`${adminBase}/signin`);
  await hydrated(adm);
  await adm.fill('[name="email"]', admin.email);
  await adm.fill('[name="password"]', admin.password);
  await adm.fill('[name="code"]', await admin.nextCode());
  await adm.click("main:visible button[type=submit]");
  await adm.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });
  await openShop(I1);
  check("/shop lists the three offers with what the last check said", (await shopRow(I1).locator('[data-testid="shop-offers"]').getAttribute("data-count")) === "3" && (await offerEl(I1, "walmart").getAttribute("data-verdict")) === "wrong_product" && (await offerEl(I1, "walmart").getAttribute("data-ignored")) === "wrong_product");
  check("/shop marks WHICH offer sets the price (LEGO now) and shows the computed price + the admin-confirmed one", (await offerEl(I1, "lego").getAttribute("data-sets-price")) === "yes" && (await offerEl(I1, "target").getAttribute("data-sets-price")) === "no" && ((p) => p.includes("$22.00") && p.includes("$25.30"))(await shopRow(I1).locator('[data-testid="shop-our-price"]').innerText()));
  check("/shop explains an ignored offer in words", (await offerEl(I1, "walmart").innerText()).includes("different product"), await offerEl(I1, "walmart").innerText());

  // ── 3. Moves inside and beyond the limit ──────────────────────────────────────────────────────────────────────
  await pageNow(I1, "walmart", walmart("robot-price-2530")); // $25.30 + 10% = $27.83 = +10% on the confirmed $25.30
  const up = await runFor(I1);
  const c = await itemOf(I1);
  check("+10% → the price goes UP by itself ($27.83); the admin-confirmed base does NOT move", up.up === 1 && c?.priceCents === 2783 && c.soft?.confirmedCents === 2530 && c.status === "active", JSON.stringify({ up, price: c?.priceCents }));
  check("…audited with old and new cents", ((d) => d?.details?.from === 2200 && d.details.to === 2783 && d.details.moved === "up")(await lastAudit(I1)));
  await pageNow(I1, "walmart", walmart("robot-price-2800")); // $30.80 = +21.7% on the confirmed $25.30, but only +10.7% on the current price
  const creep = await runFor(I1);
  const c2 = await itemOf(I1);
  check("a second small step that ends more than 20% above the ADMIN-confirmed price is flagged (no creeping): hidden, old price kept", creep.flagged === 1 && c2?.status === "hidden" && c2.priceCents === 2783 && c2.soft?.flagReason === "price_jump" && c2.soft.pendingCents === 3080, JSON.stringify({ creep, s: c2?.soft }));
  check("a hidden (flagged) item is not checked again by the daily job", (await runFor(I1)).checked === 0);
  // The admin keeps the old price (service), then the page really is back at $20.70.
  const keep = await reviewFlaggedPrice(admin.id, I1, { decision: "keep", seenPriceCents: 2783, seenPendingCents: 3080 });
  const c3 = await itemOf(I1);
  check("admin 'keep': shown again at the old price, which is now the confirmed base", keep.ok && keep.priceCents === 2783 && c3?.status === "active" && c3.soft?.confirmedCents === 2783 && !c3.soft.flagReason && !c3.favorite?.flagReason);
  check("…audited (shop.review, keep)", !!(await AuditLog.findOne({ action: "shop.review", targetId: oid(I1), "details.decision": "keep", "details.to": 2783 }).lean()));
  check("a review with stale numbers changes nothing", ((r) => !r.ok && r.error === "noPending")(await reviewFlaggedPrice(admin.id, I1, { decision: "accept", seenPriceCents: 2783, seenPendingCents: 3080 })));
  await pageNow(I1, "walmart", walmart("robot-price-2277")); // $25.05 (rounded up) = −10% on $27.83
  const down = await runFor(I1);
  const c4 = await itemOf(I1);
  check("−10% → the price goes DOWN by itself ($25.05)", down.down === 1 && c4?.priceCents === 2505 && c4.status === "active", JSON.stringify({ down, price: c4?.priceCents }));
  await pageNow(I1, "walmart", walmart("robot-price-3289")); // +30%
  const jump = await runFor(I1);
  const c5 = await itemOf(I1);
  check("+30% → hidden for the admin, the OLD price stays ($25.05), the found price waits ($36.18)", jump.flagged === 1 && c5?.status === "hidden" && c5.priceCents === 2505 && c5.soft?.pendingCents === 3618 && c5.favorite?.flagReason === "price_jump", JSON.stringify({ jump, s: c5?.soft }));
  check("a flagged item is not in the admin's 'shared' state", (await adminShopItems()).find((r) => r.id === I1)?.share === "flagged");
  await openShop(I1);
  check("/shop: flagged with the reason, the found price and the confirmed price", (await shopRow(I1).getAttribute("data-share")) === "flagged" && ((x) => x.includes("$36.18") && x.includes("$27.83") && x.includes("20%"))(await shopRow(I1).locator('[data-testid="shop-flag"]').innerText()));
  await shopRow(I1).locator('[data-testid="review-accept"] button').click();
  await adm.waitForFunction((id) => document.querySelector(`li[data-testid="shop-row"][data-id="${id}"]`)?.getAttribute("data-share") === "shared", I1, { timeout: 60_000 });
  const c6 = await itemOf(I1);
  check("admin 'accept' in the browser: the found price is the price and the new confirmed base, shown again", c6?.priceCents === 3618 && c6.soft?.confirmedCents === 3618 && c6.status === "active" && !c6.soft.pendingCents);
  // A drop of more than 20% is flagged too (a wrong read must not give gifts away).
  await pageNow(I1, "walmart", walmart("robot-price-1000"));
  await pageNow(I1, "lego", lego("robot-price-1000"));
  await pageNow(I1, "target", target("robot-price-1000"));
  const fall = await runFor(I1);
  check("−70% → flagged as well, old price stays", fall.flagged === 1 && ((x) => x?.priceCents === 3618 && x.soft?.pendingCents === 1100 && x.status === "hidden")(await itemOf(I1)), JSON.stringify(fall));
  check("admin accepts the lower price (service)", ((r) => r.ok && r.priceCents === 1100)(await reviewFlaggedPrice(admin.id, I1, { decision: "accept", seenPriceCents: 3618, seenPendingCents: 1100 })));

  // ── 4. No valid offer; failed page loads ──────────────────────────────────────────────────────────────────────
  const I2 = idOf(await addToShop(admin.id, shopInput({ productUrl: lego("kite-price-1000"), title: `Kite ${tag}` })));
  created.push(I2);
  await addOffer(admin.id, I2, offerInput({ retailer: "walmart", productUrl: walmart("kite-price-1000", 1), listPriceCents: 1000, seenPriceCents: 1100 }));
  await pageNow(I2, "lego", lego("kite-recheck-gone"));
  await pageNow(I2, "walmart", walmart("kite-recheck-3p", 1));
  const none = await runFor(I2);
  check("no offer passes (one out of stock, one third-party) → hidden for the admin, price unchanged", none.flagged === 1 && ((x) => x?.status === "hidden" && x.soft?.flagReason === "no_valid_offer" && x.priceCents === 1100)(await itemOf(I2)), JSON.stringify(none));
  const I3 = idOf(await addToShop(admin.id, shopInput({ productUrl: lego("drum-recheck-fail"), title: `Drum ${tag}` })));
  created.push(I3);
  const f1 = await runFor(I3);
  check("one failed page load → nothing changes, tried again", f1.retry === 1 && ((x) => x?.status === "active" && x.soft?.failCount === 1 && x.priceCents === 1100)(await itemOf(I3)), JSON.stringify(f1));
  const same = await runFor(I3);
  check("a second failure the same day counts as one", same.retry === 1 && (await itemOf(I3))?.soft?.failCount === 1, JSON.stringify(same));
  await Item.collection.updateOne({ _id: oid(I3) }, { $set: { "soft.triedAt": new Date(Date.now() - 24 * 3600_000) } });
  const f2 = await runFor(I3);
  check("two in a row → hidden + fetch_failed", f2.flagged === 1 && ((x) => x?.status === "hidden" && x.soft?.flagReason === "fetch_failed")(await itemOf(I3)), JSON.stringify(f2));
  // Review 2 (L7): two offers, ONE page fails. The run ends in "try again", but the page that DID load is saved, so
  // the next run pays for one page read only (the one that failed).
  const I7 = idOf(await addToShop(admin.id, shopInput({ productUrl: lego("harp-price-1000"), title: `Harp ${tag}` })));
  created.push(I7);
  await addOffer(admin.id, I7, offerInput({ retailer: "walmart", productUrl: walmart("harp-price-1000", 7), listPriceCents: 1000, seenPriceCents: 1100 }));
  await pageNow(I7, "lego", lego("harp-price-900")); // lower: must NOT move the price while the other page is unknown (M7)
  await pageNow(I7, "walmart", walmart("harp-recheck-fail", 7));
  const p1 = await runFor(I7);
  const h1 = await itemOf(I7);
  const legoAfter = h1?.offers?.find((o) => o.retailer === "lego");
  const walAfter = h1?.offers?.find((o) => o.retailer === "walmart");
  check("one of two pages fails → try again, price unchanged; the page that loaded is SAVED ($9.00, read now), the failed offer is left as it was",
    p1.retry === 1 && p1.lookups === 2 && h1?.priceCents === 1100 && h1.soft?.failCount === 1 && legoAfter?.listPriceCents === 900 && Date.now() - new Date(legoAfter.checkedAt ?? 0).getTime() < 5 * 60_000 && walAfter?.verdict === "ok" && walAfter.listPriceCents === 1000,
    JSON.stringify({ p1, lego: legoAfter, wal: walAfter }));
  await pageNow(I7, "walmart", walmart("harp-price-1000", 7));
  const p2 = await runFor(I7);
  const h2 = await itemOf(I7);
  check("the next run reads ONLY the page that failed (1 page read, not 2) and finishes: highest offer $10.00 + 10% = $11.00, fail count back to 0",
    p2.lookups === 1 && p2.checked === 1 && p2.retry === 0 && h2?.priceCents === 1100 && h2.soft?.failCount === 0 && h2.status === "active", JSON.stringify(p2));
  const keyOf = async (id: string, retailer: string) => (await itemOf(id))?.offers?.find((o) => o.retailer === retailer)?.key ?? "";
  check("an unknown offer key changes nothing", ((r) => !r.ok && r.error === "changed")(await removeOffer(admin.id, I1, { key: "nope", seenPriceCents: 1100 })));
  check("the last offer can't be removed (stop sharing the item instead)", ((r) => !r.ok && r.error === "lastOffer")(await removeOffer(admin.id, I3, { key: await keyOf(I3, "lego"), seenPriceCents: 1100 })));
  const rm = await removeOffer(admin.id, I1, { key: await keyOf(I1, "target"), seenPriceCents: 1100 });
  check("removing an offer recomputes the price from the ones that stay", rm.ok && rm.priceCents === 1100 && (await itemOf(I1))?.offers?.length === 2, JSON.stringify(rm));

  // ── 5. Old one-link items (made before soft prices) ───────────────────────────────────────────────────────────
  const OLD = oid();
  const OLD2 = oid();
  const old = { storeId: oid(houseId), seasonYear: year, inventory: 1000, status: "active", retailer: "lego", stats: { views: 0 }, createdAt: new Date(Date.now() - 30 * DAY_MS), updatedAt: new Date() };
  await Item.collection.insertOne({ _id: OLD, ...old, name: `Old Sled ${tag}`, priceCents: 1100, productUrl: lego("sled-price-1050"), productKey: productKey(lego("sled-price-1050")), favorite: { source: "shop", checkedAt: eightDaysAgo(), listPriceCents: 1000, taxShipCents: 0, bufferBps: 1000, failCount: 0 } });
  // Hand-made worst case: an old public listing that never stored its retail price.
  await Item.collection.insertOne({ _id: OLD2, ...old, name: `Old Bell ${tag}`, priceCents: 1100, productUrl: lego("bell-price-1000"), productKey: productKey(lego("bell-price-1000")), favorite: { source: "request", checkedAt: eightDaysAgo(), failCount: 0 } });
  created.push(String(OLD), String(OLD2));
  check("an old one-link item is listed for the admin as ONE offer (no data script)", ((r) => r?.offers.length === 1 && r.offers[0]?.verdict === "ok" && r.confirmedCents === 1100)((await adminShopItems()).find((x) => x.id === String(OLD))));
  const oldRun = await runPriceChecks(new Date(), { routine: "shop", client, itemIds: [String(OLD)] });
  const od = await itemOf(String(OLD));
  check("…the daily check reads its one page: +5% → $11.55, and it now stores its offer", oldRun.checked === 1 && oldRun.lookups === 1 && oldRun.up === 1 && od?.priceCents === 1155 && od.offers?.length === 1 && od.soft?.confirmedCents === 1100, JSON.stringify(oldRun));
  const old2Run = await runPriceChecks(new Date(), { routine: "shop", client, itemIds: [String(OLD2)] });
  check("an old item whose price parts are unknown fails CLOSED: hidden for the admin, no paid page read, price unchanged", old2Run.flagged === 1 && old2Run.lookups === 0 && ((x) => x?.status === "hidden" && x.priceCents === 1100 && x.soft?.flagReason === "no_valid_offer")(await itemOf(String(OLD2))), JSON.stringify(old2Run));

  // ── 6. A partner store's item is never touched ────────────────────────────────────────────────────────────────
  const pBefore = JSON.stringify(await Item.collection.findOne({ _id: PARTNER }));
  const pRun = await runPriceChecks(new Date(), { routine: "shop", client, itemIds: [String(PARTNER)] });
  const pOne = await checkItemPrice(String(PARTNER), { client });
  check("partner item: the daily job does not pick it, a direct check refuses it, no page is read", pRun.checked === 0 && pRun.lookups === 0 && pOne.lookups === 0 && pOne.outcome !== "price" && pOne.outcome !== "flag", JSON.stringify({ pRun, pOne }));
  check("partner item: offers can't be added, reviews refused", ((r) => !r.ok && r.error === "notFound")(await addOffer(admin.id, String(PARTNER), offerInput({ retailer: "walmart", productUrl: walmart("p-price-1000", 2), listPriceCents: 1000, seenPriceCents: 1000 }))) && ((r) => !r.ok)(await reviewFlaggedPrice(admin.id, String(PARTNER), { decision: "accept", seenPriceCents: 1000, seenPendingCents: 5500 })));
  check("partner item: byte for byte unchanged, no audit row", JSON.stringify(await Item.collection.findOne({ _id: PARTNER })) === pBefore && (await AuditLog.countDocuments({ targetId: trusted({ $in: [PARTNER, String(PARTNER)] }) })) === 0);
  check("partner item: not in the admin's Elf Shop list", !(await adminShopItems()).some((r) => r.id === String(PARTNER)));

  // ── 7. The buffer is the admin's setting ──────────────────────────────────────────────────────────────────────
  check("buffer: below the allowed percent → invalid", ((r) => !r.ok)(await updatePriceBuffer(admin.id, { bps: SOFT_PRICE_BUFFER_MIN_BPS - 1, minCents: 0 })));
  check("buffer: a silly minimum → invalid", ((r) => !r.ok)(await updatePriceBuffer(admin.id, { bps: 1000, minCents: 1_000_000 })));
  await adm.goto(`${adminBase}/settings`);
  const bf = adm.locator('main:visible [data-testid="buffer-form"]');
  await bf.waitFor({ timeout: 60_000 });
  await hydrated(adm);
  await bf.locator('[name="percent"]').fill("15");
  await bf.locator('[name="min"]').fill("2.00");
  await bf.getByRole("button").click();
  await adm.locator("main:visible").getByText("Buffer saved").waitFor({ timeout: 60_000 });
  check("Settings form: buffer saved as 15% with a $2.00 minimum, audited", ((x) => x.bps === 1500 && x.minCents === 200)(await getPriceBuffer()) && !!(await AuditLog.findOne({ action: "settings.update", actorUserId: oid(admin.id), "details.priceBuffer.to.bps": 1500 }).lean()));
  check("saving the buffer re-prices NOTHING by itself", (await itemOf(I1))?.priceCents === 1100);
  const I4 = idOf(await addToShop(admin.id, shopInput({ productUrl: lego("ball-price-1000"), title: `Ball ${tag}` })));
  created.push(I4);
  check("a new $10.00 item: 15% would be $1.50, the $2.00 minimum wins → $12.00", (await itemOf(I4))?.priceCents === 1200);
  const I5 = idOf(await addToShop(admin.id, shopInput({ productUrl: lego("castle-price-4000"), title: `Castle ${tag}`, listPriceCents: 4000 })));
  created.push(I5);
  check("a new $40.00 item: 15% → $46.00", (await itemOf(I5))?.priceCents === 4600);
  await PlatformSettings.collection.updateOne({ key: "platform" }, { $unset: { priceBuffer: "" } });

  // ── 8. The browser forms: add an offer, remove it; the per-item limit; Spanish ────────────────────────────────
  await openShop(I4);
  const row = shopRow(I4);
  await row.locator('details:has([data-testid="offer-add-form"]) > summary').click();
  const of = row.locator('[data-testid="offer-add-form"]');
  await of.locator('[name="retailer"]').selectOption("walmart");
  await of.locator('[name="productUrl"]').fill(walmart("ball-price-1500", 3));
  await of.locator('[name="listPrice"]').fill("15.00");
  await of.locator('[name="sameProduct"]').check();
  await of.locator('[name="inStock"]').check();
  await of.getByRole("button").click();
  await adm.waitForFunction((id) => document.querySelector(`li[data-testid="shop-row"][data-id="${id}"] [data-testid="shop-offers"]`)?.getAttribute("data-count") === "2", I4, { timeout: 60_000 });
  check("browser: adding a Walmart offer at $15.00 re-prices the item to $16.50 (default buffer again)", (await itemOf(I4))?.priceCents === 1650 && (await offerEl(I4, "walmart").getAttribute("data-sets-price")) === "yes");
  await offerEl(I4, "walmart").locator('[data-testid="offer-remove-form"] button').click();
  await adm.waitForFunction((id) => document.querySelector(`li[data-testid="shop-row"][data-id="${id}"] [data-testid="shop-offers"]`)?.getAttribute("data-count") === "1", I4, { timeout: 60_000 });
  check("browser: removing it brings the price back to the offer that stays ($11.00)", (await itemOf(I4))?.priceCents === 1100);
  const more = [
    await addOffer(admin.id, I4, offerInput({ retailer: "walmart", productUrl: walmart("ball-price-1000", 4), listPriceCents: 1000, seenPriceCents: 1100 })),
    await addOffer(admin.id, I4, offerInput({ retailer: "target", productUrl: target("ball-price-1000", 5), listPriceCents: 1000, seenPriceCents: 1100 })),
    await addOffer(admin.id, I4, offerInput({ retailer: "amazon", productUrl: amazon("ball-price-1000"), listPriceCents: 1000, seenPriceCents: 1100 })),
  ];
  const over = await addOffer(admin.id, I4, offerInput({ retailer: "bestbuy", productUrl: `https://www.bestbuy.com/site/ball-${tag}/${digits.slice(0, 7)}.p`, listPriceCents: 1000, seenPriceCents: 1100 }));
  check(`at most ${SOFT_PRICE_MAX_OFFERS} offers per item`, more.every((r) => r.ok) && !over.ok && over.error === "tooMany", JSON.stringify({ more, over }));
  await adm.goto(`${adminBase}/es/shop`);
  await shopRow(I1).waitFor({ timeout: 60_000 });
  const es = await adm.locator("main:visible").innerText();
  check("Spanish /shop: the offers block and the computed price", es.includes("Ofertas de tiendas") && es.includes("Nuestro precio"), es.slice(0, 200));
  check("no page errors in the browser", errors.length === 0, errors.join(" | "));
} catch (e) {
  check("ran to the end", false, e instanceof Error ? e.message.split("\n")[0] : String(e));
} finally {
  await browser.close();
  const itemIds = [...created.filter(Boolean).map((x) => oid(x)), PARTNER];
  const more = (await Item.collection.find({ $or: [{ productKey: { $regex: tag } }, { name: { $regex: tag } }] }).project({ _id: 1 }).toArray()).map((r) => r._id);
  const all = [...itemIds, ...more];
  await Item.collection.deleteMany({ _id: { $in: all } });
  await Store.collection.deleteOne({ _id: partner.insertedId });
  const adminOid = oid(admin.id);
  await AuditLog.collection.deleteMany({ $or: [{ actorUserId: adminOid }, { targetId: { $in: [...all, adminOid].flatMap((x) => [x, String(x)]) } }] });
  if (!houseBefore) await Store.collection.deleteOne({ _id: oid(houseId) });
  await User.collection.deleteOne({ _id: adminOid });
  await restore();
  await mongoose.disconnect();
}
process.exit(report());
