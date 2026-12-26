/**
 * Real-browser E2E (Edge) for Snap a Gift step 3, a LINK to the present's page (docs/plans/snap-simple.md): the child
 * pastes it → the parent says yes or no behind the PIN → the elves can buy it with one confirm. No AI, no outside call.
 *
 *   node --conditions=react-server --env-file=apps/family/.env.local --env-file=apps/admin/.env.local \
 *        scripts/e2e/browser-snap-link.ts http://localhost:3010 [folder for phone screenshots]
 *
 * *_dev database only; runs on any date: opens this year's Season document and puts it, the platform settings and the
 * daily counters back in `finally`. Removes everything it created.
 */
import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { chromium } from "playwright-core";
import { hashSecret } from "@repo/auth/password";
import { AuditLog, connectDb, Family, Item, Kid, Lock, PageRequest, PhotoGiftRequest, PlatformSettings, RateLimit, Season, User, WishListItem } from "@repo/db";
import { addToShop } from "@repo/families/elf-shop";
import { decidePageRequest, parentPageRequests, submitPageRequest } from "@repo/families/page-requests";
import { adminPhotoGiftQueue, buyFromStore } from "@repo/families/photo-gift-admin";
import { kidSnapTiles, setSnapOptIn, submitSnap } from "@repo/families/photo-gifts";
import { pageRequestsLock } from "@repo/lib/page-requests";
import { PHOTO_GIFTS_CONSENT_VERSION } from "@repo/lib/photo-gifts";
import { calendarDateIn, getSeasonYear, isoDay } from "@repo/lib/season";
import { DAY_MS } from "@repo/lib/time";
import { ensureHouseStore } from "@repo/stores/house-store";
import { getSeasonState } from "@repo/stores/season";
import { makeChecks, mkUpc, noGiftWrap } from "./lib.ts";

const [base, shots] = process.argv.slice(2);
if (!base) throw new Error("usage: browser-snap-link.ts <familyUrl> [screenshot folder]");
const { check, report } = makeChecks();
const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
const tag = `l${randomBytes(4).toString("hex")}`;
const PW = `link pass ${tag}`;
const PIN = "6274";
const year = getSeasonYear(new Date());
const inDays = (d: number) => isoDay(calendarDateIn(new Date(Date.now() + d * DAY_MS)));
const oid = (s?: string) => new mongoose.Types.ObjectId(s);
const LIMITS = { key: { $regex: "^(page:|snap:)" } };
const restoreGiftWrap = await noGiftWrap();
const savedSeason = await Season.collection.findOne({ year });
const savedSettings = await PlatformSettings.collection.findOne({ key: "platform" });
const savedLimits = await RateLimit.collection.find(LIMITS).toArray();
const switchTo = (on: boolean) => PlatformSettings.collection.updateOne({ key: "platform" }, { $set: { key: "platform", photoGiftsEnabled: on } }, { upsert: true });
const openSeason = () => Season.collection.updateOne({ year }, { $set: { year, freezeDate: inDays(20), closeDate: inDays(30), forceFrozen: false } }, { upsert: true });
const closeSeason = () => Season.collection.updateOne({ year }, { $set: { year, freezeDate: inDays(-25), closeDate: inDays(0), forceFrozen: false } }, { upsert: true });
const adminId = String(oid());
const users: unknown[] = [];
const fams: string[] = [];
const problems: string[] = [];
const ip = "203.0.113.77"; // TEST-NET-3
const browser = await chromium.launch({ channel: "msedge" });
try {
  await openSeason();
  await switchTo(true);
  await RateLimit.collection.deleteMany(LIMITS);
  check("setup: the season is open", (await getSeasonState()).phase === "open");
  await ensureHouseStore();
  const mkFamily = async (n: string) => {
    const u = await User.create({ email: `e2e-link-${n}-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(PW), role: "parent", status: "active" });
    users.push(u._id);
    const f = await Family.create({ ownerUserId: u._id, familyName: `Link${n}${tag}`, parentPinHash: await hashSecret(PIN), consent: { version: "test", acceptedAt: new Date() } });
    fams.push(String(f._id));
    await User.updateOne({ _id: u._id }, { $set: { familyId: f._id } });
    return { id: String(u._id), familyId: String(f._id), email: u.email };
  };
  const A = await mkFamily("A");
  const B = await mkFamily("B");
  const mkKid = async (p: typeof A, firstName: string, extra: Record<string, unknown> = {}) =>
    String((await Kid.create({ familyId: p.familyId, firstName, birthYear: 2017, displayName: `${firstName[0]}.`, itemCap: 5, registration: { status: "registered", registeredAt: new Date(), method: "card" }, photoGifts: { enabledAt: new Date(), consentVersion: PHOTO_GIFTS_CONSENT_VERSION, byUserId: p.id }, ...extra }))._id);
  const K = await mkKid(A, "Mia");
  const K2 = await mkKid(A, "Leo");
  const Z = await mkKid(B, "Zoe");
  const send = (p: typeof A, kidId: string, url: string, over: Record<string, unknown> = {}, opts: Partial<Parameters<typeof submitPageRequest>[2]> = {}) =>
    submitPageRequest(p, { kidId, clientRequestId: randomUUID(), url, ...over }, { ip, source: "paste", ...opts });
  const waiting = (kidId: string) => PageRequest.find({ kidId, status: "waiting" }).sort({ createdAt: 1 }).lean();
  const elves = (kidId: string) => PhotoGiftRequest.find({ kidId }).select("+search").sort({ createdAt: 1 }).lean();

  // ── Browser: the child pastes, the parent answers ──
  const p = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
  p.on("console", (m) => m.type() === "error" && m.text().includes("MISSING_MESSAGE") && problems.push(m.text()));
  p.on("pageerror", (e) => problems.push(e.message));
  const tid = (id: string) => `main:visible [data-testid="${id}"]`;
  await p.goto(`${base}/signin`);
  await p.locator("main:visible button[type=submit]:enabled").first().waitFor({ timeout: 60_000 });
  await p.fill('[name="email"]', A.email);
  await p.fill('[name="password"]', PW);
  await p.click("main:visible button[type=submit]");
  await p.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });
  await p.goto(`${base}/kids/${K}/snap`);
  await p.locator(`${tid("snap-link-form")} button:enabled`).waitFor({ timeout: 60_000 });
  if (shots) await p.screenshot({ path: path.join(shots, "link-1-child.png"), fullPage: true });
  check("phone: the snap page doesn't scroll sideways", await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  const paste = async (url: string, title = "") => {
    const before = (await p.locator(tid("snap-form")).getAttribute("data-nonce")) ?? "";
    await p.fill('main:visible [name="url"]', url);
    await p.fill('main:visible [name="title"]', title);
    await p.click(`${tid("snap-link-form")} button[type=submit]`);
    await p.waitForFunction((b) => (document.querySelector('main [data-testid="snap-form"]')?.getAttribute("data-nonce") ?? "") !== b, before, { timeout: 60_000 });
  };
  const LEGO = `https://www.lego.com/en-us/product/space-robot-${tag}`;
  await paste(`Look what I found: ${LEGO}?icmp=my-name#top`);
  await p.locator(tid("snap-sent")).waitFor({ timeout: 60_000 });
  check("the child is told a grown-up needs to say yes first", (await p.locator(tid("snap-sent")).innerText()).includes("A grown-up needs to say yes first"));
  const [r1] = await waiting(K);
  check("saved for the parent only: cleaned link, a guessed name, this season; nothing for the elves", r1?.page.url === LEGO && (r1.page.title ?? "").startsWith("Space Robot") && r1.seasonYear === year && r1.source === "paste" && (await elves(K)).length === 0, JSON.stringify(r1?.page));
  const audit = JSON.stringify(await AuditLog.find({ targetId: String(r1?._id) }).lean());
  check("audited without the link or the name", audit.includes("page_request.submit") && !audit.includes("lego.com") && !audit.includes("Robot"));
  await paste(LEGO);
  check("the same link again: 'already on its way', one request", (await p.locator(tid("snap-sent")).getAttribute("data-match")) === "listed" && (await waiting(K)).length === 1);
  await paste("http://192.168.0.1/admin");
  check("an address inside a home network is refused with advice", (await p.locator(tid("snap-error")).getAttribute("data-error")) === "badLink" && (await waiting(K)).length === 1);
  await p.goto(`${base}/kids/${K}`);
  await p.locator(tid("snap-tile")).first().waitFor({ timeout: 60_000 });
  check("the child's list: 'A grown-up needs to say yes', no page words", (await p.locator(tid("snap-tile")).getAttribute("data-kind")) === "grownUp" && !(await p.content()).includes("Space Robot"));

  await p.goto(`${base}/parent/pin?next=/parent`);
  await p.locator("main:visible button[type=submit]:enabled").first().waitFor({ timeout: 60_000 });
  await p.fill('[name="pin"]', PIN);
  await p.click("main:visible button[type=submit]");
  const row = p.locator(tid("snap-link-row"));
  await row.first().waitFor({ timeout: 60_000 });
  const a = row.first().locator("a");
  check("parent sees who, which shop and a link that tells the shop nothing", (await row.first().innerText()).includes("Mia found this on www.lego.com") && (await a.getAttribute("href")) === LEGO && ((await a.getAttribute("rel")) ?? "").includes("noreferrer"));
  if (shots) await p.locator(tid("snap-links")).screenshot({ path: path.join(shots, "link-2-parent.png") });
  await row.first().locator('[data-testid="snap-link-yes"]:enabled').waitFor({ timeout: 60_000 });
  await row.first().locator('[name="title"]').fill("  ");
  await row.first().locator('[data-testid="snap-link-yes"]').click();
  await row.first().getByText("Please type what the present is.").waitFor({ timeout: 60_000 });
  check("yes without a name: asked for one, still waiting", (await waiting(K)).length === 1);
  await row.first().locator('[name="title"]').fill("LEGO Space Robot");
  await row.first().locator('[data-testid="snap-link-yes"]').click();
  await row.first().waitFor({ state: "detached", timeout: 60_000 });
  const [e1] = await elves(K);
  check("yes: the elves get the parent's words, the page and the ready-made store choice", e1?.status === "pending_admin" && e1.ai?.productName === "LEGO Space Robot" && e1.page?.url === LEGO && e1.search?.outcome === "ok" && e1.search.candidates?.length === 1 && e1.search.candidates[0]!.retailer === "lego", JSON.stringify([e1?.ai, e1?.page, e1?.search]));
  check("the link request is closed, linked to the new one, with a deletion date", ((x) => x?.status === "approved" && String(x.photoGiftRequestId) === String(e1?._id) && !!x.purgeAt)(await PageRequest.findById(r1!._id).lean()));

  // ── The admin buys it with one confirm (no search, no AI) ──
  const q = (await adminPhotoGiftQueue()).rows.find((x) => x.id === String(e1?._id));
  check("admin queue: our own store, ready to confirm", q?.page?.ours === true && q.search.state === "done" && q.search.candidates.length === 1);
  const bought = await buyFromStore(adminId, String(e1!._id), { url: LEGO, listPriceCents: 2000, taxShipCents: 0, checked: true });
  const after = await PhotoGiftRequest.findById(e1!._id).lean();
  check("one confirm prices it from the parent-approved link", bought.ok && after?.listing?.displayName === "LEGO Space Robot" && after.status !== "pending_admin", JSON.stringify([bought, after?.status]));

  // ── Service rules ──
  const shop = await addToShop(adminId, { retailer: "lego", taxShipCents: 0, imageUrl: "", notBlocked: true, inStock: true, recallCheckedOn: isoDay(calendarDateIn(new Date())), ageGrade: "6_8", productUrl: `https://www.lego.com/en-us/product/shop-toy-${tag}`, title: `Shop Toy ${tag}`, titleEs: `Juguete ${tag}`, listPriceCents: 900 });
  const inShop = await send(A, K2, `https://www.lego.com/en-us/product/shop-toy-${tag}?utm=1`);
  check("a toy we already have: the child is sent to it, nothing saved", shop.ok && inShop.ok && inShop.kind === "inShop" && inShop.itemId === shop.itemId && inShop.name === `Shop Toy ${tag}` && (await waiting(K2)).length === 0, JSON.stringify([shop, inShop]));
  await p.goto(`${base}/es/kids/${K2}/snap`);
  await p.locator(`${tid("snap-link-form")} button:enabled`).waitFor({ timeout: 60_000 });
  await paste(`https://www.lego.com/en-us/product/shop-toy-${tag}`);
  await p.click(tid("snap-match-link"));
  await p.waitForURL((u) => u.pathname.endsWith(`/kids/${K2}/gifts/${shop.ok ? shop.itemId : ""}`), { timeout: 60_000 });
  await p.locator(tid("gift-cost")).waitFor({ timeout: 60_000 });
  check("…in the browser too (Spanish): the link opens the toy's own page", (await p.locator("main:visible").innerText()).includes(`Juguete ${tag}`));

  const other = await send(B, K, "https://tinytoys.shop/p/a-b");
  const extra = await send(A, K2, "https://tinytoys.shop/p/a-b", { hacker: "x" });
  const notLinked = await send(A, K2, "https://tinytoys.shop/p/a-b", {}, { source: "extension", kidIds: [K] });
  check("another family's child, an unknown field, a child this browser isn't linked for: refused", !other.ok && other.error === "notFound" && !extra.ok && extra.error === "badLink" && !notLinked.ok && notLinked.error === "notFound" && (await waiting(K2)).length === 0);
  const same = randomUUID();
  const upc = await mkUpc();
  const twice = await Promise.all([1, 2].map(() => send(A, K2, "https://tinytoys.shop/p/red-kite", { clientRequestId: same, price: "$12.50", barcode: upc })));
  check("the same tap sent twice at once: one request", twice.every((r) => r.ok) && (await waiting(K2)).length === 1 && (await waiting(K2))[0]!.page.priceCents === 1250 && (await waiting(K2))[0]!.page.upc === upc, JSON.stringify(twice));
  const sameUpc = await send(A, K2, "https://another.shop/kite", { barcode: upc });
  check("another shop's page with the same barcode: already on its way", sameUpc.ok && sameUpc.kind === "listed");
  for (const n of [2, 3, 4, 5]) await send(A, K2, `https://tinytoys.shop/p/toy-number-${"x".repeat(n)}`);
  const sixth = await send(A, K2, "https://tinytoys.shop/p/one-more");
  check("5 may wait at once; the 6th is refused", (await waiting(K2)).length === 5 && !sixth.ok && sixth.error === "tooManyWaiting", JSON.stringify(sixth));

  const list = (await parentPageRequests(A)).filter((x) => x.kidName === "Leo");
  const [w1, w2, w3, w4] = list as [(typeof list)[0], (typeof list)[0], (typeof list)[0], (typeof list)[0]];
  check("another family sees and decides nothing", (await parentPageRequests(B)).length === 0 && ((r) => !r.ok && r.error === "notFound")(await decidePageRequest(B, w1.id, { yes: true, title: "X" })));
  const both = await Promise.all([decidePageRequest(A, w1.id, { yes: true, title: "Red kite" }), decidePageRequest(A, w1.id, { yes: true, title: "Red kite" })]);
  check("two yeses at once: one request for the elves", both.filter((r) => r.ok).length === 1 && both.some((r) => !r.ok && r.error === "changed") && (await elves(K2)).length === 1, JSON.stringify(both));
  const [kite] = await elves(K2);
  check("a shop we don't buy from: link and price kept as a hint, no ready-made store", kite?.page?.priceCents === 1250 && !kite.search?.candidates?.length && kite.ai?.upc === upc);
  check("no: closed, nothing for the elves", (await decidePageRequest(A, w2.id, { yes: false, title: "" })).ok && (await PageRequest.findById(w2.id).lean())?.status === "declined" && (await elves(K2)).length === 1);
  check("a second yes fits (2 may be checked at once), a third waits", (await decidePageRequest(A, w3.id, { yes: true, title: "Two" })).ok && ((r) => !r.ok && r.error === "tooMany")(await decidePageRequest(A, w4.id, { yes: true, title: "Three" })) && (await waiting(K2)).length === 2);
  await Kid.updateOne({ _id: K2 }, { $set: { itemCap: 1 } });
  await PhotoGiftRequest.updateOne({ _id: String((await elves(K2))[1]!._id) }, { $set: { status: "cancelled" } }); // 1 waiting, room for 1
  check("a full list: yes is refused and the link keeps waiting", ((r) => !r.ok && r.error === "full")(await decidePageRequest(A, w4.id, { yes: true, title: "Three" })) && (await waiting(K2)).length === 2);
  await Kid.updateOne({ _id: K2 }, { $set: { itemCap: 5 } });
  // Never the same toy twice: scanned while its link waits, and a link whose toy is already with the elves.
  const waitUpc = await mkUpc();
  await PageRequest.collection.updateOne({ _id: oid(w4.id) }, { $set: { "page.upc": waitUpc } });
  const scan = await submitSnap(A, K2, waitUpc, { ip, lookup: async () => ({ kind: "not_found" }) });
  check("scanning a toy whose link waits for the parent: already on its way", scan.ok && scan.match?.kind === "listed", JSON.stringify(scan));
  await PageRequest.collection.updateOne({ _id: oid(w4.id) }, { $set: { "page.upc": upc } });
  check("yes to a toy the elves already have: refused, no second request", ((r) => !r.ok && r.error === "already")(await decidePageRequest(A, w4.id, { yes: true, title: "Kite" })) && (await PhotoGiftRequest.countDocuments({ kidId: K2, "ai.upc": upc })) === 1);
  await RateLimit.collection.deleteMany(LIMITS); // 10 links a day per child: this test sends more
  const thing = [await send(A, K2, "https://odd.shop/view.php?thing=12"), await send(A, K2, "https://odd.shop/view.php?thing=13")];
  check("two pages we can't tell apart are two requests, not 'already asked'", thing.every((r) => r.ok && r.kind === "sent"), JSON.stringify(thing));
  check("a search page is refused", ((r) => !r.ok && r.error === "badLink")(await send(A, K2, "https://www.walmart.com/search?q=lego")));
  await Kid.updateOne({ _id: K2 }, { $set: { "photoGifts.consentVersion": "snap-older" } });
  check("consent to older words: no sending, no yes", ((r) => !r.ok && r.error === "off")(await send(A, K2, "https://tinytoys.shop/p/x-y")) && ((r) => !r.ok && r.error === "off")(await decidePageRequest(A, w4.id, { yes: true, title: "Three" })));
  check("turning it off cancels the waiting links too", (await setSnapOptIn(A, K2, false)).ok && (await waiting(K2)).length === 0 && (await PageRequest.find({ kidId: K2, status: "cancelled" }).lean()).filter((x) => x.purgeAt).length === 4);
  await switchTo(false);
  check("switch off: refused", ((r) => !r.ok && r.error === "off")(await send(B, Z, "https://tinytoys.shop/p/x-y")));
  await switchTo(true);

  // ── The closed week: for next Christmas, and a toy we have is asked for like any other ──
  await closeSeason();
  const early = await send(B, Z, `https://www.lego.com/en-us/product/shop-toy-${tag}`);
  const [z1] = await waiting(Z);
  check("closed week: saved for NEXT Christmas", early.ok && early.kind === "sent" && z1?.seasonYear === year + 1, JSON.stringify(early));
  check("…the child sees the waiting tile, the parent can say yes now", (await kidSnapTiles(B, Z)).some((t) => t.kind === "grownUp") && (await decidePageRequest(B, String(z1!._id), { yes: true, title: "Shop toy" })).ok && (await elves(Z))[0]?.seasonYear === year + 1);
  check("no missing texts and no script errors", problems.length === 0, problems.join(" | ").slice(0, 300));
} catch (e) {
  check("ran to the end", false, e instanceof Error ? e.message.split("\n").slice(0, 3).join(" ") : String(e));
} finally {
  await browser.close();
  await Season.collection.deleteOne({ year });
  if (savedSeason) await Season.collection.insertOne(savedSeason);
  await PlatformSettings.collection.deleteOne({ key: "platform" });
  if (savedSettings) await PlatformSettings.collection.insertOne(savedSettings);
  await RateLimit.collection.deleteMany(LIMITS);
  if (savedLimits.length) await RateLimit.collection.insertMany(savedLimits);
  for (const f of fams) {
    const familyId = oid(f);
    const kidIds = (await Kid.collection.find({ familyId }).project({ _id: 1 }).toArray()).map((k) => k._id);
    await Item.collection.deleteMany({ privateForKidId: { $in: kidIds } });
    for (const m of [WishListItem, PageRequest, PhotoGiftRequest, Kid]) await m.collection.deleteMany({ familyId });
    await Family.collection.deleteOne({ _id: familyId });
    await Lock.collection.deleteOne({ _id: pageRequestsLock(f) as never });
  }
  await Item.collection.deleteMany({ privateForKidId: null, productUrl: { $regex: tag } }); // the listings this run made
  for (const u of users) await User.collection.deleteOne({ _id: u as never });
  await restoreGiftWrap();
  await mongoose.disconnect();
}
process.exitCode = report();
