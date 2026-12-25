/**
 * Real-browser E2E (Edge) for numbered gift refs + warehouse labels (owner 2026-12-15, docs/plans/warehouse-labels.md).
 *
 *   admin dev server on :3002 (restart after model changes); store dev server on :3001; then:
 *   node --conditions=react-server --env-file=apps/admin/.env.local scripts/e2e/browser-warehouse-labels.ts http://localhost:3002 http://localhost:3001
 *
 * Checks:
 *  - gifts get "YY-NNNN" refs the moment they become fully funded (the REAL path: allocateForKid in a transaction);
 *    two gifts of one child funded together get SEQUENTIAL refs; a partner-store gift gets one too;
 *  - /fulfilment/labels: admin only, no-store, the home-address warning (EN + ES), FULL addresses, sorted by state →
 *    family → child → ref, unreadable address then "Address not given yet" LAST; one family.address_view audit row
 *    per family with an address (none for the family without), not repeated on reload;
 *  - /fulfilment shows the numbered ref (in transit), and the retailer note is SoS-<ref>;
 *  - partner store: the daily digest email and the store Orders page show the numbered ref (never the child).
 * Needs the season open or frozen (gifts can be funded). *_dev database only. Removes everything it created; the
 * platform shipping address is restored. Note: the store digest is the real job, so it also stamps other pending
 * dev gifts as "told" (as browser-store-orders.ts does). The season's gift-ref counter only moves forward (by design).
 */
import { randomBytes } from "node:crypto";
import mongooseLib from "mongoose";
import { chromium, type Page } from "playwright-core";
import { AuditLog, connectDb, Family, Item, Kid, PlatformSettings, RateLimit, Store, Transaction, trusted, User, WishListItem, withTransaction } from "@repo/db";
import { hashSecret } from "@repo/auth/password";
import { sealJson } from "@repo/auth/sealed";
import { GIFT_REF_RE } from "@repo/lib/gift-ref";
import { SEASON_TIME_ZONE } from "@repo/lib/season";
import { getSeasonState } from "@repo/stores/season";
import { ensureHouseStore, getHouseStoreId } from "@repo/stores/house-store";
import { ADDRESS_KEY } from "@repo/wishlists/delivery";
import { allocateForKid } from "@repo/wishlists/engine";
import { sendStoreDigests, storeOrders } from "@repo/wishlists/fulfilment";
import { createMfaAdmin, makeChecks, noGiftWrap } from "./lib.ts";

const [adminBase, storeBase] = process.argv.slice(2);
if (!adminBase || !storeBase) throw new Error("usage: browser-warehouse-labels.ts <adminUrl> <storeUrl>");
const { check, report } = makeChecks();
const tag = randomBytes(4).toString("hex");
const oid = () => new mongooseLib.Types.ObjectId();
const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
// Gift wrapping fee off for this run (its amounts are plain prices); put back last in `finally`. See lib.ts.
const restoreGiftWrap = await noGiftWrap();
const season = await getSeasonState();
if (season.phase !== "open" && season.phase !== "frozen") throw new Error(`refusing: gifts can't be funded now (phase ${season.phase})`);
const year = season.year;
await Store.init();
const houseBefore = await getHouseStoreId();
const house = await ensureHouseStore();
const houseId = new mongooseLib.Types.ObjectId(house.storeId);
const savedSettings = await PlatformSettings.collection.findOne({ key: "platform" });

// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────────────────────────
const admin = await createMfaAdmin(`e2e-labels-${tag}@spiritofsanta.test`);
const userIds: unknown[] = [admin.id];
const familyIds: mongooseLib.Types.ObjectId[] = [];
const kidIds: mongooseLib.Types.ObjectId[] = [];
const itemIds: mongooseLib.Types.ObjectId[] = [];
const PW = `labels pass ${tag}`;
const ADDR = (city: string, state: string, zip: string, line1: string) => ({ name: `Parent ${tag}`, line1, line2: "", city, state, zip });

/** A family with one child; `address`: a real one, "unreadable" (sealed for ANOTHER family = can't be opened), or none. */
async function mkFamily(name: string, kid: string, address: ReturnType<typeof ADDR> | "unreadable" | null) {
  const parent = await User.create({ email: `e2e-labels-${name.toLowerCase()}-${tag}@spiritofsanta.test`, passwordHash: "x".repeat(60), role: "parent", status: "active" });
  userIds.push(parent._id);
  const fam = await Family.create({ ownerUserId: parent._id, familyName: `${name}${tag}`, consent: { version: "test", acceptedAt: new Date() } });
  familyIds.push(fam._id);
  await User.updateOne({ _id: parent._id }, { $set: { familyId: fam._id } });
  if (address) {
    const enc = address === "unreadable" ? sealJson(ADDR("Nowhere", "OH", "43004", "1 Lost Rd"), String(oid()), ADDRESS_KEY) : sealJson(address, String(fam._id), ADDRESS_KEY);
    await Family.collection.updateOne({ _id: fam._id }, { $set: { deliveryAddressEnc: enc, deliveryAddressUpdatedAt: new Date() } });
  }
  const k = await Kid.create({ familyId: fam._id, firstName: `${kid}${tag}`, birthYear: 2017, displayName: "K.", availableCentipoints: 0, registration: { status: "registered", registeredAt: new Date(), method: "card" } });
  kidIds.push(k._id);
  return { fam, kid: k };
}
/** An active gift on the child's list (house store unless `storeId` is given). */
async function mkGift(f: { fam: { _id: unknown }; kid: { _id: unknown } }, name: string, storeId = houseId) {
  const itemId = oid();
  await Item.collection.insertOne({ _id: itemId, storeId, seasonYear: year, name: `${name} ${tag}`, priceCents: 1000, inventory: 5, status: "active", createdAt: new Date(), updatedAt: new Date() });
  itemIds.push(itemId);
  const w = await WishListItem.create({ kidId: f.kid._id, familyId: f.fam._id, itemId, storeId, seasonYear: year, costCentipoints: 1000 });
  return String(w._id);
}
/** Give the child exactly enough Christmas Magic and run the REAL allocation (fully funded + ref, one transaction). */
async function fund(f: { kid: { _id: unknown } }, centipoints: number) {
  await Kid.updateOne({ _id: f.kid._id }, { $inc: { availableCentipoints: centipoints } });
  await withTransaction((s) => allocateForKid(String(f.kid._id), s));
}

// Sort order expected on the sheet: AK Brown, AK Zed, TX Adams (2 gifts, by ref), unreadable (Abbot), missing (Aaron).
const zed = await mkFamily("Zed", "Zoe", ADDR("Anchorage", "AK", "99501", `9 Zed Way ${tag}`));
const adams = await mkFamily("Adams", "Al", ADDR("Austin", "TX", "78701", `1 Adams St ${tag}`));
const brown = await mkFamily("Brown", "Bea", ADDR("Juneau", "AK", "99801", `5 Brown Ave ${tag}`));
const abbot = await mkFamily("Abbot", "Abe", "unreadable");
const aaron = await mkFamily("Aaron", "Ari", null);
const gAdams1 = await mkGift(adams, "Kite");
const gAdams2 = await mkGift(adams, "Drum");
const gZed = await mkGift(zed, "Sled");
const gBrown = await mkGift(brown, "Ball");
const gAbbot = await mkGift(abbot, "Yoyo");
const gAaron = await mkGift(aaron, "Bear");
// Partner store (with an owner who can sign in) + a gift for it.
const owner = await User.create({ email: `e2e-labels-shop-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(PW), role: "store_owner", status: "active" });
userIds.push(owner._id);
const shop = await Store.create({ name: `Labels Shop ${tag}`, slug: `e2e-labels-${tag}`, category: "toys", status: "approved", ownerUserId: owner._id, discountBps: 2000, contact: { email: owner.email } });
await User.updateOne({ _id: owner._id }, { $set: { storeId: shop._id } });
const partnerFam = await mkFamily("Partner", "Pia", null);
const gPartner = await mkGift(partnerFam, "Puzzle", shop._id as mongooseLib.Types.ObjectId);
const allGifts = [gAdams1, gAdams2, gZed, gBrown, gAbbot, gAaron, gPartner];

const browser = await chromium.launch({ channel: "msedge", headless: true });
const errors: string[] = [];
const page = await (await browser.newContext()).newPage();
page.on("pageerror", (e) => errors.push(e.message));
const hydrated = (p: Page) =>
  p.waitForFunction(() => {
    const b = [...document.querySelectorAll("main button")].filter((x) => x.checkVisibility());
    return b.length > 0 && b.every((x) => !(x as HTMLButtonElement).disabled);
  }, undefined, { timeout: 60_000 });
const refOf = async (id: string) => (await WishListItem.findById(id).select("ref").lean<{ ref?: string }>())?.ref ?? "";
const num = (ref: string) => Number(ref.split("-")[1]);

try {
  // 1. Funding = the moment a gift becomes an order: it gets its numbered ref in that same transaction.
  await fund(adams, 2000); // both of Al's gifts in ONE allocation
  for (const f of [zed, brown, abbot, aaron, partnerFam]) await fund(f, 1000);
  const refs = Object.fromEntries(await Promise.all(allGifts.map(async (g) => [g, await refOf(g)] as const)));
  const yy = String(year % 100).padStart(2, "0");
  check("every funded gift has a numbered ref of its season (YY-NNNN)", allGifts.every((g) => GIFT_REF_RE.test(refs[g]!) && refs[g]!.startsWith(`${yy}-`)), JSON.stringify(Object.values(refs)));
  check("two gifts funded together get SEQUENTIAL refs", num(refs[gAdams2]!) === num(refs[gAdams1]!) + 1, `${refs[gAdams1]} → ${refs[gAdams2]}`);
  check("all refs different (house + partner share one sequence per Christmas)", new Set(Object.values(refs)).size === allGifts.length);
  const statuses = await WishListItem.find({ _id: trusted({ $in: allGifts }) }).select("status").lean<{ status: string }[]>();
  check("all are fully funded", statuses.every((s) => s.status === "fully_funded"));

  // 2. Partner store: the daily digest email and the Orders page show the numbered ref, never the child.
  await PlatformSettings.collection.updateOne({ key: "platform" }, { $set: { shippingAddress: `Spirit of Santa ${tag}\n100 North Pole Way\nAustin, TX 78701` } }, { upsert: true });
  const printed: string[] = [];
  const orig = { log: console.log, info: console.info };
  console.log = console.info = (...a: unknown[]) => printed.push(a.map(String).join(" "));
  try {
    await sendStoreDigests();
  } finally {
    Object.assign(console, orig);
  }
  const ours = printed.filter((p) => p.includes(`to=${owner.email}`)).join("\n");
  check("store digest email lists the gift with its numbered ref", ours.includes(`Puzzle ${tag}`) && ours.includes(refs[gPartner]!), ours.slice(0, 300));
  check("store digest email never mentions the child", !ours.includes(`Pia${tag}`) && !ours.includes(`Partner${tag}`));
  const list = await storeOrders({ id: String(owner._id), role: "store_owner", storeId: String(shop._id) });
  check("storeOrders list carries the numbered ref", Boolean(list?.setAside.some((r) => r.ref === refs[gPartner])), JSON.stringify(list?.setAside.map((r) => r.ref)));
  await page.goto(`${storeBase}/signin`);
  await hydrated(page);
  await page.fill('[name="email"]', owner.email);
  await page.fill('[name="password"]', PW);
  await page.click("main:visible button[type=submit]");
  await page.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });
  await page.goto(`${storeBase}/dashboard/orders`);
  await page.locator("main:visible [data-ref]").first().waitFor({ timeout: 60_000 });
  const ordersText = await page.locator("main:visible").innerText();
  check("store Orders page shows the numbered ref", ordersText.includes(refs[gPartner]!) && ordersText.includes(`Puzzle ${tag}`), ordersText.slice(0, 300));
  check("store Orders page never shows the child", !ordersText.includes(`Pia${tag}`));

  // 3. House gifts bought online (simulated "Mark bought": shipped + orderedOnline) → they need sort labels.
  const bought = [gAdams1, gAdams2, gZed, gBrown, gAbbot, gAaron];
  await WishListItem.collection.updateMany(
    { _id: { $in: bought.map((g) => new mongooseLib.Types.ObjectId(g)) } },
    { $set: { status: "shipped", shippedAt: new Date(), lockedAt: new Date(), orderedOnline: { at: new Date(), byUserId: new mongooseLib.Types.ObjectId(admin.id), vendor: "lego", vendorOrderRef: `L-${tag}`, actualCostCents: 1000 } } },
  );

  // 4. Labels page: admin only.
  // The static shell streams first (HTTP 200), then the session check inside Suspense redirects to /signin: what
  // matters is that NO label data is ever in the response.
  const anon = await fetch(`${adminBase}/fulfilment/labels`, { redirect: "manual" });
  const anonHtml = await anon.text();
  check("signed-out request never gets labels (redirect to sign-in, no names or addresses)", anonHtml.includes("signin") && !anonHtml.includes(`Adams St ${tag}`) && !anonHtml.includes(`Adams${tag}`) && !anonHtml.includes(refs[gAdams1]!), String(anon.status));
  const anonPage = await (await browser.newContext()).newPage();
  await anonPage.goto(`${adminBase}/fulfilment/labels`);
  await anonPage.waitForURL(/\/signin/, { timeout: 60_000 }).catch(() => {});
  check("signed-out browser lands on sign-in", anonPage.url().includes("/signin"), anonPage.url());
  const adminPage = await (await browser.newContext()).newPage();
  adminPage.on("pageerror", (e) => errors.push(e.message));
  await adminPage.goto(`${adminBase}/signin`);
  await hydrated(adminPage);
  await adminPage.fill('[name="email"]', admin.email);
  await adminPage.fill('[name="password"]', admin.password);
  await adminPage.fill('[name="code"]', await admin.nextCode());
  await adminPage.click("main:visible button[type=submit]");
  await adminPage.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });

  const auditFilter = { action: "family.address_view", actorUserId: new mongooseLib.Types.ObjectId(admin.id) };
  const res = await adminPage.goto(`${adminBase}/fulfilment/labels`);
  await adminPage.locator('main:visible [data-testid="labels"]').waitFor({ timeout: 60_000 });
  const cacheControl = res?.headers()["cache-control"] ?? "";
  check("labels page is no-store (never cached)", cacheControl.includes("no-store"), cacheControl);
  const warning = await adminPage.locator('main:visible [data-testid="labels-warning"]').innerText();
  check("intro warning about home addresses (EN)", warning === "These labels show home addresses: keep printed sheets in the warehouse and shred spares.", warning);
  const checkSend = await adminPage.locator('main:visible [data-testid="labels-check-send"]').innerText();
  check("intro: check the latest address on To send before shipping (EN)", checkSend === "Before shipping, check the address on the To send page: it always has the latest one.", checkSend);
  const fulfilmentHeaders = await Promise.all(["/fulfilment", "/es/fulfilment/labels"].map(async (path) => (await fetch(`${adminBase}${path}`, { redirect: "manual" })).headers.get("cache-control") ?? ""));
  check("fulfilment routes send Cache-Control no-store (EN + ES paths)", fulfilmentHeaders.every((h) => h.includes("no-store")), fulfilmentHeaders.join(" | "));

  const ourRefs = new Set(bought.map((g) => refs[g]!));
  const order = (await adminPage.locator('main:visible [data-testid="labels"] li[data-ref]').evaluateAll((els) => els.map((e) => e.getAttribute("data-ref") ?? ""))).filter((r) => ourRefs.has(r));
  const expected = [refs[gBrown], refs[gZed], refs[gAdams1], refs[gAdams2], refs[gAbbot], refs[gAaron]];
  check("labels sorted: state A–Z (AK Brown, AK Zed, TX Adams ×2 by ref), unreadable, then no address LAST", JSON.stringify(order) === JSON.stringify(expected), `${order.join(",")} vs ${expected.join(",")}`);
  const label = (g: string) => adminPage.locator(`main:visible [data-testid="labels"] li[data-ref="${refs[g]}"]`);
  const adamsText = (await label(gAdams1).innerText()).replace(/\s+/g, " ");
  check("label: numbered ref + SoS- note + family + child + item", adamsText.includes(`${refs[gAdams1]} (SoS-${refs[gAdams1]})`) && adamsText.includes(`Adams${tag} family`) && adamsText.includes(`For Al${tag}`) && adamsText.includes(`Kite ${tag}`), adamsText);
  check("label: FULL delivery address (name, street, city/state/ZIP)", adamsText.includes(`Parent ${tag}`) && adamsText.includes(`1 Adams St ${tag}`) && adamsText.includes("Austin, TX 78701"), adamsText);
  check("label: state on the address block", (await label(gZed).locator("[data-address]").getAttribute("data-state")) === "AK");
  // Review 2026-12-15: gifts wait months, so each address says when the parent saved it (fixture: saved today).
  const asOf = await label(gZed).locator('[data-testid="address-as-of"]').innerText();
  const today = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: SEASON_TIME_ZONE }).format(new Date());
  check("label: 'Address as of <date the parent saved it>'", asOf === `Address as of ${today}`, asOf);
  check("no-address family: 'Address not given yet'", (await label(gAaron).innerText()).includes("Address not given yet"));
  check("unreadable address: 'Address unreadable: ask the parent'", (await label(gAbbot).innerText()).includes("Address unreadable: ask the parent"));
  check("unreadable label shows nothing of the address", !(await label(gAbbot).innerText()).includes("Lost Rd"));
  const labelBox = await label(gAdams1).evaluate((e) => getComputedStyle(e).breakInside);
  check("each label never splits over a page break", labelBox === "avoid", labelBox);

  // Audit: one family.address_view per family WITH an address (incl. unreadable: it was opened), none without.
  const audited = await AuditLog.find({ ...auditFilter, targetId: trusted({ $in: familyIds.map(String) }) }).select("targetId details").lean<{ targetId: string; details?: Record<string, unknown> }[]>();
  const auditedIds = new Set(audited.map((a) => String(a.targetId)));
  check("audit: family.address_view for each family with an address (4)", [zed, adams, brown, abbot].every((f) => auditedIds.has(String(f.fam._id))) && audited.length === 4, String(audited.length));
  check("audit: none for the family without an address", !auditedIds.has(String(aaron.fam._id)));
  check("audit rows hold no address", audited.every((a) => !JSON.stringify(a.details ?? {}).includes(tag)));
  await adminPage.reload();
  await adminPage.locator('main:visible [data-testid="labels"]').waitFor({ timeout: 60_000 });
  check("reload: no repeat audit rows (once per admin, family and day)", (await AuditLog.countDocuments({ ...auditFilter, targetId: trusted({ $in: familyIds.map(String) }) })) === 4);

  // 5. Spanish.
  await adminPage.goto(`${adminBase}/es/fulfilment/labels`);
  await adminPage.locator('main:visible [data-testid="labels"]').waitFor({ timeout: 60_000 });
  const es = await adminPage.locator("main:visible").innerText();
  check("Spanish: warning + missing/unreadable texts", es.includes("Estas etiquetas muestran la dirección de la casa de cada familia") && es.includes("Antes de enviar, revisa la dirección") && es.includes("Dirección guardada el") && es.includes("Todavía no hay dirección de entrega") && es.includes("No se puede leer la dirección"), es.slice(0, 300));

  // 6. /fulfilment shows the numbered ref (in transit) and its note.
  await adminPage.goto(`${adminBase}/fulfilment`);
  await adminPage.locator('main:visible [data-testid="in-transit"]').waitFor({ timeout: 60_000 });
  check("/fulfilment in transit row uses the numbered ref", (await adminPage.locator(`main:visible [data-testid="in-transit"] li[data-ref="${refs[gZed]}"]`).count()) === 1);
  check("no browser errors", errors.length === 0, errors.join(" | "));
} finally {
  await browser.close();
  const wishOids = allGifts.map((g) => new mongooseLib.Types.ObjectId(g));
  await Promise.all([
    WishListItem.collection.deleteMany({ _id: { $in: wishOids } }),
    Transaction.collection.deleteMany({ kidId: { $in: kidIds } }), // raw: the model refuses deletes (append-only)
    AuditLog.collection.deleteMany({ $or: [{ targetId: { $in: [...allGifts, ...familyIds.map(String)] } }, { actorUserId: new mongooseLib.Types.ObjectId(admin.id) }] }),
    Item.collection.deleteMany({ _id: { $in: itemIds } }),
    Kid.collection.deleteMany({ _id: { $in: kidIds } }),
    Family.collection.deleteMany({ _id: { $in: familyIds } }),
    Store.collection.deleteOne({ _id: shop._id }),
    RateLimit.collection.deleteMany({ key: { $regex: `^address-view-audit:${admin.id}:` } }),
    User.collection.deleteMany({ _id: { $in: userIds.map((u) => new mongooseLib.Types.ObjectId(String(u))) } }),
  ]);
  if (savedSettings) await PlatformSettings.collection.replaceOne({ key: "platform" }, savedSettings);
  else await PlatformSettings.collection.deleteOne({ key: "platform" });
  if (!houseBefore) await Store.collection.deleteOne({ _id: houseId });
  await restoreGiftWrap();
  await mongoose.disconnect();
}
process.exitCode = report();
