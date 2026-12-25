/**
 * E2E for Snap a Gift S7 (compliance): data export, erase, the clean-up job and the legal pages. NO AI call at all
 * (nothing here snaps a photo) and NO real Blob call (every picture delete goes to an injected stand-in).
 *
 *   node --conditions=react-server --env-file=apps/family/.env.local scripts/e2e/browser-snap-privacy.ts http://localhost:3010
 *
 * *_dev database only. The season is NOT opened (nothing here needs it: export, erase, purge and the legal pages work
 * in any phase). Saves and RESTORES (in finally) the platform settings document (the Snap a Gift kill switch is turned
 * on so the parent card shows). Creates and removes all its own users, family, children, requests, items, wish rows
 * and audit rows. Fixture items live in a made-up store id (never the real house store), so no listing ever shows them.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { chromium, type Page } from "playwright-core";
import { AuditLog, connectDb, Family, Item, Kid, PendingFileDelete, PhotoGiftRequest, PlatformSettings, User, WishListItem } from "@repo/db";
import { hashSecret } from "@repo/auth/password";
import { familyDataExport } from "@repo/families/data-export";
import { eraseKid } from "@repo/families/erase";
import { purgePhotoGiftData, type DeleteImage } from "@repo/families/photo-gift-cleanup";
import { PARENT_CONSENT_VERSION, PRIVACY_VERSION, TERMS_VERSION } from "@repo/lib/family";
import { PHOTO_GIFT_RETENTION_DAYS } from "@repo/lib/limits";
import { PHOTO_GIFTS_CONSENT_VERSION } from "@repo/lib/photo-gifts";
import { getSeasonYear } from "@repo/lib/season";
import { DAY_MS } from "@repo/lib/time";
import { makeChecks, noGiftWrap } from "./lib.ts";

const [base] = process.argv.slice(2);
if (!base) throw new Error("usage: browser-snap-privacy.ts <familyUrl>");
const { check, report } = makeChecks();
const tag = randomBytes(4).toString("hex");
const PW = `snap privacy ${tag}`;
const PIN = "6284";
const year = getSeasonYear(new Date());
const now = new Date();
const ago = (d: number) => new Date(now.getTime() - d * DAY_MS);

const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
// Gift wrapping fee off for this run (its amounts are plain prices); put back last in `finally`. See lib.ts.
const restoreGiftWrap = await noGiftWrap();
const oid = () => new mongoose.Types.ObjectId();

// ── Save what we change (restored in finally) ────────────────────────────────────────────────────────────────────
const savedSettings = await PlatformSettings.collection.findOne({ key: "platform" });
const restore = async () => {
  await PlatformSettings.collection.deleteOne({ key: "platform" });
  if (savedSettings) await PlatformSettings.collection.insertOne(savedSettings);
};

// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────────────────────────
const user = await User.create({ email: `e2e-snapprivacy-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(PW), role: "parent", status: "active" });
const fam = await Family.create({ ownerUserId: user._id, familyName: `SnapPriv${tag}`, parentPinHash: await hashSecret(PIN), consent: { version: "test", acceptedAt: new Date() } });
await User.updateOne({ _id: user._id }, { $set: { familyId: fam._id } });
const F = String(fam._id);
const parent = { id: String(user._id), familyId: F };
const mkKid = async (name: string, extra: Record<string, unknown> = {}) =>
  String(
    (
      await Kid.create({ familyId: fam._id, firstName: `${name}${tag}`, birthYear: 2016, displayName: `${name[0]}.`, itemCap: 5, availableCentipoints: 0, escrowedCentipoints: 0, registration: { status: "registered", registeredAt: new Date(), method: "card" }, ...extra })
    )._id,
  );
// A: will be ERASED. B: export + clean-up job; opted in with the OLD notice wording (S4) → must show "confirm the new notice".
const A = await mkKid("Ava");
const B = await mkKid("Ben", { photoGifts: { enabledAt: ago(3), consentVersion: "snap-2026-12-05", byUserId: user._id }, photoGiftMaxCents: 4000 });
const C = await mkKid("Cal"); // never used Snap a Gift: no Snap section in the data page
const D = await mkKid("Dee"); // S7 review: erased while the Blob store hangs (the erase must not wait past its budget)

const storeId = oid(); // a made-up store id: fixture items are never listed anywhere
const S = String(storeId);
const pic = () => `items/${S}/${randomUUID()}.webp`;
const photoOf = (pathname: string) => ({ url: `https://example.invalid/${pathname}`, pathname });
const itemIds: unknown[] = [];
const wishIds: unknown[] = [];
const requestIds: unknown[] = [];
const mkItem = async (extra: Record<string, unknown>) => {
  const _id = oid();
  itemIds.push(_id);
  await Item.collection.insertOne({ _id, storeId, seasonYear: year, name: `Snap item ${tag}`, priceCents: 2500, inventory: 1, status: "active", createdAt: now, updatedAt: now, ...extra });
  return String(_id);
};
const mkWish = async (kid: string, item: string, status: string, extra: Record<string, unknown> = {}) => {
  const _id = oid();
  wishIds.push(_id);
  await WishListItem.collection.insertOne({ _id, kidId: new mongoose.Types.ObjectId(kid), familyId: fam._id, itemId: new mongoose.Types.ObjectId(item), storeId, seasonYear: year, costCentipoints: 2500, fundedCentipoints: status === "active" ? 0 : 2500, status, surprise: false, createdAt: now, updatedAt: now, ...extra });
  return String(_id);
};
const AI = (name: string) => ({ category: "toy", screenPhoto: false, brand: "LEGO", productName: `${name} ${tag}`, visibleIdentifiers: ["60320"], ageGrade: "6_8", confidence: "high", model: "claude-opus-5-5" });
const mkReq = async (kid: string, status: string, name: string, extra: Record<string, unknown> = {}) => {
  const _id = oid();
  requestIds.push(_id);
  await PhotoGiftRequest.collection.insertOne({ _id, familyId: fam._id, kidId: new mongoose.Types.ObjectId(kid), seasonYear: year, status, ai: AI(name), createdAt: ago(1), updatedAt: ago(1), ...extra });
  return String(_id);
};
const reqDoc = (id: string) => PhotoGiftRequest.collection.findOne({ _id: new mongoose.Types.ObjectId(id) });
const itemDoc = (id: string) => Item.collection.findOne({ _id: new mongoose.Types.ObjectId(id) });
const purgeAudits = (id: string, step?: string) => AuditLog.collection.countDocuments({ action: "photo_gift.purge", targetId: new mongoose.Types.ObjectId(id), ...(step ? { "details.step": step } : {}) });

/**
 * S7 review: a Blob store that HANGS for `path` (never answers). It only gives up when our deadline aborts the signal,
 * which proves the clean-up passes the signal and never waits on the call. Other paths are deleted normally.
 */
const hangingDeleter = (path: string) => {
  const deleted: string[] = [];
  const aborted: string[] = [];
  const fn: DeleteImage = (pathname, owner, opts) => {
    if (owner.folder !== "items" || owner.ownerId !== S) return Promise.reject(new Error("wrong owner folder"));
    if (pathname !== path) {
      deleted.push(pathname);
      return Promise.resolve();
    }
    return new Promise<void>((_, reject) => opts.signal.addEventListener("abort", () => (aborted.push(pathname), reject(new Error("aborted")))));
  };
  return { fn, deleted, aborted };
};
const noteDoc = (itemId: string) => PendingFileDelete.collection.findOne({ _id: new mongoose.Types.ObjectId(itemId) });

/** A stand-in for the Blob delete: records what would be deleted; `failOn` throws once for that path. */
const fakeDeleter = (failOn?: string) => {
  const deleted: string[] = [];
  const fn: DeleteImage = async (pathname, owner) => {
    if (owner.folder !== "items" || owner.ownerId !== S) throw new Error("wrong owner folder");
    if (pathname === failOn) throw new Error("blob down");
    deleted.push(pathname);
  };
  return { fn, deleted };
};

/** Plain text of `<section id="…">` (the legal pages' own section, NOT the message JSON next-intl embeds). */
const sectionText = (html: string, id: string) => {
  const m = new RegExp(`<section id="${id}"[^>]*>([\\s\\S]*?)</section>`).exec(html);
  return (m?.[1] ?? "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
};

const browser = await chromium.launch({ channel: "msedge", headless: true });
const errors: string[] = [];
const hydrated = (p: Page) =>
  p.waitForFunction(() => {
    const b = [...document.querySelectorAll("main button[type=submit]")].filter((x) => x.checkVisibility());
    return b.length > 0 && b.every((x) => !(x as HTMLButtonElement).disabled);
  }, undefined, { timeout: 60_000 });

try {
  // ── 1. Legal pages, EN + ES (plain fetch: server-rendered) ────────────────────────────────────────────────────
  const get = async (path: string) => (await fetch(base + path)).text();
  const [pEn, pEs, tEn, tEs] = await Promise.all([get("/privacy"), get("/es/privacy"), get("/terms"), get("/es/terms")]);
  const snapP = sectionText(pEn, "snap");
  check("privacy EN: 'Snap a Gift' section title", snapP.includes("Snap a Gift (pictures of presents)"));
  check(
    "privacy EN: sent once to Anthropic, never stored, retention days from the constant, totals from 5",
    snapP.includes("sends it ONCE to our AI service provider, Anthropic") && snapP.includes("NEVER stores the picture") && snapP.includes(`deleted ${PHOTO_GIFT_RETENTION_DAYS} days after it closes`) && snapP.includes("only once at least 5 children"),
    snapP.slice(0, 160),
  );
  check("privacy EN: how to turn it off + what is kept", snapP.includes("You can turn it off for that child at any time") && snapP.includes("only the checked product words"));
  check("privacy EN: new page + children's notice versions shown", pEn.includes(`Version ${PRIVACY_VERSION}`) && pEn.includes(PARENT_CONSENT_VERSION) && PRIVACY_VERSION >= "2026-12-05b" && PARENT_CONSENT_VERSION >= "2026-12-05b"); // S7 or later (H5 bumped to 2026-12-09)
  check("privacy EN (S7 review): buying details go with the request; gift name + price stay in the gift history", snapP.includes("together with the retailer, product link and seller's picture we kept to buy it") && snapP.includes("the gift itself (its name and price) stays in your child's gift history"));
  const snapPEs = sectionText(pEs, "snap");
  check("privacy ES: section in Spanish (once to Anthropic, never stored, 30 days)", snapPEs.includes("Foto de un regalo") && snapPEs.includes("UNA sola vez a nuestro proveedor de servicios de IA, Anthropic") && snapPEs.includes("NUNCA guarda la foto") && snapPEs.includes(`se borra ${PHOTO_GIFT_RETENTION_DAYS} días después de cerrarse`));
  check("privacy ES (S7 review): same retention sentence in Spanish", snapPEs.includes("junto con la tienda, el enlace del producto y la foto del vendedor") && snapPEs.includes("queda en el historial de regalos de tu hijo"));
  const snapT = sectionText(tEn, "snap");
  check(
    "terms EN: disclosure, banned list, substitute, no cash refunds, 7-day money",
    snapT.includes("Not every present can be made with Christmas Magic. If Spirit of Santa can't get it, it won't show up on the wish list.") &&
      snapT.includes("weapons or replicas") &&
      snapT.includes("equal-value substitute") &&
      snapT.includes("Christmas Magic is never refunded as cash") &&
      snapT.includes("payments at least 7 days old") &&
      snapT.includes("ships it to you in December"),
    snapT.slice(0, 160),
  );
  check("terms EN: new version shown", tEn.includes(TERMS_VERSION) && TERMS_VERSION >= "2026-12-05"); // S7 or later
  const snapTEs = sectionText(tEs, "snap");
  check("terms ES: section in Spanish", snapTEs.includes("No todos los regalos se pueden obtener con Magia Navideña") && snapTEs.includes("nunca se reembolsa en dinero") && snapTEs.includes("sustituto del mismo valor"));
  check("no raw message keys on the legal pages", !/Privacy\.sections|Terms\.sections/.test(snapP + snapPEs + snapT + snapTEs));

  // ── 2. Data export (in-process + the page + the JSON download) ───────────────────────────────────────────────
  const itemB = await mkItem({ privateForKidId: new mongoose.Types.ObjectId(B), photo: photoOf(pic()) }); // active, on B's list
  const wDelivered = await mkWish(B, itemB, "delivered", { deliveredAt: ago(40), photoRequestId: oid(), orderedOnline: { at: ago(50), vendor: "lego", vendorOrderRef: "ORDER1", actualCostCents: 2500 } });
  const wLocked = await mkWish(B, itemB, "locked", { lockedAt: ago(2) });
  // r1's purge date is moved into the PAST only right before the purge runs (section 3): a past date set here would let
// the real TTL monitor (every ~60 s) delete it during the slow browser part, before the job under test runs.
const r1 = await mkReq(B, "rejected", "Old Rejected", { rejectReason: "not_found", closedAt: ago(40), purgeAt: new Date(now.getTime() + PHOTO_GIFT_RETENTION_DAYS * DAY_MS) });
  const r2 = await mkReq(B, "expired", "Fresh Expired", { closedAt: now, purgeAt: new Date(now.getTime() + PHOTO_GIFT_RETENTION_DAYS * DAY_MS) });
  const r3 = await mkReq(B, "cancelled", "Undated Cancelled", { closedAt: ago(5) });
  const r4 = await mkReq(B, "added", "Sent Gift", { wishListItemId: new mongoose.Types.ObjectId(wDelivered), itemId: new mongoose.Types.ObjectId(itemB), listing: { retailer: "lego", priceCents: 2750, exactMatch: true, displayName: `Fire Station ${tag}`, displayNameEs: `Estación ${tag}` } });
  const r5 = await mkReq(B, "added", "Still Coming", { wishListItemId: new mongoose.Types.ObjectId(wLocked) });
  const r6 = await mkReq(B, "added", "Row Gone", { wishListItemId: oid() });
  const r7 = await mkReq(B, "pending_admin", "Being Checked");

  const ex = await familyDataExport(parent, "en");
  const kB = ex?.children.find((k) => k.firstName === `Ben${tag}`);
  const kC = ex?.children.find((k) => k.firstName === `Cal${tag}`);
  check("export: B's switch record (old notice version, max price)", kB?.snapAGift.noticeVersion === "snap-2026-12-05" && !!kB.snapAGift.switchedOnAt && kB.snapAGift.highestPriceCents === 4000);
  check("export: every one of B's 7 requests, with product words + status", kB?.snapAGift.requests.length === 7 && kB.snapAGift.requests.some((r) => r.product === `Sent Gift ${tag}` && r.status === "added" && r.giftName === `Fire Station ${tag}` && r.retailer === "lego" && r.priceCents === 2750));
  check("export: reason, close day and deletion day included", !!kB?.snapAGift.requests.some((r) => r.status === "rejected" && r.reason === "not_found" && !!r.closedAt && !!r.deleteOn));
  check("export: AI fields only (brand, model numbers, age range), never a photo or a buying link", !!kB?.snapAGift.requests.every((r) => r.brand === "LEGO" && r.modelNumbers[0] === "60320" && r.ageRange === "6_8") && !JSON.stringify(ex).includes("example.invalid/items") && !/"url"/.test(JSON.stringify(kB?.snapAGift)));
  check("export: wish rows say which came from a photo + when bought online", !!kB?.wishList.some((g) => g.snapAGift && g.boughtOnlineAt) && !!kB?.wishList.some((g) => !g.snapAGift));
  check("export: a child who never used it has an empty Snap record", kC?.snapAGift.switchedOnAt === null && kC.snapAGift.requests.length === 0);

  // Browser: sign in, unlock the parent area.
  await PlatformSettings.collection.updateOne({ key: "platform" }, { $set: { key: "platform", photoGiftsEnabled: true } }, { upsert: true });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${base}/signin`);
  await hydrated(page);
  await page.fill('[name="email"]', user.email);
  await page.fill('[name="password"]', PW);
  await page.click("main:visible button[type=submit]");
  await page.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });
  await page.goto(`${base}/parent/pin?next=${encodeURIComponent(`/parent/kids/${B}`)}`);
  await hydrated(page);
  await page.fill('[name="pin"]', PIN);
  await page.click("main:visible button[type=submit]");
  await page.waitForURL((u) => u.pathname.endsWith(`/parent/kids/${B}`), { timeout: 60_000 });

  // The parent's notice: new wording (retention + favorites), link to the full section, old opt-in paused.
  const card = page.locator('main:visible [data-testid="snap-card"]');
  await card.waitFor({ timeout: 60_000 });
  const consent = await card.locator('[data-testid="snap-consent"]').innerText();
  check("parent notice: names Anthropic, what is kept, retention days, Kids' favorites", consent.includes("Anthropic") && consent.includes(`deleted ${PHOTO_GIFT_RETENTION_DAYS} days after the request closes`) && consent.includes("Kids' favorite"), consent.slice(0, 120));
  check("parent notice: links to the Privacy Policy section", ((await card.locator('[data-testid="snap-privacy-link"]').getAttribute("href")) ?? "").endsWith("/privacy#snap"));
  check(`notice version bumped (${PHOTO_GIFTS_CONSENT_VERSION}): the S4 opt-in is paused until the parent confirms`, PHOTO_GIFTS_CONSENT_VERSION !== "snap-2026-12-05" && (await card.locator('[data-testid="snap-state"]').getAttribute("data-on")) === "stale");

  // The data page (same PIN unlock) + the JSON download.
  await page.goto(`${base}/parent/our-data`);
  await page.locator('main:visible [data-testid="child-data"]').first().waitFor({ timeout: 60_000 });
  const cards = page.locator('main:visible [data-testid="child-data"]');
  const cardB = cards.filter({ hasText: `Ben${tag}` });
  const snapB = await cardB.locator('[data-testid="snap-data"]').innerText();
  check("data page: B's Snap a Gift list shows the product words + plain status", snapB.includes(`LEGO Sent Gift ${tag}`) && snapB.includes("on the wish list") && snapB.includes("couldn't be made") && snapB.includes("the elves are checking"), snapB.slice(0, 160));
  check("data page: says pictures are never stored + the retention days", snapB.includes("We never store the pictures") && snapB.includes(`${PHOTO_GIFT_RETENTION_DAYS} days`));
  check("data page: no Snap section for a child who never used it", (await cards.filter({ hasText: `Cal${tag}` }).locator('[data-testid="snap-data"]').count()) === 0);
  const dl = await page.request.get(`${base}/parent/our-data/download`);
  const json = (await dl.json()) as { children?: { firstName: string; snapAGift?: { requests?: unknown[] } }[] };
  check("JSON download: B's 7 requests are in it", dl.status() === 200 && json.children?.find((k) => k.firstName === `Ben${tag}`)?.snapAGift?.requests?.length === 7);
  const esCtx = await browser.newContext({ storageState: await ctx.storageState() });
  const esPage = await esCtx.newPage();
  await esPage.goto(`${base}/es/parent/our-data`);
  await esPage.locator('main:visible [data-testid="snap-data"]').first().waitFor({ timeout: 60_000 });
  check("data page ES: Snap section in Spanish", (await esPage.locator('main:visible [data-testid="snap-data"]').first().innerText()).includes("en la lista de deseos"));
  await esCtx.close();

  // ── 3. The clean-up job (scoped to B; Blob deletes go to a stand-in) ─────────────────────────────────────────
  const PA = pic();
  const PFAIL = pic();
  const PB = pic();
  const PC = pic();
  const iA = await mkItem({ privateForKidId: new mongoose.Types.ObjectId(B), status: "archived", photo: photoOf(PA) }); // unused → file deleted
  const iFail = await mkItem({ privateForKidId: new mongoose.Types.ObjectId(B), status: "archived", photo: photoOf(PFAIL) }); // delete fails once
  const iB = await mkItem({ privateForKidId: new mongoose.Types.ObjectId(B), status: "archived", photo: photoOf(PB) }); // file shared
  const iPub = await mkItem({ name: `Public favorite ${tag}`, photo: photoOf(PB), productKey: `lego:/product/e2e-${tag}-1`, favorite: { source: "request", checkedAt: now } });
  const iC = await mkItem({ privateForKidId: new mongoose.Types.ObjectId(B), status: "archived", photo: photoOf(PC) }); // still on a (removed) row
  await mkWish(B, iC, "removed", { removedAt: now });

  const ttl = (await PhotoGiftRequest.collection.indexes()).find((i) => i.key?.purgeAt === 1);
  check("TTL index on purgeAt exists in the dev DB (expireAfterSeconds 0)", ttl?.expireAfterSeconds === 0, JSON.stringify(ttl ?? null));

  await PhotoGiftRequest.collection.updateOne({ _id: new mongoose.Types.ObjectId(r1) }, { $set: { purgeAt: ago(10) } });
  const zero = await purgePhotoGiftData(now, { limit: 0, kidIds: [B], deleteImage: fakeDeleter().fn });
  check("limit 0: nothing done", zero.scheduled + zero.deleted + zero.dated + zero.pictures.deleted === 0 && !!(await reqDoc(r1)));

  const d1 = fakeDeleter(PFAIL);
  const run1 = await purgePhotoGiftData(now, { kidIds: [B], deleteImage: d1.fn });
  check("purge: old rejected request deleted + audited", !(await reqDoc(r1)) && (await purgeAudits(r1, "deleted")) === 1);
  check("purge: a closed request not yet due stays", !!(await reqDoc(r2)));
  const r3d = await reqDoc(r3);
  check("purge: a closed request without a date gets closedAt + 30 days", !!r3d?.purgeAt && Math.abs((r3d.purgeAt as Date).getTime() - (ago(5).getTime() + PHOTO_GIFT_RETENTION_DAYS * DAY_MS)) < 5000);
  check("purge: added + sent 40 days ago → dated from the send day, deleted the same run", !(await reqDoc(r4)) && (await purgeAudits(r4, "scheduled")) === 1 && (await purgeAudits(r4, "deleted")) === 1);
  check("purge: added + gift still on its way → kept, no date", !(await reqDoc(r5))?.purgeAt);
  const r6d = await reqDoc(r6);
  check("purge: added + gift row gone → dated today + 30 days", !!r6d?.purgeAt && (r6d.purgeAt as Date).getTime() > now.getTime() + (PHOTO_GIFT_RETENTION_DAYS - 1) * DAY_MS && (await purgeAudits(r6, "scheduled")) === 1);
  check("purge: an open request is untouched", !(await reqDoc(r7))?.purgeAt);
  check("purge: counts", run1.scheduled === 2 && run1.deleted === 2 && run1.dated === 1, JSON.stringify(run1));
  check("pictures: unused file deleted, item forgets it, audited", d1.deleted.includes(PA) && !(await itemDoc(iA))?.photo && (await purgeAudits(iA, "picture_deleted")) === 1);
  check("pictures: a file the public favorite still shows is NOT deleted (only un-linked)", !d1.deleted.includes(PB) && !(await itemDoc(iB))?.photo && (await itemDoc(iPub))?.photo?.pathname === PB && (await purgeAudits(iB, "picture_unlinked")) === 1);
  check("pictures: an item still on a wish row keeps its file", !d1.deleted.includes(PC) && (await itemDoc(iC))?.photo?.pathname === PC);
  check("pictures: a failed delete keeps the link for tomorrow + is counted", run1.pictures.failed === 1 && (await itemDoc(iFail))?.photo?.pathname === PFAIL, JSON.stringify(run1.pictures));
  check("pictures: the active item on B's list is untouched", (await itemDoc(itemB))?.photo?.pathname?.startsWith(`items/${S}/`) === true);
  const d2 = fakeDeleter();
  const run2 = await purgePhotoGiftData(now, { kidIds: [B], deleteImage: d2.fn });
  check("next run retries the failed file, nothing else", d2.deleted.length === 1 && d2.deleted[0] === PFAIL && !(await itemDoc(iFail))?.photo && run2.deleted === 0 && run2.scheduled === 0 && run2.dated === 0, JSON.stringify(run2));
  const run3 = await purgePhotoGiftData(now, { kidIds: [B], deleteImage: fakeDeleter().fn });
  check("third run: nothing left to do (idempotent)", run3.scheduled + run3.deleted + run3.dated + run3.pictures.deleted + run3.pictures.unlinked + run3.pictures.failed === 0, JSON.stringify(run3));
  const later = await purgePhotoGiftData(new Date(now.getTime() + (PHOTO_GIFT_RETENTION_DAYS + 1) * DAY_MS), { kidIds: [B], deleteImage: fakeDeleter().fn });
  check("31 days later: the remaining dated requests are deleted, the open + on-its-way ones stay", later.deleted === 3 && !(await reqDoc(r2)) && !(await reqDoc(r3)) && !(await reqDoc(r6)) && !!(await reqDoc(r5)) && !!(await reqDoc(r7)), JSON.stringify(later));
  const audit = await AuditLog.collection.findOne({ action: "photo_gift.purge", targetId: new mongoose.Types.ObjectId(r4) });
  check("purge audit has no actor and no product words", !!audit && !audit.actorUserId && !JSON.stringify(audit.details).includes(tag));

  // ── 3b. S7 review: the request's COPY on the private item never outlives the request; deadlines; foreign paths ──
  const gone = () => oid(); // a request id that no longer exists (purged)
  const PD = pic();
  const PE = pic();
  const PG = pic();
  const PT = pic();
  const PFOREIGN = `items/${String(oid())}/${randomUUID()}.webp`; // another store's folder: never ours to delete
  const buying = { retailer: "lego", productUrl: "https://www.lego.com/en-us/product/e2e-60320", productKey: `lego:/product/e2e-${tag}-x`, ageGrade: "6_8" };
  const iD = await mkItem({ privateForKidId: new mongoose.Types.ObjectId(B), status: "archived", photoRequestId: gone(), photo: photoOf(PD), ...buying }); // rejected, never added → DELETE
  const iE = await mkItem({ privateForKidId: new mongoose.Types.ObjectId(B), photoRequestId: gone(), photo: photoOf(PE), nameEs: `Regalo ${tag}`, ...buying }); // sent gift → SCRUB
  await mkWish(B, iE, "delivered", { deliveredAt: ago(40) });
  const iF = await mkItem({ privateForKidId: new mongoose.Types.ObjectId(B), photoRequestId: gone(), photo: photoOf(pic()), ...buying }); // gift still coming → untouched
  await mkWish(B, iF, "locked", { lockedAt: ago(1) });
  const iG = await mkItem({ privateForKidId: new mongoose.Types.ObjectId(B), status: "archived", photoRequestId: new mongoose.Types.ObjectId(r7), photo: photoOf(PG), ...buying }); // request alive → picture only
  const iH = await mkItem({ privateForKidId: new mongoose.Types.ObjectId(B), status: "archived", photoRequestId: gone(), photo: photoOf(PFOREIGN) }); // foreign path
  const iT = await mkItem({ privateForKidId: new mongoose.Types.ObjectId(B), status: "archived", photoRequestId: gone(), photo: photoOf(PT) }); // Blob hangs on it

  const h0 = hangingDeleter(PT);
  const run0 = await purgePhotoGiftData(now, { kidIds: [B], deleteImage: h0.fn, budgetMs: 0 });
  check("budget 0: no file touched, flagged incomplete (tomorrow continues)", run0.incomplete && h0.deleted.length === 0 && !!(await itemDoc(iD)) && (await itemDoc(iE))?.photo?.pathname === PE, JSON.stringify(run0));

  const h1 = hangingDeleter(PT);
  const t0 = Date.now();
  const runH = await purgePhotoGiftData(now, { kidIds: [B], deleteImage: h1.fn, fileTimeoutMs: 300 });
  const tookMs = Date.now() - t0;
  check("hung Blob call: given up at its deadline (signal aborted), run finished quickly", h1.aborted.includes(PT) && tookMs < 5000, `${tookMs} ms`);
  check("hung Blob call: counted failed, the item keeps the file for tomorrow", runH.pictures.failed === 1 && (await itemDoc(iT))?.photo?.pathname === PT, JSON.stringify(runH.pictures));
  check("request gone + never on a list: item DELETED, its file first, audited", !(await itemDoc(iD)) && h1.deleted.includes(PD) && (await purgeAudits(iD, "item_deleted")) === 1);
  const eDoc = await itemDoc(iE);
  check(
    "request gone + gift sent: item SCRUBBED (file, retailer, link, key, age band, request id gone; archived)",
    !!eDoc && eDoc.status === "archived" && !eDoc.photo && !eDoc.retailer && !eDoc.productUrl && !eDoc.productKey && !eDoc.ageGrade && !eDoc.photoRequestId && h1.deleted.includes(PE) && (await purgeAudits(iE, "item_scrubbed")) === 1,
    JSON.stringify(eDoc ?? null).slice(0, 200),
  );
  check("scrubbed item keeps only the gift history (name, Spanish name, price, child)", eDoc?.name === `Snap item ${tag}` && eDoc.nameEs === `Regalo ${tag}` && eDoc.priceCents === 2500 && String(eDoc.privateForKidId) === B);
  const fDoc = await itemDoc(iF);
  check("request gone but gift still on its way: item untouched (fulfilment needs the link)", fDoc?.status === "active" && !!fDoc.productUrl && !!fDoc.photo && !!fDoc.photoRequestId);
  const gDoc = await itemDoc(iG);
  check("request still kept: item stays (with its link), only its unused picture goes", !!gDoc && !gDoc.photo && !!gDoc.productUrl && h1.deleted.includes(PG) && (await purgeAudits(iG, "picture_deleted")) === 1);
  const fAudit = await AuditLog.collection.findOne({ action: "photo_gift.purge", targetId: new mongoose.Types.ObjectId(iH) });
  check(
    "foreign path: NEVER deleted, counted apart (not as deleted), audited with the path for a human",
    !h1.deleted.includes(PFOREIGN) && !(await itemDoc(iH)) && runH.pictures.foreign === 1 && (fAudit?.details as { picture?: string; pathname?: string } | undefined)?.picture === "foreign" && (fAudit?.details as { pathname?: string }).pathname === PFOREIGN,
    JSON.stringify(fAudit?.details ?? null),
  );
  check("counts: 2 items deleted, 1 scrubbed, 3 files deleted", runH.items.deleted === 2 && runH.items.scrubbed === 1 && runH.pictures.deleted === 3, JSON.stringify(runH));
  const runT = await purgePhotoGiftData(now, { kidIds: [B], deleteImage: fakeDeleter().fn });
  check("next run: the hung file is deleted, then its item", runT.items.deleted === 1 && !(await itemDoc(iT)) && (await purgeAudits(iT, "item_deleted")) === 1, JSON.stringify(runT));
  const runN = await purgePhotoGiftData(now, { kidIds: [B], deleteImage: fakeDeleter().fn });
  check("then nothing left to do (scrubbed items are never re-scanned)", runN.items.deleted + runN.items.scrubbed + runN.pictures.deleted + runN.pictures.failed + runN.pictures.foreign === 0 && !runN.incomplete, JSON.stringify(runN));

  // ── 4. Erase a child (A): requests, private items and their files ────────────────────────────────────────────
  const PX = pic();
  const PY = pic();
  const PZ = pic();
  await mkReq(A, "pending_admin", "A waiting");
  await mkReq(A, "rejected", "A rejected", { closedAt: now, purgeAt: new Date(now.getTime() + 30 * DAY_MS) });
  const iX = await mkItem({ privateForKidId: new mongoose.Types.ObjectId(A), photo: photoOf(PX), photoRequestId: oid() }); // approved, never added
  const iY = await mkItem({ privateForKidId: new mongoose.Types.ObjectId(A), status: "archived", photo: photoOf(PY) }); // archived, file shared
  const iPub2 = await mkItem({ name: `Public favorite 2 ${tag}`, photo: photoOf(PY), productKey: `lego:/product/e2e-${tag}-2`, favorite: { source: "request", checkedAt: now } });
  const iZ = await mkItem({ privateForKidId: new mongoose.Types.ObjectId(A), photo: photoOf(PZ) }); // secured gift: stays
  const wZ = await mkWish(A, iZ, "locked", { lockedAt: now, photoRequestId: oid() });
  const dE = fakeDeleter(PX); // S7 review: the Blob delete FAILS right after the commit
  const er = await eraseKid(parent, A, now, { deleteImage: dE.fn });
  check("erase: ok", er.ok, JSON.stringify(er));
  check("erase: every photo request of the child is gone", (await PhotoGiftRequest.collection.countDocuments({ kidId: new mongoose.Types.ObjectId(A) })) === 0);
  check("erase: never-used private items DELETED (active + archived)", !(await itemDoc(iX)) && !(await itemDoc(iY)));
  const noteX = await noteDoc(iX);
  check("erase: failed file delete → its note stays (nothing lost), the shared file kept + its note done", dE.deleted.length === 0 && noteX?.pathname === PX && noteX.attempts === 1 && !(await noteDoc(iY)) && (await itemDoc(iPub2))?.photo?.pathname === PY && (await purgeAudits(iY, "erased_item_picture_kept_shared")) === 1);
  const dJ = fakeDeleter();
  const runE = await purgePhotoGiftData(now, { kidIds: [A], deleteImage: dJ.fn });
  check("daily job: deletes the erased child's file, then its note, audited", dJ.deleted.length === 1 && dJ.deleted[0] === PX && !(await noteDoc(iX)) && runE.erasedFiles.deleted === 1 && (await purgeAudits(iX, "erased_item_picture_deleted")) === 1, JSON.stringify(runE.erasedFiles));
  check("erase: a secured gift's item + file stay for fulfilment", (await itemDoc(iZ))?.status === "active" && (await itemDoc(iZ))?.photo?.pathname === PZ && !!(await WishListItem.collection.findOne({ _id: new mongoose.Types.ObjectId(wZ) })) && !dE.deleted.includes(PZ));
  const pub2 = await itemDoc(iPub2);
  check("erase: the public favorite never linked to the child", !!pub2 && pub2.privateForKidId == null && pub2.photoRequestId == null && !JSON.stringify(pub2).includes(A));
  const delAudit = await AuditLog.collection.findOne({ action: "kid.delete", targetId: new mongoose.Types.ObjectId(A) });
  check("erase audit counts the deleted private items", (delAudit?.details as { privateItemsDeleted?: number } | undefined)?.privateItemsDeleted === 2);

  // S7 review: a HUNG Blob store can't hold up the parent's erase (short total budget); the note waits for the job.
  const PW2 = pic();
  const iW = await mkItem({ privateForKidId: new mongoose.Types.ObjectId(D), photo: photoOf(PW2), photoRequestId: oid() });
  const hE = hangingDeleter(PW2);
  const tE = Date.now();
  const erD = await eraseKid(parent, D, now, { deleteImage: hE.fn });
  const eraseMs = Date.now() - tE;
  check("erase with a hung Blob store: done within its short budget, note kept", erD.ok && eraseMs < 9000 && hE.aborted.includes(PW2) && !(await itemDoc(iW)) && (await noteDoc(iW))?.pathname === PW2, `${eraseMs} ms`);
  const runW = await purgePhotoGiftData(now, { kidIds: [D], deleteImage: fakeDeleter().fn });
  check("daily job then deletes it", runW.erasedFiles.deleted === 1 && !(await noteDoc(iW)), JSON.stringify(runW.erasedFiles));
  check("no page errors in the browser", errors.length === 0, errors.slice(0, 3).join(" | "));
} catch (e) {
  check("script ran without throwing", false, e instanceof Error ? `${e.name}: ${e.message}` : String(e));
} finally {
  await browser.close().catch(() => {});
  const kidOids = [A, B, C, D].map((k) => new mongoose.Types.ObjectId(k));
  const auditTargets = [...requestIds, ...itemIds, ...kidOids, fam._id];
  await Promise.all([
    PhotoGiftRequest.collection.deleteMany({ kidId: { $in: kidOids } }),
    PendingFileDelete.collection.deleteMany({ kidId: { $in: kidOids } }),
    Item.collection.deleteMany({ $or: [{ _id: { $in: itemIds } }, { storeId }] }),
    WishListItem.collection.deleteMany({ $or: [{ _id: { $in: wishIds } }, { familyId: fam._id }] }),
    AuditLog.collection.deleteMany({ $or: [{ targetId: { $in: auditTargets } }, { actorUserId: user._id }] }),
    Kid.collection.deleteMany({ familyId: fam._id }),
    Family.collection.deleteOne({ _id: fam._id }),
    User.collection.deleteOne({ _id: user._id }),
  ]);
  await restore();
  const left = (await PhotoGiftRequest.collection.countDocuments({ kidId: { $in: kidOids } })) + (await Item.collection.countDocuments({ storeId })) + (await Kid.collection.countDocuments({ familyId: fam._id })) + (await PendingFileDelete.collection.countDocuments({ kidId: { $in: kidOids } }));
  check("cleanup: nothing left behind", left === 0);
  await restoreGiftWrap();
  await mongoose.disconnect();
}
process.exitCode = report();
