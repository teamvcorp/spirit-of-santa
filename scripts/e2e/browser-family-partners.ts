/**
 * Real-browser E2E (Edge) for the public partners page (owner 2026-11-18, founding-partners "Slice P"):
 * /partners tiles from the Store collection (status badges, logo rules, hidden statuses, order), the admin
 * "mark declined" service, and where a tile leads (/partners/<slug>): sign-up invitation, one kid → that kid's
 * gifts from the store, several kids → "Whose wish list?", no registered kid, store not approved yet.
 *
 *   family dev server (restart after model changes), then:
 *   node --conditions=react-server --env-file=apps/family/.env.local scripts/e2e/browser-family-partners.ts http://localhost:3000
 *
 * Owner 2026-12-26: Spirit of Santa's own Elf Shop (the house store) is ALWAYS the first tile. Section 8 proves:
 * first tile (service + browser, EN + ES), a visitor gets the sign-up invitation, one kid → that kid's gift browser
 * showing ONLY the public Elf Shop gifts (never a private one-child gift, never partner gifts), several kids →
 * "Whose wish list?", the slug is ignored while the Snap a Gift switch is off, and the house store is still NOT in
 * the admin store queue.
 *
 * Needs the season OPEN today. Creates and removes all its own data (*_dev database only). It turns the Snap a Gift
 * switch on and off (PlatformSettings: saved first, put back in `finally`) and creates the house store only if it is
 * missing (then removes it again).
 */
import { randomBytes } from "node:crypto";
import mongooseLib from "mongoose";
import { chromium, type Page } from "playwright-core";
import { AuditLog, connectDb, Family, Item, Kid, PlatformSettings, Store, User } from "@repo/db";
import { hashSecret } from "@repo/auth/password";
import { getSeasonYear } from "@repo/lib/season";
import { blobPublicHost } from "@repo/storage/image-rules";
import { HOUSE_STORE_SLUG } from "@repo/lib/store";
import { declineStoreInvite, inviteStore } from "@repo/stores/admin";
import { ensureHouseStore, getHouseStoreId, partnerStoreFilter } from "@repo/stores/house-store";
import { listPartners, partnerBySlug } from "@repo/stores/partners";
import { listStores, storeStatusCounts, STORES_PAGE_SIZE } from "@repo/stores/queries";
import { makeChecks } from "./lib.ts";

const [base] = process.argv.slice(2);
if (!base) throw new Error("usage: browser-family-partners.ts <familyUrl>");
const { check, report } = makeChecks();
const tag = randomBytes(4).toString("hex");
const PW = `partner pass ${tag}`;
const year = getSeasonYear(new Date());
const oid = () => new mongooseLib.Types.ObjectId();

const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");

// Stores in every status (raw inserts: owners/photos aren't needed here). Names sort A→Z inside each group.
const host = blobPublicHost(process.env.BLOB_STORE_ID);
const logo = (id: mongooseLib.Types.ObjectId) => ({ url: `https://${host}/stores/${id}/123e4567-e89b-42d3-a456-426614174000.webp`, pathname: `stores/${id}/123e4567-e89b-42d3-a456-426614174000.webp` });
const ids = { a: oid(), b: oid(), proc: oid(), unconf: oid(), inv: oid(), dec: oid(), rej: oid(), sus: oid() };
// Self-sign-up owners: one CONFIRMED (listed as Processing), one not confirmed (never listed: review 2026-11-18).
const procOwner = await User.create({ email: `e2e-partner-proc-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(PW), role: "store_owner", status: "active" });
const unconfOwner = await User.create({ email: `e2e-partner-unconf-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(PW), role: "store_owner", status: "pending" });
const decEmail = `e2e-partner-dec-${tag}@spiritofsanta.test`;
const slug = (k: string) => `e2e-p-${k}-${tag}`;
const now = new Date();
const store = (k: keyof typeof ids, name: string, status: string, extra: object = {}) => ({ _id: ids[k], name: `${name} ${tag}`, slug: slug(k), status, createdAt: now, updatedAt: now, ...extra });
await Store.collection.insertMany([
  store("b", "Bbb Bikes", "approved"),
  store("a", "Aaa Toys", "approved", { logo: logo(ids.a) }),
  store("proc", "Ccc Crafts", "pending", { ownerUserId: procOwner._id, logo: logo(ids.proc) }), // logo NOT shown: not approved
  store("unconf", "Cxx Unconfirmed", "pending", { ownerUserId: unconfOwner._id }),
  store("inv", "Ddd Dolls", "invited"),
  store("dec", "Eee Electronics", "invited", { logo: logo(ids.dec), contact: { email: decEmail } }), // declined below, through the admin service
  store("rej", "Fff Rejected", "rejected"),
  store("sus", "Ggg Suspended", "suspended"),
]);
const mkItem = async (storeId: mongooseLib.Types.ObjectId, name: string) => {
  const _id = oid();
  await Item.collection.insertOne({ _id, storeId, seasonYear: year, name: `${name} ${tag}`, description: "A lovely gift.", category: `Toys${tag}`, priceCents: 1500, payoutCents: 1200, inventory: 3, status: "active", stats: { views: 0 }, createdAt: now, updatedAt: now });
  return _id;
};
const itemIds = [await mkItem(ids.a, "Kite"), await mkItem(ids.a, "Puzzle"), await mkItem(ids.b, "Bell")];

// Families: one registered kid (+ one not registered), two registered kids, none registered.
const registered = { status: "registered", registeredAt: now, method: "card" };
const users: mongooseLib.Types.ObjectId[] = [];
const families: mongooseLib.Types.ObjectId[] = [];
// Our own Elf Shop (section 8). The house store is made only if this dev database has none (removed again at the end).
await Store.init(); // ensureHouseStore refuses to run without the "one house store" index
const houseBefore = await getHouseStoreId();
const houseId = new mongooseLib.Types.ObjectId((await ensureHouseStore()).storeId);
const savedSettings = await PlatformSettings.collection.findOne({ key: "platform" });
const switchTo = (on: boolean) => PlatformSettings.collection.updateOne({ key: "platform" }, { $set: { key: "platform", photoGiftsEnabled: on } }, { upsert: true });
const HOUSE_EN = "Spirit of Santa Elf Shop";
/** A house-store item. Price 1 cent: the Kids' favorites section sorts cheapest first, so ours is always on it. */
const mkHouseItem = async (name: string, extra: Record<string, unknown>) => {
  const _id = oid();
  await Item.collection.insertOne({ _id, storeId: houseId, seasonYear: year, name: `${name} ${tag}`, priceCents: 1, inventory: 9999, status: "active", retailer: "lego", productUrl: `https://www.lego.com/en-us/product/e2e-partners-${name.toLowerCase().replace(/ /g, "-")}-${tag}`, stats: { views: 0 }, createdAt: now, updatedAt: now, ...extra });
  return _id;
};
const mkFamily = async (name: string, kids: { firstName: string; registered: boolean }[]) => {
  const user = await User.create({ email: `e2e-partner-${name}-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(PW), role: "parent", status: "active" });
  const family = await Family.create({ ownerUserId: user._id, familyName: `Partner${name}${tag}`, parentPinHash: await hashSecret("8153"), consent: { version: "test", acceptedAt: now } });
  await User.updateOne({ _id: user._id }, { $set: { familyId: family._id } });
  users.push(user._id);
  families.push(family._id);
  const made = [];
  for (const k of kids) made.push(await Kid.create({ familyId: family._id, firstName: k.firstName, birthYear: 2017, displayName: `${k.firstName[0]}.`, ...(k.registered ? { registration: registered } : {}) }));
  return { email: user.email, kids: made.map((k) => String(k._id)) };
};
const one = await mkFamily("one", [{ firstName: "Ivy", registered: true }, { firstName: "Unreg", registered: false }]);
const two = await mkFamily("two", [{ firstName: "Max", registered: true }, { firstName: "Zoe", registered: true }]);
const none = await mkFamily("none", [{ firstName: "Wait", registered: false }]);
users.push(procOwner._id, unconfOwner._id);
// One PUBLIC Elf Shop gift (a Kids' favorite listing) and two PRIVATE one-child photo gifts: Ivy's own and Max's.
const kidOid = (id: string) => new mongooseLib.Types.ObjectId(id);
itemIds.push(
  await mkHouseItem("Elf Drum", { productKey: `e2e-partners-drum-${tag}`, favorite: { source: "shop", checkedAt: now, failCount: 0 } }),
  await mkHouseItem("Secret Own", { privateForKidId: kidOid(one.kids[0]!), photoRequestId: oid() }),
  await mkHouseItem("Secret Other", { privateForKidId: kidOid(two.kids[0]!), photoRequestId: oid() }),
);
const adminUser = await User.create({ email: `e2e-partner-admin-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(PW), role: "admin", status: "active" });
users.push(adminUser._id);

const browser = await chromium.launch({ channel: "msedge", headless: true });
const errors: string[] = [];
const newPage = async () => {
  const p = await (await browser.newContext()).newPage();
  p.on("pageerror", (e) => errors.push(e.message));
  return p;
};
const open = async (p: Page, path: string) => {
  const res = await p.goto(`${base}${path}`);
  await p.locator("main:visible h1, main:visible h2").first().waitFor({ timeout: 60_000 });
  await p.waitForLoadState("networkidle");
  return res?.status() ?? 0;
};
async function signInAs(email: string) {
  const p = await newPage();
  await p.goto(`${base}/signin`);
  await p.waitForFunction(() => [...document.querySelectorAll("main button[type=submit]")].some((b) => b.checkVisibility() && !(b as HTMLButtonElement).disabled), undefined, { timeout: 60_000 });
  await p.fill('[name="email"]', email);
  await p.fill('[name="password"]', PW);
  await p.click("main:visible button[type=submit]");
  await p.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });
  return p;
}
const ours = (p: Page) => p.locator(`main:visible [data-testid="partner"][data-slug$="-${tag}"]`);

try {
  // 1. Admin service: an invited company that said no → declined (audited); a not-invited store can't be.
  const dec = await declineStoreInvite({ id: String(adminUser._id), role: "admin" }, String(ids.dec));
  const decAgain = await declineStoreInvite({ id: String(adminUser._id), role: "admin" }, String(ids.a));
  check("admin marks an invited company declined (audited); an approved store can't be",
    dec.ok && !decAgain.ok && (await Store.findById(ids.dec).lean())?.status === "declined" && !!(await AuditLog.exists({ action: "store.invite_declined", targetId: ids.dec })));
  const reinvite = await inviteStore({ id: String(adminUser._id), role: "admin" }, { storeName: "Eee Again", ownerEmail: decEmail, category: "toys", discountBps: 1000 }, "en");
  check("inviting a declined company again is refused (no duplicate tile)", !reinvite.ok && reinvite.error === "declinedBefore" && (await Store.countDocuments({ "contact.email": decEmail })) === 1);

  // 2. The public page.
  const anon = await newPage();
  check("/partners loads, header links to it", (await open(anon, "/partners")) === 200 && (await anon.locator('header a[href$="/partners"]').count()) > 0);
  const slugs = await ours(anon).evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.slug));
  check("order: approved A→Z, processing, pending, declined; rejected, suspended + UNCONFIRMED sign-up hidden",
    JSON.stringify(slugs) === JSON.stringify([slug("a"), slug("b"), slug("proc"), slug("inv"), slug("dec")]), JSON.stringify(slugs));
  const joinHref = (p: Page) => p.locator('main:visible [data-testid="partners-join"]').getAttribute("href");
  // The store app's own sign-up (pending until an admin approves): STORE_APP_URL, localhost:3001 in dev.
  // eslint-disable-next-line turbo/no-undeclared-env-vars
  const storeOrigin = new URL(process.env.STORE_APP_URL ?? "http://localhost:3001").origin;
  check("'Own a store? Join' links to the store app's sign-up", (await joinHref(anon)) === `${storeOrigin}/register`, (await joinHref(anon)) ?? "none");
  const statusOf = async (k: string) => (await anon.locator(`main:visible [data-slug="${slug(k)}"]`).getAttribute("data-status")) ?? "";
  check("status badges: approved / processing / pending / declined",
    (await statusOf("a")) === "approved" && (await statusOf("proc")) === "processing" && (await statusOf("inv")) === "pending" && (await statusOf("dec")) === "declined");
  const tile = (k: string) => anon.locator(`main:visible [data-slug="${slug(k)}"]`);
  check("store's own logo shown; no logo → the name instead", (await tile("a").locator("img").count()) === 1 && (await tile("b").locator("img").count()) === 0 && (await tile("b").innerText()).includes("Bbb Bikes"));
  check("a not-yet-approved store's logo is NOT shown (name only)", (await tile("proc").locator("img").count()) === 0 && (await tile("proc").innerText()).includes("Ccc Crafts"));
  check("declined: NO logo (even though one is stored), not a link, grumpy face + 'Declined'",
    (await tile("dec").locator("img").count()) === 0 && (await tile("dec").locator("a").count()) === 0 && (await tile("dec").locator("svg").count()) > 0 && (await tile("dec").innerText()).includes("Declined"));
  check("no North Star yet (store-linked gifts come in slice 3)", (await anon.locator('main:visible [data-testid="partner-donor"]').count()) === 0);
  // Streaming pages: notFound() inside Suspense shows the not-found page (status may stay 200, Next.js behaviour).
  const notFoundPage = async (k: string) => {
    await anon.goto(`${base}/partners/${slug(k)}`);
    await anon.locator("main:visible").getByText("Page not found").waitFor({ timeout: 60_000 }).catch(() => undefined);
    const text = await anon.locator("main:visible").innerText();
    return text.includes("Page not found") && !text.includes(tag);
  };
  check("rejected / suspended / declined / unconfirmed: 'Page not found', name never shown", (await notFoundPage("rej")) && (await notFoundPage("sus")) && (await notFoundPage("dec")) && (await notFoundPage("unconf")));

  // 3. A visitor taps a tile → sign up "to see what wonders await".
  await open(anon, "/partners");
  await tile("a").locator("a").click();
  await anon.locator('main:visible [data-testid="partner-signup"]').waitFor({ timeout: 60_000 });
  check("not signed in → sign-up invitation ('wonders await')", (await anon.locator("main:visible").innerText()).includes("what wonders await") && ((await anon.locator('main:visible [data-testid="partner-signup"]').getAttribute("href")) ?? "").endsWith("/register"));

  // 4. Parent with ONE registered kid → straight to that kid's gifts, this store only.
  const p1 = await signInAs(one.email);
  await p1.goto(`${base}/partners/${slug("a")}`);
  await p1.waitForURL((u) => u.pathname.endsWith(`/kids/${one.kids[0]}/gifts`) && u.searchParams.get("store") === slug("a"), { timeout: 60_000 });
  await p1.locator('main:visible [data-testid="store-filter"]').waitFor({ timeout: 60_000 });
  const grid = await p1.locator('main:visible [data-testid="gift-grid"]').innerText();
  check("one registered kid → that kid's gift list, only this store's gifts", grid.includes(`Kite ${tag}`) && grid.includes(`Puzzle ${tag}`) && !grid.includes(`Bell ${tag}`));
  check("the filter says which store, with 'Show all stores'", (await p1.locator('main:visible [data-testid="store-filter"]').innerText()).includes(`Aaa Toys ${tag}`));
  // Search keeps the store filter (hidden field in the GET form).
  await p1.fill('main:visible input[name="q"]', `Kite ${tag}`);
  await p1.locator('main:visible form[role="search"] button[type="submit"]').click();
  await p1.waitForURL((u) => u.searchParams.get("q") === `Kite ${tag}` && u.searchParams.get("store") === slug("a"), { timeout: 60_000 });
  check("searching keeps the store filter", true);
  await p1.locator('main:visible [data-testid="store-filter"] a').click();
  await p1.waitForURL((u) => !u.searchParams.has("store"), { timeout: 60_000 });
  check("'Show all stores' drops the filter", true);
  // A store that isn't approved yet: no gifts to show, says it is getting ready.
  await open(p1, `/partners/${slug("proc")}`);
  check("store not approved yet → 'getting ready', no redirect", (await p1.locator("main:visible").innerText()).includes("getting ready"));
  // An unknown store filter is ignored (all gifts), never an error.
  await open(p1, `/kids/${one.kids[0]}/gifts?store=${slug("rej")}`);
  check("a hidden store's slug in the URL is ignored (no filter shown)", (await p1.locator('main:visible [data-testid="store-filter"]').count()) === 0);

  // 5. Parent with TWO registered kids → "Whose wish list?".
  const p2 = await signInAs(two.email);
  await open(p2, `/partners/${slug("b")}`);
  const choices = await p2.locator('main:visible [data-testid="partner-kids"] a').evaluateAll((as) => as.map((a) => a.getAttribute("href") ?? ""));
  check("several kids → one link per registered kid to their gifts from this store",
    choices.length === 2 && two.kids.every((k) => choices.some((h) => h.endsWith(`/kids/${k}/gifts?store=${slug("b")}`))), JSON.stringify(choices));

  // 6. Parent with no registered kid.
  const p3 = await signInAs(none.email);
  await open(p3, `/partners/${slug("a")}`);
  check("no registered kid → nudge to finish registering", (await p3.locator("main:visible").innerText()).includes("Finish registering"));

  // 7. Spanish.
  const es = await newPage();
  await open(es, "/es/partners");
  check("Spanish page", (await es.locator("main:visible h1").innerText()).includes("Nuestras tiendas") && (await es.locator(`main:visible [data-slug="${slug("dec")}"]`).innerText()).includes("Rechazó"));
  check("Spanish join link goes to the Spanish store sign-up", (await es.locator('main:visible [data-testid="partners-join"]').getAttribute("href")) === `${storeOrigin}/es/register`);

  // 8. Our own Elf Shop (owner 2026-12-26): ALWAYS the first tile, same tile flow, nothing private, not in the admin queue.
  const all = await listPartners();
  check("listPartners: our own Elf Shop is the FIRST entry, exactly once, approved, never a donor",
    all[0]?.slug === HOUSE_STORE_SLUG && all[0].house === true && all[0].status === "approved" && all[0].donor === false && all.filter((p) => p.house || p.slug === HOUSE_STORE_SLUG).length === 1, JSON.stringify(all[0]));
  check("…and the partner tiles after it keep their order (the house tile changes nothing for them)",
    JSON.stringify(all.filter((p) => p.slug.endsWith(`-${tag}`)).map((p) => p.slug)) === JSON.stringify([slug("a"), slug("b"), slug("proc"), slug("inv"), slug("dec")]) && all.slice(1).every((p) => !p.house));
  check("partnerBySlug(house slug) → that tile; a partner slug is still a partner", ((p) => p?.house === true && p.status === "approved" && !p.donor)(await partnerBySlug(HOUSE_STORE_SLUG)) && ((p) => !!p && !p.house)(await partnerBySlug(slug("a"))));
  await open(anon, "/partners");
  const firstTile = anon.locator('main:visible [data-testid="partner"]').first();
  check("browser: the Elf Shop tile is the FIRST tile and the only house tile",
    (await firstTile.getAttribute("data-slug")) === HOUSE_STORE_SLUG && (await firstTile.getAttribute("data-house")) === "yes" && (await anon.locator('main:visible [data-testid="partner"][data-house="yes"]').count()) === 1);
  check("…it shows its name and whose shop it is (no Pending / Declined / Approved badge, no donor star)",
    (await firstTile.innerText()).includes(HOUSE_EN) && (await firstTile.locator('[data-testid="partner-status"]').innerText()).trim() === "Spirit of Santa's own shop" && (await firstTile.locator('[data-testid="partner-donor"]').count()) === 0);
  await firstTile.locator("a").click();
  await anon.locator('main:visible [data-testid="partner-signup"]').waitFor({ timeout: 60_000 });
  const houseInvite = await anon.locator("main:visible").innerText();
  check("a visitor taps the Elf Shop tile → the sign-up invitation, on the existing /partners/<slug> page",
    new URL(anon.url()).pathname.endsWith(`/partners/${HOUSE_STORE_SLUG}`) && houseInvite.includes("what wonders await") && houseInvite.includes(HOUSE_EN));

  // One registered kid → that kid's gift browser, ONLY the public Elf Shop gifts (the Snap a Gift switch is on).
  await switchTo(true);
  await p1.goto(`${base}/partners/${HOUSE_STORE_SLUG}`);
  await p1.waitForURL((u) => u.pathname.endsWith(`/kids/${one.kids[0]}/gifts`) && u.searchParams.get("store") === HOUSE_STORE_SLUG, { timeout: 60_000 });
  await p1.locator('main:visible [data-testid="favorites-grid"]').waitFor({ timeout: 60_000 });
  const elfText = await p1.locator("main:visible").innerText();
  const elfHtml = await p1.content();
  check("one registered kid → that kid's gifts 'from' the Elf Shop: its PUBLIC gift is there, with the 'Gifts from …' line",
    (await p1.locator('main:visible [data-testid="favorites-grid"]').innerText()).includes(`Elf Drum ${tag}`) && (await p1.locator('main:visible [data-testid="store-filter"]').innerText()).includes(`Gifts from the ${HOUSE_EN}`));
  check("…NEVER a private one-child gift (not this child's own, not another child's), anywhere in the page",
    !elfText.includes(`Secret Own ${tag}`) && !elfText.includes(`Secret Other ${tag}`) && !elfHtml.includes(`Secret Own ${tag}`) && !elfHtml.includes(`Secret Other ${tag}`));
  check("…and no partner store's gifts (they are not from this shop)", !elfText.includes(`Kite ${tag}`) && !elfText.includes(`Bell ${tag}`) && (await p1.locator('main:visible [data-testid="gift-count"]').count()) === 0);
  await p1.locator('main:visible [data-testid="store-filter"] a').click();
  await p1.waitForURL((u) => !u.searchParams.has("store"), { timeout: 60_000 });
  check("'Show all stores' drops the Elf Shop filter too", true);
  // Several kids → the same "Whose wish list?" page, links carry the house slug.
  await open(p2, `/partners/${HOUSE_STORE_SLUG}`);
  const houseChoices = await p2.locator('main:visible [data-testid="partner-kids"] a').evaluateAll((as) => as.map((a) => a.getAttribute("href") ?? ""));
  check("several kids → 'Whose wish list?' with one link per kid to the Elf Shop gifts",
    houseChoices.length === 2 && two.kids.every((k) => houseChoices.some((h) => h.endsWith(`/kids/${k}/gifts?store=${HOUSE_STORE_SLUG}`))) && (await p2.locator("main:visible").innerText()).includes(HOUSE_EN), JSON.stringify(houseChoices));
  // Kill switch off = the Elf Shop is closed everywhere: the slug is ignored like an unknown one (all store gifts).
  await switchTo(false);
  await open(p1, `/kids/${one.kids[0]}/gifts?store=${HOUSE_STORE_SLUG}`);
  await p1.locator('main:visible [data-testid="gift-count"]').waitFor({ timeout: 60_000 });
  check("Snap a Gift switched OFF: the Elf Shop slug is ignored (no filter line, no Elf Shop gift, store gifts shown)",
    (await p1.locator('main:visible [data-testid="store-filter"]').count()) === 0 && !(await p1.content()).includes(`Elf Drum ${tag}`) && (await p1.locator('main:visible [data-testid="favorites-grid"]').count()) === 0);
  await switchTo(true);
  // Spanish: our own words, translated (glossary: Elf Shop = "Tienda de los duendes").
  await open(es, "/es/partners");
  const esFirst = es.locator('main:visible [data-testid="partner"]').first();
  check("Spanish: the first tile is the 'Tienda de los duendes de Spirit of Santa'", (await esFirst.getAttribute("data-house")) === "yes" && (await esFirst.innerText()).includes("Tienda de los duendes de Spirit of Santa") && (await esFirst.innerText()).includes("La tienda propia de Spirit of Santa"));
  // Everything else still keeps the house store out: the admin store queue (every page of "approved") and its count.
  const queued: string[] = [];
  for (let page = 0; page < 200; page++) {
    const rows = await listStores("approved", page);
    queued.push(...rows.map((r) => r.id));
    if (rows.length < STORES_PAGE_SIZE) break;
  }
  check("the house store is still NOT in the admin store queue (every page of 'approved'), while our approved partners are",
    !queued.includes(String(houseId)) && queued.includes(String(ids.a)) && queued.includes(String(ids.b)), `${queued.length} rows`);
  check("…and the admin's 'approved' count is partner stores only", (await storeStatusCounts()).approved === (await Store.countDocuments({ status: "approved", ...partnerStoreFilter() })) && (await Store.countDocuments({ status: "approved" })) === (await Store.countDocuments({ status: "approved", ...partnerStoreFilter() })) + 1);
  check("no browser errors", errors.length === 0, errors.slice(0, 3).join(" || "));
} catch (err) {
  report();
  console.error("CRASHED:", err);
  throw err;
} finally {
  await browser.close();
  const storeIds = Object.values(ids);
  await Item.collection.deleteMany({ _id: { $in: itemIds } });
  await Store.collection.deleteMany({ _id: { $in: storeIds } });
  // Put back what section 8 changed: the Snap a Gift switch (the whole settings document, as it was) and the house store.
  await PlatformSettings.collection.deleteOne({ key: "platform" });
  if (savedSettings) await PlatformSettings.collection.insertOne(savedSettings);
  if (!houseBefore) await Store.collection.deleteOne({ _id: houseId, kind: "platform" });
  await Kid.collection.deleteMany({ familyId: { $in: families } });
  await Family.collection.deleteMany({ _id: { $in: families } });
  await AuditLog.collection.deleteMany({ $or: [{ targetId: { $in: storeIds } }, { actorUserId: { $in: users } }] });
  await User.collection.deleteMany({ _id: { $in: users } });
  await mongoose.disconnect();
}
process.exit(report());
