/**
 * Real-browser E2E (Edge) for a gift shop of thousands (docs/plans/shop-pages.md, owner 2026-12-26): pages for families and
 * for the admin, gifts without a picture, and the price check before the monthly order. *_dev database only; any date.
 *
 *   family dev server on :3010 and admin on :3002, then:
 *   node --conditions=react-server --env-file=apps/family/.env.local --env-file=apps/admin/.env.local \
 *        scripts/e2e/browser-shop-pages.ts http://localhost:3010 http://localhost:3002 [folder for screenshots]
 */
import { randomBytes } from "node:crypto";
import path from "node:path";
import mongooseLib from "mongoose";
import { chromium } from "playwright-core";
import { hashSecret } from "@repo/auth/password";
import { AuditLog, connectDb, Family, Item, Kid, PlatformSettings, SeasonReset, ShopCandidate, User, WishListItem } from "@repo/db";
import { setShopDetails, setShopPicture } from "@repo/families/elf-shop";
import { runPriceChecks } from "@repo/families/soft-price";
import { blobStoreIds } from "@repo/storage/blob-env";
import { blobPublicHost } from "@repo/storage/image-rules";
import { ensureHouseStore } from "@repo/stores/house-store";
import { getSeasonState } from "@repo/stores/season";
import { HOUSE_STORE_SLUG } from "@repo/lib/store";
import { fakeVisionClient } from "@repo/vision";
import { catalogYear, parseGiftQuery } from "@repo/wishlists/catalog";
import { adminShopPage, kidsFavoritesPage } from "@repo/wishlists/favorites";
import { createMfaAdmin, makeChecks } from "./lib.ts";

const [base, adminBase, shots] = process.argv.slice(2);
if (!base || !adminBase) throw new Error("usage: browser-shop-pages.ts <familyUrl> <adminUrl> [screenshot folder]");
const { check, report } = makeChecks();
const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
const O = mongooseLib.Types.ObjectId;
const tag = `pg${randomBytes(4).toString("hex")}`;
const num = String(10_000_000 + (parseInt(randomBytes(3).toString("hex"), 16) % 80_000_000));
const storeId = new O((await ensureHouseStore()).storeId);
const year = catalogYear(await getSeasonState());
const savedSettings = await PlatformSettings.collection.findOne({ key: "platform" });
const PW = `pages pass ${tag}`;
const problems: string[] = [];
const MANY = 1500;
const day = (iso: string) => new Date(iso);
const doc = (n: number, extra: object = {}) => ({ _id: new O(), storeId, seasonYear: year, name: `${tag} Toy ${String(n).padStart(4, "0")}`, priceCents: 1000 + n, inventory: 5, status: "active", retailer: "kohls", productKey: `kohls:/prd/${num}${n}`, productUrl: `https://www.kohls.com/product/prd-${num}${n}/price-1000.jsp`, favorite: { source: "shop", checkedAt: new Date(), listPriceCents: 1000, taxShipCents: 0 }, createdAt: new Date(), updatedAt: new Date(), ...extra });
const docs = Array.from({ length: MANY }, (_, i) => doc(i + 1));
const wishIds: InstanceType<typeof O>[] = [];
const extraItems: InstanceType<typeof O>[] = [];
let userId: unknown, famId: unknown, resetMade = false;
const admin = await createMfaAdmin(`e2e-pages-${tag}@spiritofsanta.test`);
const browser = await chromium.launch({ channel: "msedge" });
try {
  await PlatformSettings.collection.updateOne({ key: "platform" }, { $set: { key: "platform", photoGiftsEnabled: true } }, { upsert: true });
  await Item.collection.insertMany(docs as never[]);
  const u = await User.create({ email: `e2e-pg-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(PW), role: "parent", status: "active" });
  userId = u._id;
  const f = await Family.create({ ownerUserId: u._id, familyName: `Pages${tag}`, parentPinHash: await hashSecret("6274"), consent: { version: "test", acceptedAt: new Date() } });
  famId = f._id;
  await User.updateOne({ _id: u._id }, { $set: { familyId: f._id } });
  const kid = await Kid.create({ familyId: f._id, firstName: "Mia", birthYear: 2017, displayName: "M.", itemCap: 5, registration: { status: "registered", registeredAt: new Date(), method: "card" } });
  const K = String(kid._id);

  // 1. The query: every gift can be reached, once.
  const pages = Math.ceil(MANY / 24);
  const t0 = Date.now();
  const seen: string[] = [];
  for (const n of [1, 2, pages - 1, pages]) seen.push(...(await kidsFavoritesPage(parseGiftQuery({ q: tag, page: String(n) }))).items.map((g) => g.id));
  const last = await kidsFavoritesPage(parseGiftQuery({ q: tag, page: String(pages) }));
  check(`${MANY} toys: pages follow the price, nothing twice, the last toy is there (${Date.now() - t0} ms for 5 pages)`, last.total === MANY && last.pages === pages && new Set(seen).size === 24 * 3 + (MANY - 24 * (pages - 1)) && last.items.at(-1)?.id === String(docs.at(-1)!._id), JSON.stringify([last.total, last.pages, seen.length]));
  for (const sort of ["price_desc", "name", "most_wished"]) {
    const [a, b] = await Promise.all([1, 2].map((n) => kidsFavoritesPage(parseGiftQuery({ q: tag, sort, page: String(n) }))));
    check(`sort ${sort}: two full, different pages`, a!.items.length === 24 && b!.items.length === 24 && a!.total === MANY && !a!.items.some((x) => b!.items.some((y) => y.id === x.id)));
  }
  // The product whose key sorts last, wished by 6 children: first in "Most wished" (every key must be counted).
  const late = [...docs].sort((x, y) => (x.productKey < y.productKey ? -1 : 1)).at(-1)!;
  for (let i = 0; i < 6; i++) {
    const _id = new O();
    wishIds.push(_id);
    await WishListItem.collection.insertOne({ _id, kidId: new O(), familyId: new O(), itemId: late._id, storeId, seasonYear: year, priceCents: 1000, costCentipoints: 1000, fundedCentipoints: 0, status: "active", familyDeletedAt: null, createdAt: new Date(), updatedAt: new Date() } as never);
  }
  const { wishedByCounts } = await import("@repo/wishlists/wished-by");
  await wishedByCounts(docs.map((d) => d.productKey), year, { fresh: true }); // refreshes the 2-minute cache the sort above filled
  const top = (await kidsFavoritesPage(parseGiftQuery({ q: tag, sort: "most_wished" }))).items[0];
  check("most wished: a gift 6 children want is first, whatever its name", top?.id === String(late._id) && top.wishedBy === 6, JSON.stringify([top?.name, top?.wishedBy]));
  check("past the end: empty, never an error", (await kidsFavoritesPage(parseGiftQuery({ q: tag, page: "999" }))).items.length === 0);

  // 2. The kids' shop in the browser, on a phone.
  const p = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
  const watch = (x: typeof p) => { x.setDefaultTimeout(45_000); x.on("pageerror", (e) => problems.push(e.message)); x.on("console", (m) => m.type() === "error" && /MISSING_MESSAGE|FORMATTING|ydrat|Content Security Policy/.test(m.text()) && problems.push(m.text().slice(0, 300))); };
  watch(p);
  await p.goto(`${base}/signin`);
  await p.waitForFunction(() => { const b = document.querySelector<HTMLButtonElement>("main button[type=submit]"); return !!b && !b.disabled; });
  await p.fill('[name="email"]', u.email);
  await p.fill('[name="password"]', PW);
  await p.click("main:visible button[type=submit]");
  await p.waitForURL((x) => !x.pathname.includes("signin"));
  const grid = p.locator('main:visible [data-testid="favorites-grid"] li');
  const pager = p.locator('main:visible [data-testid="gift-pages"]');
  await p.goto(`${base}/kids/${K}/gifts?q=${tag}`);
  await pager.waitFor();
  check("page 1: 24 toys, how many there are, and the page number", (await grid.count()) === 24 && (await p.locator('main:visible [data-testid="favorites-count"]').innerText()).includes("1,500") && (await pager.innerText()).includes(`Page 1 of ${pages}`) && (await pager.locator('[data-testid="page-prev"]').count()) === 0, await pager.innerText());
  check("no empty 'No gifts' box under the toys", (await p.locator('main:visible [data-testid="gift-count"]').count()) === 0);
  await pager.locator('[data-testid="page-next"]').scrollIntoViewIfNeeded();
  if (shots) await p.screenshot({ path: path.join(shots, "pages-kid.png") });
  await pager.locator('[data-testid="page-next"]').click();
  await p.waitForURL((x) => x.searchParams.get("page") === "2");
  await p.getByText(`${tag} Toy 0025`).waitFor();
  check("Next: the next toys, the search is kept", (await grid.count()) === 24 && new URL(p.url()).searchParams.get("q") === tag);
  await p.goto(`${base}/es/kids/${K}/gifts?q=${tag}&page=900`);
  await pager.waitFor();
  check("a page past the end shows the last page (Spanish)", (await pager.innerText()).includes(`Página ${pages} de ${pages}`) && (await grid.count()) === MANY - 24 * (pages - 1) && (await pager.locator('[data-testid="page-next"]').count()) === 0, await pager.innerText());
  check("no sideways scrolling on a phone", await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await p.goto(`${base}/kids/${K}/gifts?store=${HOUSE_STORE_SLUG}&q=${tag}&page=2`);
  await pager.waitFor();
  check("the Elf Shop's own page has pages too", (await grid.count()) === 24);

  // 3. Admin: pages, search, pictures.
  const [first, second] = [docs[0]!, docs[1]!];
  await ShopCandidate.collection.insertOne({ _id: first.productKey as never, position: 1, status: "added", retailer: "kohls", name: first.name, brand: "", imageUrl: "https://media.kohlsimg.com/is/image/kohls/1", createdAt: new Date(), updatedAt: new Date() });
  const png = { url: `https://${blobPublicHost(blobStoreIds()[0]!)}/items/${String(storeId)}/x.webp`, pathname: `items/${String(storeId)}/x.webp` };
  let fetched = "";
  const deps = { fetchImpl: (async (x: unknown) => ((fetched = String(x)), new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } }))) as never, upload: async () => png as never };
  const give = (id: unknown, imageUrl: string, allowed: unknown = true) => setShopPicture(admin.id, { itemId: String(id), imageUrl, allowed }, deps);
  const err = async (r: ReturnType<typeof give>) => ((x) => (x.ok ? "ok" : x.error))(await r);
  check("pictures: no permission tick, another site, or nothing to use → refused", (await err(give(first._id, "", false))) === "invalid" && (await err(give(first._id, "https://evil.example/a.png"))) === "image" && (await err(give(second._id, ""))) === "noListPicture");
  const before = await adminShopPage({ q: tag, page: 1, noPicture: true });
  check("the list's picture is used and recorded", (await err(give(first._id, ""))) === "ok" && fetched.includes("kohlsimg.com") && (await Item.findById(first._id).lean())?.photo?.url === png.url && (await AuditLog.countDocuments({ action: "shop.picture", targetId: String(first._id) })) === 1);
  const after = await adminShopPage({ q: tag, page: 1, noPicture: true });
  check("…and it leaves the 'no picture' list", before.total === MANY && after.total === MANY - 1 && after.noPicture === before.noPicture - 1, JSON.stringify([before.total, after.total]));

  const a = await (await browser.newContext({ viewport: { width: 1100, height: 900 } })).newPage();
  watch(a);
  await a.goto(`${adminBase}/signin`);
  await a.locator("main:visible button[type=submit]:enabled").waitFor();
  await a.fill('[name="email"]', admin.email);
  await a.fill('[name="password"]', admin.password);
  await a.fill('[name="code"]', await admin.nextCode());
  await a.click("main:visible button[type=submit]");
  await a.waitForURL((x) => !x.pathname.includes("signin"));
  const rows = a.locator('main:visible [data-testid="shop-row"]');
  const nav = a.locator('main:visible [data-testid="shop-pages"]');
  await a.goto(`${adminBase}/shop?q=${tag}`);
  await nav.waitFor();
  check("admin: 25 a page, the count, and a search", (await rows.count()) === 25 && (await a.locator('main:visible [data-testid="shop-count"]').innerText()).includes("1,500") && (await nav.innerText()).includes("Page 1 of 60"), await nav.innerText());
  await nav.locator('[data-testid="shop-next"]').click();
  await a.waitForURL((x) => x.searchParams.get("page") === "2");
  await nav.getByText("Page 2 of 60").waitFor();
  check("admin: next page keeps the search", new URL(a.url()).searchParams.get("q") === tag && (await rows.count()) === 25);
  await a.goto(`${adminBase}/shop?q=${encodeURIComponent(`${tag} Toy 0002`)}`);
  await rows.first().waitFor();
  check("admin: a gift without a picture says so", (await rows.count()) === 1 && (await rows.locator('[data-testid="shop-no-picture"]').count()) === 1);
  await rows.locator('[data-testid="shop-picture-details"] summary').click();
  const own = await (await a.request.get(`${adminBase}/shop?q=${encodeURIComponent(`${tag} Toy 0001`)}`)).text();
  check("admin: pictures come from our own address (the security policy blocks other hosts)", /<img[^>]+src="\/_next\/image/.test(own));
  const form = rows.locator('[data-testid="picture-form"]');
  await form.locator('[name="imageUrl"]').fill("https://evil.example/a.png");
  await form.locator('[name="allowed"]').check();
  await form.locator("button:enabled").click();
  await form.getByText("could not be used").waitFor();
  check("admin: a picture from another site is refused with a clear message", true);
  // Edit the name and the age (owner 2026-12-27).
  const edited = `${tag} Toy 0002 Deluxe`;
  await a.goto(`${adminBase}/shop?q=${encodeURIComponent(`${tag} Toy 0002`)}`);
  await rows.locator('[data-testid="shop-edit-details"] summary').click();
  const details = rows.locator('[data-testid="details-form"]');
  await details.locator('[name="title"]').fill(edited);
  await details.locator('[name="titleEs"]').fill("Juguete de prueba");
  await details.locator('[name="ageGrade"]').selectOption("6_8");
  await details.locator("button:enabled").click();
  await rows.getByText(edited).first().waitFor();
  const after2 = await Item.findById(second._id).lean();
  check("edit: name, Spanish name and age are saved; the price is not touched", after2?.name === edited && after2.nameEs === "Juguete de prueba" && after2.ageGrade === "6_8" && after2.priceCents === second.priceCents && (await AuditLog.countDocuments({ action: "shop.edit", targetId: String(second._id) })) === 1);
  const edit = async (o: object) => ((x) => (x.ok ? "ok" : x.error))(await setShopDetails(admin.id, { itemId: String(second._id), seenName: edited, title: edited, titleEs: "", ageGrade: "unknown", ...o }));
  check("edit: an old page, a blank name or a child's own gift → refused", (await edit({ seenName: second.name })) === "changed" && (await edit({ title: " " })) === "invalid" && (await edit({ itemId: String(new O()) })) === "notFound");
  check("edit: the age and the Spanish name can be taken away again", (await edit({})) === "ok" && ((i) => !i?.ageGrade && !i?.nameEs && i?.name === edited)(await Item.findById(second._id).lean()));
  await a.goto(`${adminBase}/shop?picture=none`);
  await a.locator('main:visible [data-testid="no-picture-count"]').waitFor();
  check("admin: the 'no picture' page lists only gifts without one", (await rows.count()) === 25 && (await rows.locator('[data-testid="shop-no-picture"]').count()) === 25);
  // Wait until React runs (buttons enabled): a screenshot before that hides the caret and causes a false hydration warning.
  await rows.locator('[data-testid="picture-form"] button:enabled').first().waitFor({ state: "attached" });
  await a.locator('main:visible [data-testid="no-picture-count"]').evaluate((e) => e.scrollIntoView());
  if (shots) await a.screenshot({ path: path.join(shots, "pages-admin.png") });

  // 4. Prices are read once a week, only for what we are about to buy.
  if (!(await SeasonReset.collection.findOne({ seasonYear: 2026 }))) {
    resetMade = true;
    const t = day("2027-01-01T08:00:00Z");
    await SeasonReset.collection.insertOne({ seasonYear: 2026, status: "done", kidsReset: 0, centipointsReset: 0, retainedCents: 0, retainedCount: 0, finishedAt: t, createdAt: t, updatedAt: t });
  }
  const old = { checkedAt: day("2027-03-02T08:00:00Z"), confirmedAt: day("2027-03-02T08:00:00Z"), confirmedCents: 1100, failCount: 0 };
  const mk = (n: number, extra: object) => { const d = doc(n, { seasonYear: 2027, name: `${tag}m ${n}`, priceCents: 1100, soft: old, ...extra }); extraItems.push(d._id); return d; };
  const buy = mk(9001, { productUrl: `https://www.kohls.com/product/prd-${num}9001/price-1050.jsp` });
  const notBuying = mk(9002, {});
  const blocked = mk(9003, { retailer: "walmart", productKey: `walmart:/ip/${num}`, productUrl: `https://www.walmart.com/ip/${num}` });
  // A flagged private gift (it stays active) and a gift with an Amazon offer are on the order list too: never read.
  const offer = (retailer: string, url: string, key: string) => ({ retailer, url, key, listPriceCents: 1000, taxShipCents: 0, checkedAt: old.checkedAt, verdict: "ok" });
  const flagged = mk(9004, { soft: { ...old, flagReason: "out_of_stock", flaggedAt: old.checkedAt } });
  const mixed = mk(9005, {});
  Object.assign(mixed, { offers: [offer("kohls", mixed.productUrl, mixed.productKey), offer("amazon", "https://www.amazon.com/dp/B0TESTPAGE", "amazon:B0TESTPAGE")] });
  // One child's private copy of the toy (the shop itself holds each product once).
  const copy = mk(9006, { productKey: buy.productKey, productUrl: buy.productUrl, privateForKidId: new O(), favorite: undefined, offers: [offer("kohls", buy.productUrl, buy.productKey)] });
  const broken = mk(9007, { productUrl: `https://www.kohls.com/product/prd-${num}9007/recheck-fail.jsp` });
  const busy = mk(9008, { productUrl: `https://www.kohls.com/product/prd-${num}9008/recheck-busy.jsp` });
  await Item.collection.insertMany([buy, notBuying, blocked, flagged, mixed, copy, broken, busy] as never[]);
  for (const it of [buy, blocked, flagged, mixed, copy, broken, busy]) {
    const _id = new O();
    wishIds.push(_id);
    await WishListItem.collection.insertOne({ _id, kidId: new O(), familyId: new O(), itemId: it._id, storeId, seasonYear: 2027, priceCents: 1100, costCentipoints: 1100, fundedCentipoints: 1100, status: "locked", lockedAt: day("2027-03-02T08:00:00Z"), fullyFundedAt: day("2027-03-02T08:00:00Z"), familyDeletedAt: null, createdAt: new Date(), updatedAt: new Date() } as never);
  }
  const ids = [buy, notBuying, blocked, flagged, mixed, copy, broken, busy].map((d) => String(d._id));
  const run = (iso: string) => runPriceChecks(day(iso), { client: fakeVisionClient(), itemIds: ids, only: "order", parallel: 5 });
  // A second child's own copy of the same toy, a page that can't be read, and "our AI service is busy".
  const due = await run("2027-03-15T05:00:00Z");
  const now = await Item.findById(buy._id).lean();
  check("weekly: only gifts we are about to buy are read, and the price follows the store", due.checked === 3 && due.lookups === 3 && due.borrowed === 1 && now!.priceCents > 1100 && now!.status === "active", JSON.stringify([due, now?.priceCents]));
  check("a second copy of the same toy costs no second page read", String((await Item.findById(copy._id).lean())?.soft?.checkedAt) === String(now!.soft?.checkedAt));
  check("a store that blocks our reader, and a flagged gift, are left alone", (await Item.findById(blocked._id).lean())?.status === "active" && !(await Item.findById(flagged._id).lean())?.soft?.triedAt);
  const busyNow = await Item.findById(busy._id).lean();
  check("AI service busy: the gift is untouched and nothing counts against it", due.aiBusy === 1 && busyNow!.status === "active" && busyNow!.soft?.failCount === 0 && !busyNow!.soft?.triedAt, JSON.stringify(busyNow?.soft));
  check("an unreadable page: one failed try, not hidden", (await Item.findById(broken._id).lean())?.soft?.failCount === 1 && (await Item.findById(broken._id).lean())?.status === "active");
  const sameNight = await run("2027-03-15T07:00:00Z");
  check("same night again: only the gift the AI service was too busy for", sameNight.checked === 0 && sameNight.aiBusy === 1 && (await Item.findById(broken._id).lean())?.soft?.failCount === 1, JSON.stringify(sameNight));
  // The same morning a child is ready to fund that toy too: the page still fails, but it is the same day.
  const fund = async (iso: string) => {
    await Item.collection.updateOne({ _id: broken._id }, { $set: { "soft.priorityAt": day(iso) } });
    await runPriceChecks(day(iso), { client: fakeVisionClient(), itemIds: ids, only: "funding" });
    return Item.findById(broken._id).lean();
  };
  const morning = await fund("2027-03-15T13:00:00Z");
  check("two failures on one day count as one: the gift is not hidden", morning?.status === "active" && morning.soft?.failCount === 1, JSON.stringify(morning?.soft));
  const nextDay = await fund("2027-03-16T13:00:00Z");
  check("a failure on another day: hidden for the admin", nextDay?.status === "hidden" && nextDay.soft?.flagReason === "fetch_failed", JSON.stringify(nextDay?.soft));
  await Item.collection.deleteMany({ _id: { $in: [busy._id, broken._id] } });
  check("three days later: nothing is due", (await run("2027-03-18T05:00:00Z")).lookups === 0);
  const week = await run("2027-03-22T01:00:00Z");
  check("a week later: read again", week.checked === 2 && week.lookups === 1, JSON.stringify(week));
  check("the money job reads nothing for the order list", (await runPriceChecks(day("2027-04-05T08:00:00Z"), { client: fakeVisionClient(), itemIds: ids, only: "funding" })).lookups === 0);
  const cron = await fetch(`${base}/api/cron/prices`);
  check("the job's address is closed to everyone but Vercel", cron.status === 401);
  check("no page errors, no missing texts", problems.length === 0, problems.join(" | ").slice(0, 600));
} catch (e) {
  check("ran to the end", false, (e instanceof Error ? e.message : String(e)).slice(0, 600));
} finally {
  await browser.close();
  await WishListItem.collection.deleteMany({ _id: { $in: wishIds } });
  await Item.collection.deleteMany({ _id: { $in: [...docs.map((d) => d._id), ...extraItems] } });
  await ShopCandidate.collection.deleteOne({ _id: docs[0]!.productKey as never });
  if (resetMade) await SeasonReset.collection.deleteOne({ seasonYear: 2026 });
  await Kid.deleteMany({ familyId: famId as string });
  await Family.deleteOne({ _id: famId as string });
  for (const id of [userId, admin.id]) if (id) await User.deleteOne({ _id: id as string });
  await PlatformSettings.collection.updateOne({ key: "platform" }, { $set: { photoGiftsEnabled: savedSettings?.photoGiftsEnabled ?? false } });
  await mongoose.disconnect();
}
process.exit(report());
