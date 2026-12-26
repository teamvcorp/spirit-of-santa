/**
 * E2E LEAK TEST for Snap a Gift S1 (docs/plans/photo-gifts.md): the HOUSE store ("Spirit of Santa Elf Shop",
 * Store.kind "platform") and a child's PRIVATE item never show where partner stores are listed or paid.
 *
 * Seeds (in the *_dev database): the house store (only if missing; ensureHouseStore, the same code as the seed
 * script), one PUBLIC and one PRIVATE house item, one partner store + item (positive control), two families.
 * Checks, in a real browser AND at service level:
 *   - /partners: the house store is the FIRST tile (owner 2026-12-26, its own query); /partners/<house slug> invites
 *     a visitor to sign up. (Until 2026-12-26 both showed no house store.)
 *   - Gift browser/search/categories (another child, AND the private item's own child): no house items; the
 *     ?store=<house slug> shows ONLY public Kids' favorites listings while the Snap a Gift switch is on (never a
 *     private item, never a house item without a listing) and is ignored while it is off. The partner item IS there
 *     in the other grids (so "absent" means something).
 *   - Private item's gift page: "not found" for another child, opens for its own child; never via the surprise page.
 *   - Ordinary add (kid + surprise) refuses house/private items (only when the season is open; skipped otherwise);
 *     the own child's plain add of its private item is refused too (S2 review: photo gifts only via the gated
 *     addPhotoGift), at service level AND by pressing "Add" on the gift page (the real addGiftAction).
 *   - Admin: store queue (every page) + tab count exclude it; its store page is "not found"; approve/suspend/discount/
 *     payout/gift link all answer notFound; dashboard "Approved stores" tile = partner stores only.
 *   - Payouts: a RECEIVED house gift changes neither seasonMoney nor owedByStore; digests filter skips it.
 *   - Engagement: opening the private item counts no store view.
 *
 *   family dev server on :3010 (port 3000 is another project) + admin :3002, restarted after the model change:
 *   node --conditions=react-server --env-file=apps/family/.env.local --env-file=apps/admin/.env.local \
 *        scripts/e2e/browser-house-store.ts http://localhost:3010 http://localhost:3002
 * *_dev database only. Removes everything it created (the house store too, unless it existed before the run).
 */
import { randomBytes } from "node:crypto";
import mongooseLib from "mongoose";
import { chromium, type Browser, type Page } from "playwright-core";
import { AuditLog, connectDb, Family, Item, Kid, Store, trusted, User, WishListItem } from "@repo/db";
import { hashSecret } from "@repo/auth/password";
import { getSeasonYear } from "@repo/lib/season";
import { HOUSE_STORE_NAME, HOUSE_STORE_SLUG } from "@repo/lib/store";
import { ensureHouseStore, getHouseStoreId, partnerStoreFilter, partnerStoreIdFilter } from "@repo/stores/house-store";
import { listPartners, partnerBySlug } from "@repo/stores/partners";
import { getStoreDetail, listStores, STORES_PAGE_SIZE, storeStatusCounts } from "@repo/stores/queries";
import { approveStore, setStoreDiscount, suspendStore } from "@repo/stores/admin";
import { sendStoreGiftLink } from "@repo/stores/store-gifts";
import { recordItemView } from "@repo/stores/engagement";
import { getSeasonState } from "@repo/stores/season";
import { photoGiftsSwitchOn } from "@repo/payments/settings";
import { browseGifts, giftDetail, parseGiftQuery } from "@repo/wishlists/catalog";
import { addSurprise, addToList } from "@repo/wishlists/engine";
import { owedByStore, recordPayout, seasonMoney } from "@repo/wishlists/payouts";
import { createMfaAdmin, makeChecks, noGiftWrap } from "./lib.ts";

const [familyBase, adminBase] = process.argv.slice(2);
if (!familyBase || !adminBase) throw new Error("usage: browser-house-store.ts <familyUrl> <adminUrl>");
const { check, report } = makeChecks();
const tag = randomBytes(4).toString("hex");
const PW = `house pass ${tag}`;
const year = getSeasonYear();
const oid = () => new mongooseLib.Types.ObjectId();

const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
// Gift wrapping fee off for this run (its amounts are plain prices); put back last in `finally`. See lib.ts.
const restoreGiftWrap = await noGiftWrap();
await Store.init(); // dev builds indexes itself: wait for the unique "one house store" index before seeding

// ── Seed ──────────────────────────────────────────────────────────────────────────────────────────────────────
const preexisting = await getHouseStoreId();
const seeded = await ensureHouseStore();
const houseId = new mongooseLib.Types.ObjectId(seeded.storeId);
const again = await ensureHouseStore();
check("seed is idempotent: a second run changes nothing", again.status === "exists" && again.storeId === seeded.storeId && (preexisting ? seeded.status === "exists" : seeded.status === "created"));
let secondRefused = false;
try {
  await Store.create({ kind: "platform", name: `Second house ${tag}`, slug: `second-house-${tag}`, category: "other", status: "approved" });
} catch (err) {
  secondRefused = (err as { code?: number }).code === 11000;
}
await Store.deleteOne({ slug: `second-house-${tag}` }); // in case the index was missing (the check above then fails)
check("a SECOND platform store is refused by the unique index", secondRefused);
const houseDoc = await Store.findById(houseId).lean();
check("house store: approved, kind platform, no owner", houseDoc?.status === "approved" && houseDoc.kind === "platform" && !houseDoc.ownerUserId && houseDoc.name === HOUSE_STORE_NAME);

const mkFamily = async (name: string) => {
  const user = await User.create({ email: `e2e-house-${name}-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(PW), role: "parent", status: "active" });
  const family = await Family.create({ ownerUserId: user._id, familyName: `House${name}${tag}`, consent: { version: "test", acceptedAt: new Date() } });
  await User.updateOne({ _id: user._id }, { $set: { familyId: family._id } });
  return { user, family, parent: { id: String(user._id), familyId: String(family._id) } };
};
const A = await mkFamily("a"); // the private item's own child lives here
const B = await mkFamily("b"); // another child
const registered = { status: "registered", registeredAt: new Date(), method: "card" } as const;
const ownKid = await Kid.create({ familyId: A.family._id, firstName: "Snappy", birthYear: 2017, displayName: "S.", availableCentipoints: 100_000, registration: registered });
const otherKid = await Kid.create({ familyId: B.family._id, firstName: "Otto", birthYear: 2016, displayName: "O.", availableCentipoints: 100_000, registration: registered });
const OWN = String(ownKid._id);
const OTHER = String(otherKid._id);

// Partner store + item (raw inserts, like wishlist E2E): the positive control.
const partnerId = oid();
await Store.collection.insertOne({ _id: partnerId, name: `Partner Toys ${tag}`, slug: `e2e-house-p-${tag}`, category: "toys", status: "approved", contact: { email: `e2e-house-p-${tag}@spiritofsanta.test` }, createdAt: new Date(), updatedAt: new Date() });
const cat = `Elf${tag}`;
const mkItem = async (storeId: mongooseLib.Types.ObjectId, name: string, extra: Record<string, unknown> = {}) => {
  const _id = oid();
  await Item.collection.insertOne({ _id, storeId, seasonYear: year, name: `${name} ${tag}`, description: `A ${name.toLowerCase()}.`, category: cat, priceCents: 1500, inventory: 3, status: "active", stats: { views: 0 }, createdAt: new Date(), updatedAt: new Date(), ...extra });
  return String(_id);
};
const partnerItem = await mkItem(partnerId, "Partner Kite");
const publicHouse = await mkItem(houseId, "Elf Robot");
const privateHouse = await mkItem(houseId, "Elf Secret", { privateForKidId: ownKid._id, photoRequestId: oid(), nameEs: `Secreto ${tag}` });
const itemIds = [partnerItem, publicHouse, privateHouse];
const PARTNER = `Partner Kite ${tag}`;
const PUBLIC = `Elf Robot ${tag}`;
const PRIVATE = `Elf Secret ${tag}`;

const admin = await createMfaAdmin(`e2e-house-admin-${tag}@spiritofsanta.test`);
const actor = { id: admin.id, role: "admin" };
let houseWishId: mongooseLib.Types.ObjectId | null = null;
let browser: Browser | null = null;

try {
  // ── Service level ───────────────────────────────────────────────────────────────────────────────────────────
  const partners = await listPartners();
  check("listPartners: the house store is the FIRST tile, exactly once, approved, never a donor", partners[0]?.slug === HOUSE_STORE_SLUG && partners[0].house === true && partners[0].status === "approved" && !partners[0].donor && partners.filter((p) => p.house || p.slug === HOUSE_STORE_SLUG || p.name === HOUSE_STORE_NAME).length === 1);
  check("partnerBySlug(house slug) → the house tile", ((p) => p?.house === true && p.status === "approved")(await partnerBySlug(HOUSE_STORE_SLUG)));

  const browse = await browseGifts(parseGiftQuery({ q: tag }));
  const names = browse.items.map((g) => g.name);
  check("browse/search: partner item yes, house public + private items no", names.includes(PARTNER) && !names.includes(PUBLIC) && !names.includes(PRIVATE), names.join("|"));
  const byCat = await browseGifts(parseGiftQuery({ category: cat }));
  check("category browse: only the partner item", byCat.items.map((g) => g.name).join("|") === PARTNER);
  const onlyHouse = await browseGifts(parseGiftQuery({ q: tag, store: HOUSE_STORE_SLUG }));
  check("?store=<house slug> is ignored (no store filter, no house items)", !onlyHouse.store && !onlyHouse.items.some((g) => g.name === PUBLIC || g.name === PRIVATE));

  check("giftDetail(private) for ANOTHER child → null", (await giftDetail(privateHouse, undefined, { forKidId: OTHER })) === null);
  check("giftDetail(private) with no child (surprise page) → null", (await giftDetail(privateHouse)) === null);
  check("giftDetail(private) for its OWN child → shown", (await giftDetail(privateHouse, undefined, { forKidId: OWN }))?.name === PRIVATE);
  check("giftDetail(public house item) → null until Kids' favorites (S6)", (await giftDetail(publicHouse, undefined, { forKidId: OWN })) === null);
  check("giftDetail(partner item) still works", (await giftDetail(partnerItem, undefined, { forKidId: OTHER }))?.name === PARTNER);

  if ((await getSeasonState()).phase === "open") {
    check("addToList: another child can't add the private item", (await addToList(B.parent, OTHER, privateHouse)).ok === false);
    // S2 review: the plain no-PIN kid tap refuses EVERY private item, the child's own too (itemUnavailable, before any
    // money rule: NOT notEnoughMagic). Photo gifts go only through the gated addPhotoGift (snap-money.ts).
    const own = await addToList(A.parent, OWN, privateHouse);
    check("addToList: own child's private item → itemUnavailable (photo gifts only via the gated addPhotoGift)", !own.ok && own.error === "itemUnavailable", JSON.stringify(own));
    check("addSurprise: house public item refused", (await addSurprise(B.parent, OTHER, publicHouse)).ok === false);
  } else {
    console.log("SKIP  add checks: the season is not open today (the engine refuses every add first)");
  }

  check("recordItemView(private item) counts nothing", (await recordItemView(privateHouse, { familyId: String(A.family._id), ip: "203.0.113.77" })) === false);

  // Admin store queue, every page of every status.
  let inQueue = false;
  for (const status of ["approved", "pending", "suspended", "rejected", "invited", "declined"] as const) {
    for (let p = 0; ; p++) {
      const rows = await listStores(status, p);
      if (rows.some((r) => r.id === seeded.storeId)) inQueue = true;
      if (rows.length < STORES_PAGE_SIZE) break;
    }
  }
  check("admin listStores: house store on no tab/page", !inQueue);
  const counts = await storeStatusCounts();
  const partnerApproved = await Store.countDocuments({ status: "approved", ...partnerStoreFilter() });
  check("admin tab count 'approved' = partner stores only", counts.approved === partnerApproved);
  check("getStoreDetail(house) → null", (await getStoreDetail(seeded.storeId)) === null);
  const ap = await approveStore(actor, seeded.storeId, 1000);
  const su = await suspendStore(actor, seeded.storeId, "test");
  const di = await setStoreDiscount(actor, seeded.storeId, 1000);
  check("approve / suspend / discount on the house store → notFound", [ap, su, di].every((r) => !r.ok && r.error === "notFound"));
  check("store gift link for the house store → notFound", (await sendStoreGiftLink(seeded.storeId, admin.id)).ok === false);
  const after = await Store.findById(houseId).lean();
  check("house store unchanged by those calls", after?.status === "approved" && after.discountBps == null);

  // Payouts / season money: a RECEIVED house gift must not move a single figure.
  const before = await seasonMoney(year);
  houseWishId = oid();
  await WishListItem.collection.insertOne({
    _id: houseWishId, kidId: ownKid._id, familyId: A.family._id, itemId: new mongooseLib.Types.ObjectId(privateHouse), storeId: houseId, seasonYear: year,
    costCentipoints: 1500, fundedCentipoints: 1500, status: "shipped", receivedAt: new Date(), payoutId: null, createdAt: new Date(), updatedAt: new Date(),
  });
  const afterMoney = await seasonMoney(year);
  check("seasonMoney gifts/margin/net unchanged by a received house gift", JSON.stringify(before.gifts) === JSON.stringify(afterMoney.gifts) && before.wholesaleMarginCents === afterMoney.wholesaleMarginCents && before.netCents === afterMoney.netCents, `${JSON.stringify(before.gifts)} vs ${JSON.stringify(afterMoney.gifts)}`);
  check("owedByStore: no house row", !(await owedByStore()).some((r) => r.storeId === seeded.storeId));
  const paid = await recordPayout(admin.id, seeded.storeId, { method: "check", reference: "", paidOn: new Date().toISOString().slice(0, 10), note: "" });
  check("recordPayout(house) → notFound", !paid.ok && paid.error === "notFound");
  check("digest/payout id filter excludes the house gift", (await WishListItem.countDocuments({ _id: houseWishId, ...(await partnerStoreIdFilter()) })) === 0 && (await WishListItem.countDocuments({ _id: houseWishId })) === 1);
  // Done with it: gone before the browser "Add" check below, which must see the private item NOT on the list.
  await WishListItem.collection.deleteOne({ _id: houseWishId });
  houseWishId = null;

  // ── Browser ──────────────────────────────────────────────────────────────────────────────────────────────────
  browser = await chromium.launch({ channel: "msedge", headless: true });
  const errors: string[] = [];
  const newPage = async () => {
    const p = await (await browser!.newContext()).newPage();
    p.on("pageerror", (e) => errors.push(e.message));
    return p;
  };
  const open = async (p: Page, url: string) => {
    await p.goto(url);
    await p.locator("main:visible h1").first().waitFor({ timeout: 60_000 });
    return p.locator("main:visible").innerText();
  };
  const signInFamily = async (p: Page, email: string) => {
    await p.goto(`${familyBase}/signin`);
    await p.waitForFunction(() => {
      const b = [...document.querySelectorAll("main button[type=submit]")].filter((x) => x.checkVisibility());
      return b.length > 0 && b.every((x) => !(x as HTMLButtonElement).disabled);
    }, undefined, { timeout: 60_000 });
    await p.fill('[name="email"]', email);
    await p.fill('[name="password"]', PW);
    await p.click("main:visible button[type=submit]");
    await p.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });
  };
  // Streamed parts (Suspense) arrive after the shell: always WAIT for the part being checked, or an "absent" check
  // would pass on an empty page. The partner item is in every grid we open (positive control).
  const grid = async (p: Page) => {
    await p.locator('main:visible [data-testid="gift-grid"]').getByText(PARTNER).first().waitFor({ timeout: 60_000 });
    return p.locator('main:visible [data-testid="gift-grid"]').innerText();
  };

  // Public partners page (signed out).
  const pub = await newPage();
  await open(pub, `${familyBase}/partners`);
  await pub.locator("main:visible").getByText(`Partner Toys ${tag}`).first().waitFor({ timeout: 60_000 }); // list streamed in
  const partnersText = await pub.locator("main:visible").innerText();
  check("browser /partners: partner listed; the house store is the FIRST tile, once; no house ITEM is named", partnersText.includes(`Partner Toys ${tag}`) && (await pub.locator('main:visible [data-testid="partner"]').first().getAttribute("data-slug")) === HOUSE_STORE_SLUG && (await pub.locator('main:visible [data-testid="partner"][data-house="yes"]').count()) === 1 && !partnersText.includes(PUBLIC) && !partnersText.includes(PRIVATE));
  check("browser /partners/<house slug> (signed out) → the sign-up invitation, no item named", ((t) => t.includes("what wonders await") && t.includes(HOUSE_STORE_NAME) && !t.includes(PUBLIC) && !t.includes(PRIVATE))(await open(pub, `${familyBase}/partners/${HOUSE_STORE_SLUG}`)));

  // Another family's child.
  const b = await newPage();
  await signInFamily(b, B.user.email);
  await open(b, `${familyBase}/kids/${OTHER}/gifts?q=${tag}`);
  const gB = await grid(b);
  check("browser: other child's gift search shows the partner item, no house items", gB.includes(PARTNER) && !gB.includes(PUBLIC) && !gB.includes(PRIVATE), gB.slice(0, 200));
  await open(b, `${familyBase}/kids/${OTHER}/gifts?q=${tag}&store=${HOUSE_STORE_SLUG}`);
  if (await photoGiftsSwitchOn()) {
    // Elf Shop tile (owner 2026-12-26): ONLY public Kids' favorites listings. This run's PUBLIC house item has no
    // listing (`favorite`), so nothing of ours may show: not it, not the private item, not the partner item.
    await b.locator('main:visible [data-testid="store-filter"]').waitFor({ timeout: 60_000 });
    const elf = await b.locator("main:visible").innerText();
    check("browser: ?store=<house slug>, switch ON: 'Gifts from <Elf Shop>', and no partner item, no private item, no house item without a public listing", elf.includes(`Gifts from ${HOUSE_STORE_NAME}`) && !elf.includes(PARTNER) && !elf.includes(PUBLIC) && !elf.includes(PRIVATE));
  } else {
    const gB2 = await grid(b);
    check("browser: ?store=<house slug>, switch OFF, is ignored: partner item shown, no house items, no 'only this store' line", !gB2.includes(PUBLIC) && !gB2.includes(PRIVATE) && !(await b.locator("main:visible").innerText()).includes(HOUSE_STORE_NAME));
  }
  const detailB = await open(b, `${familyBase}/kids/${OTHER}/gifts/${privateHouse}`);
  check("browser: private item's page for ANOTHER child → not found", detailB.includes("Page not found") && !detailB.includes(PRIVATE));
  const publicB = await open(b, `${familyBase}/kids/${OTHER}/gifts/${publicHouse}`);
  check("browser: house public item's page → not found (until S6)", publicB.includes("Page not found") && !publicB.includes(PUBLIC));

  // The private item's own child: its page opens; it is still never in browse/search.
  const a = await newPage();
  await signInFamily(a, A.user.email);
  const detailA = await open(a, `${familyBase}/kids/${OWN}/gifts/${privateHouse}`);
  check("browser: private item opens for its OWN child", detailA.includes(PRIVATE) && detailA.includes(HOUSE_STORE_NAME));
  if ((await getSeasonState()).phase === "open") {
    // S2 review regression through the REAL server action (addGiftAction): the kid's "Add" on its own private item
    // is refused with "not available" and writes nothing (the request may still wait for the parent's Yes).
    const form = a.locator("main:visible form").filter({ has: a.locator('input[name="itemId"]') });
    const addBtn = form.locator("button[type=submit]");
    await addBtn.waitFor({ timeout: 60_000 });
    await a.waitForFunction(() => [...document.querySelectorAll("main form button[type=submit]")].some((x) => x.checkVisibility() && !(x as HTMLButtonElement).disabled), undefined, { timeout: 60_000 })
      .catch(async (err: unknown) => {
        console.log("DEBUG add form:", (await form.innerText()).slice(0, 300));
        throw err;
      });
    await addBtn.click();
    await form.getByText("This gift isn't available any more.").waitFor({ timeout: 60_000 });
    check("browser: kid's Add on its own private item (addGiftAction) → 'not available', nothing on the list",
      !(await WishListItem.exists({ kidId: OWN, itemId: privateHouse })));
  } else {
    console.log("SKIP  browser add check: the season is not open today");
  }
  await open(a, `${familyBase}/kids/${OWN}/gifts?q=${tag}`);
  const gA = await grid(a);
  check("browser: own child's search doesn't list the private item either", gA.includes(PARTNER) && !gA.includes(PRIVATE));
  // Another family can't reach this child's pages at all (existing rule, re-checked with a private item).
  const crossB = await open(b, `${familyBase}/kids/${OWN}/gifts/${privateHouse}`);
  check("browser: another family using the own child's id → not found", crossB.includes("Page not found") && !crossB.includes(PRIVATE));

  // Admin.
  const ad = await newPage();
  await ad.goto(`${adminBase}/signin`);
  await ad.waitForFunction(() => [...document.querySelectorAll("main button[type=submit]")].every((x) => !(x as HTMLButtonElement).disabled));
  await ad.fill('[name="email"]', admin.email);
  await ad.fill('[name="password"]', admin.password);
  await ad.fill('[name="code"]', await admin.nextCode());
  await ad.click("main button[type=submit]");
  await ad.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });
  await open(ad, `${adminBase}/stores?status=approved`);
  const current = ad.locator('main:visible nav a[aria-current="page"]');
  await current.waitFor({ timeout: 60_000 }); // the queue streams in after the shell
  const queue = await ad.locator("main:visible").innerText();
  check("browser admin: approved queue doesn't list the house store", !queue.includes(HOUSE_STORE_NAME));
  check("browser admin: approved tab count = partner stores", (await current.innerText()).includes(`(${partnerApproved})`), await current.innerText());
  check("browser admin: house store page → not found", (await open(ad, `${adminBase}/stores/${seeded.storeId}`)).includes("Page not found"));
  await open(ad, `${adminBase}/`);
  await ad.locator("main:visible dl").first().waitFor({ timeout: 60_000 });
  const tileApproved = await ad.locator("main:visible dl > div").filter({ has: ad.locator("dt", { hasText: /^Approved stores$/ }) }).locator("dd").innerText();
  check("browser admin: dashboard 'Approved stores' tile = partner stores only", Number(tileApproved.replace(/[^0-9]/g, "")) === partnerApproved, `${tileApproved} vs ${partnerApproved}`);

  check("no browser errors", errors.length === 0, errors.slice(0, 3).join(" || "));
} catch (err) {
  report();
  console.error("CRASHED:", err);
  throw err;
} finally {
  await browser?.close();
  await Promise.all([
    houseWishId ? WishListItem.collection.deleteOne({ _id: houseWishId }) : null,
    Item.deleteMany({ _id: trusted({ $in: itemIds }) }),
    Store.deleteOne({ _id: partnerId }),
    Kid.deleteMany({ _id: trusted({ $in: [ownKid._id, otherKid._id] }) }),
    Family.deleteMany({ _id: trusted({ $in: [A.family._id, B.family._id] }) }),
    User.deleteMany({ _id: trusted({ $in: [A.user._id, B.user._id] }) }),
    AuditLog.collection.deleteMany({ actorUserId: new mongooseLib.Types.ObjectId(admin.id) }),
    User.collection.deleteOne({ _id: new mongooseLib.Types.ObjectId(admin.id) }),
  ]);
  // The house store: removed only if THIS run created it (a seeded dev house store stays).
  if (!preexisting) await Store.deleteOne({ _id: houseId, kind: "platform" });
  await restoreGiftWrap();
  await mongoose.disconnect();
}
process.exit(report());
