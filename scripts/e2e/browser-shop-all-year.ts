/**
 * Real-browser E2E (Edge): the gift shop can be LOOKED AT all year; adding waits for the season (owner 2026-12-26).
 * Closed week: "Our stores", the gift browser and a gift's page show normally with the add button off; the server
 * refuses a hand-made add; the closed card and the child's page lead to the shop. Jan 1 before the reset: last
 * season's gifts stay on view. Then the season opens and only the ordinary rules decide.
 *
 *   node --conditions=react-server --env-file=apps/family/.env.local \
 *        scripts/e2e/browser-shop-all-year.ts http://localhost:3010 [folder for screenshots]
 *
 * *_dev database only; any date: moves this year's Season document and puts it back, with the settings, in `finally`.
 */
import { randomBytes } from "node:crypto";
import path from "node:path";
import { chromium } from "playwright-core";
import { hashSecret } from "@repo/auth/password";
import { connectDb, Family, Item, Kid, PlatformSettings, RateLimit, Season, User, WishListItem } from "@repo/db";
import { calendarDateIn, getSeasonYear, isoDay } from "@repo/lib/season";
import { DAY_MS } from "@repo/lib/time";
import { ensureHouseStore } from "@repo/stores/house-store";
import { getSeasonState } from "@repo/stores/season";
import { catalogYear, giftDetail, parseGiftQuery } from "@repo/wishlists/catalog";
import { addToList } from "@repo/wishlists/engine";
import { kidsFavorites } from "@repo/wishlists/favorites";
import { makeChecks, noGiftWrap } from "./lib.ts";

const [base, shots] = process.argv.slice(2);
if (!base) throw new Error("usage: browser-shop-all-year.ts <familyUrl> [screenshot folder]");
const { check, report } = makeChecks();
const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
const tag = `y${randomBytes(4).toString("hex")}`;
const PW = `shop pass ${tag}`;
const year = getSeasonYear(new Date());
const inDays = (d: number) => isoDay(calendarDateIn(new Date(Date.now() + d * DAY_MS)));
const setSeason = (freeze: number, close: number) =>
  Season.collection.updateOne({ year }, { $set: { year, freezeDate: inDays(freeze), closeDate: inDays(close), forceFrozen: false } }, { upsert: true });
const restoreGiftWrap = await noGiftWrap();
const savedSeason = await Season.collection.findOne({ year });
const savedSettings = await PlatformSettings.collection.findOne({ key: "platform" });
const problems: string[] = [];
let userId: unknown, famId: unknown, itemId: unknown;
const browser = await chromium.launch({ channel: "msedge" });
try {
  await setSeason(-25, 0);
  await PlatformSettings.collection.updateOne({ key: "platform" }, { $set: { key: "platform", photoGiftsEnabled: true } }, { upsert: true });
  check("setup: the season is closed", (await getSeasonState()).phase === "closed");
  const u = await User.create({ email: `e2e-shop-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(PW), role: "parent", status: "active" });
  userId = u._id;
  const f = await Family.create({ ownerUserId: u._id, familyName: `Shop${tag}`, parentPinHash: await hashSecret("6274"), consent: { version: "test", acceptedAt: new Date() } });
  famId = f._id;
  await User.updateOne({ _id: u._id }, { $set: { familyId: f._id } });
  const parent = { id: String(u._id), familyId: String(f._id) };
  // No Snap a Gift opt-in: the shop must be open to every family, not only to the ones on the early-snap list.
  const kid = await Kid.create({ familyId: f._id, firstName: "Mia", birthYear: 2017, displayName: "M.", itemCap: 5, availableCentipoints: 100_000, registration: { status: "registered", registeredAt: new Date(), method: "card" } });
  const K = String(kid._id);
  const NAME = `Rocket ${tag}`;
  const it = await Item.create({ storeId: (await ensureHouseStore()).storeId, seasonYear: year, name: NAME, nameEs: `Cohete ${tag}`, priceCents: 1500, inventory: 5, status: "active", retailer: "walmart", productKey: `e2e:${tag}`, productUrl: "https://www.walmart.com/ip/1", favorite: { source: "shop", checkedAt: new Date() } });
  itemId = it._id;
  const I = String(it._id);

  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const p = await ctx.newPage();
  p.on("pageerror", (e) => problems.push(e.message));
  p.on("console", (m) => m.type() === "error" && m.text().includes("MISSING_MESSAGE") && problems.push(m.text()));
  const card = () => p.locator('main:visible [data-testid="season-closed"]');
  const addButton = () => p.locator('main:visible form:has(input[name="itemId"]) button[type=submit]');
  const shot = (n: string) => (shots ? p.screenshot({ path: path.join(shots, n), fullPage: true }) : null);

  // 1. A visitor without an account sees the stores.
  await p.goto(`${base}/partners`);
  await p.locator('main:visible [data-testid="partner"]').first().waitFor({ timeout: 90_000 });
  check("closed: 'Our stores' shows the stores to everyone", (await card().count()) === 0);

  await p.goto(`${base}/signin`);
  await p.waitForFunction(() => { const b = document.querySelector<HTMLButtonElement>("main button[type=submit]"); return !!b && !b.disabled; }, undefined, { timeout: 25_000 });
  await p.fill('[name="email"]', u.email);
  await p.fill('[name="password"]', PW);
  await p.click("main:visible button[type=submit]");
  await p.waitForURL((x) => !x.pathname.includes("signin"), { timeout: 25_000 });

  // 2. The closed card leads to the shop.
  await p.goto(`${base}/kids/${K}`);
  await card().waitFor({ timeout: 25_000 });
  await shot("shop-1-closed-card.png");
  await card().locator('[data-testid="closed-shop-link"]').click();
  await p.waitForURL((x) => x.pathname.endsWith("/partners"), { timeout: 25_000 });
  await p.locator('main:visible [data-testid="partner"][data-house="yes"] a').click();
  await p.waitForURL((x) => x.pathname.endsWith(`/kids/${K}/gifts`), { timeout: 25_000 });
  check("closed card → Our stores → Elf Shop → the child's gift shop", true);

  // 3. Look, search, open a gift; no adding.
  await p.goto(`${base}/kids/${K}/gifts?q=${tag}`);
  await p.getByText(NAME).first().waitFor({ timeout: 25_000 });
  const list = await p.locator("main:visible").innerText();
  check("closed: the gift shop shows the gifts and says when they can be added", (await card().count()) === 0 && list.includes("from January 1 to November 30"));
  await shot("shop-2-gifts.png");
  await p.getByText(NAME).first().click();
  await p.locator('main:visible [data-testid="gift-cost"]').waitFor({ timeout: 25_000 });
  check("closed: a gift's page opens, the add button is off and says why", (await addButton().isDisabled()) && (await p.locator("main:visible").innerText()).includes("from January 1 to November 30"));
  await shot("shop-3-gift.png");
  const refused = await addToList(parent, K, I);
  check("closed: the server refuses a hand-made add", !refused.ok && refused.error === "seasonNotOpen" && (await WishListItem.countDocuments({ kidId: K })) === 0, JSON.stringify(refused));

  // 4. Jan 1, before last season's reset has run: last season's gifts stay on view.
  const jan1 = new Date(`${year + 1}-01-01T12:00:00Z`);
  const s = await getSeasonState(jan1);
  if (s.phase === "resetting") {
    const seen = await kidsFavorites(parseGiftQuery({ q: tag }), jan1);
    check("Jan 1 before the reset: the shop still shows last season's gifts", s.year === year + 1 && catalogYear(s) === year && seen.some((g) => g.id === I) && !!(await giftDetail(I, jan1, { favoritesOpen: true })));
    const r = await addToList(parent, K, I, jan1);
    check("…and adding is still refused", !r.ok, JSON.stringify(r));
  } else check("Jan 1 before the reset could be simulated", false, s.phase);

  // 5. Spanish.
  await p.goto(`${base}/es/kids/${K}/gifts/${I}`);
  await p.locator('main:visible [data-testid="gift-cost"]').waitFor({ timeout: 25_000 });
  check("Spanish: same page, same reason", (await p.locator("main:visible").innerText()).includes("del 1 de enero al 30 de noviembre") && (await addButton().isDisabled()));

  // 6. The season opens.
  await setSeason(20, 30);
  check("setup: the season is open", (await getSeasonState()).phase === "open");
  await p.goto(`${base}/en/kids/${K}/gifts/${I}`);
  await p.locator('main:visible [data-testid="gift-cost"]').waitFor({ timeout: 25_000 });
  // This child has no real Christmas Magic, so the ORDINARY rule now answers (real adds: browser-snap-match.ts).
  const openText = await p.locator("main:visible").innerText();
  const openAdd = await addToList(parent, K, I);
  check("open season: the season no longer blocks, the ordinary rules decide", !openText.includes("from January 1 to November 30") && !openAdd.ok && openAdd.error !== "seasonNotOpen", JSON.stringify(openAdd));

  // 7. December: lists are set, the shop stays open to look at from the child's own page.
  await setSeason(-1, 5);
  check("setup: December freeze", (await getSeasonState()).phase === "frozen");
  await p.goto(`${base}/kids/${K}`);
  await p.locator('main:visible [data-testid="browse-gifts"]').click();
  await p.getByText(NAME).first().waitFor({ timeout: 25_000 });
  check("December: 'Look at the gifts' on the child's page opens the shop", true);
  check("no page errors or missing texts", problems.length === 0, problems.join(" | ").slice(0, 300));
} catch (e) {
  check("ran to the end", false, e instanceof Error ? e.message.slice(0, 400) : String(e));
} finally {
  await browser.close();
  await Season.collection.deleteOne({ year });
  if (savedSeason) await Season.collection.insertOne(savedSeason);
  await PlatformSettings.collection.deleteOne({ key: "platform" });
  if (savedSettings) await PlatformSettings.collection.insertOne(savedSettings);
  if (itemId) await Item.collection.deleteOne({ _id: itemId as never });
  if (famId) {
    await WishListItem.collection.deleteMany({ familyId: famId as never });
    await Kid.collection.deleteMany({ familyId: famId as never });
    await Family.collection.deleteOne({ _id: famId as never });
  }
  if (userId) await User.collection.deleteOne({ _id: userId as never });
  await RateLimit.collection.deleteMany({ key: { $regex: tag } });
  await restoreGiftWrap();
  await mongoose.disconnect();
}
process.exit(report());
