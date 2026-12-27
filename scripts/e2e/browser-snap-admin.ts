/**
 * Real-browser E2E (Edge) for Snap a Gift S5: the admin queue /photo-gifts ("Find it", approve, reject) plus the
 * service paths behind it (auto-add, Christmas Magic retry, parent's Yes/No, parent's max, expiry, re-price, seller
 * picture download + SSRF refusals, kill switch, season shut). Uses the FAKE vision client: NO real Anthropic call.
 *
 *   admin dev server on :3002 started WITH the fake (restart after model changes):
 *     cd apps/admin && SOS_FAKE_VISION=1 npm run dev
 *   node --conditions=react-server --env-file=apps/admin/.env.local scripts/e2e/browser-snap-admin.ts http://localhost:3002
 *
 * The season is frozen in December, so this OPENS it in the *_dev database only (this year's Season document) and
 * switches Snap a Gift on (PlatformSettings), saving and RESTORING both (and the "snapfind:" rate-limit counters) in
 * `finally`. Money is seeded as ledger + Payment rows 10 days old (backed Christmas Magic, snap-money.ts pattern).
 * Refuses any database whose name doesn't end in _dev. Removes everything it created.
 */
import { randomBytes, randomUUID } from "node:crypto";
import mongooseLib from "mongoose";
import sharp from "sharp";
import { chromium, type Page } from "playwright-core";
import { hitRateLimit } from "@repo/auth/rate-limit";
import { AuditLog, connectDb, Family, Item, Kid, Payment, PhotoGiftRequest, PlatformSettings, RateLimit, Season, Store, Transaction, User, WishListItem, withTransaction } from "@repo/db";
import {
  adminPhotoGiftQueue,
  approvePhotoGift,
  expirePhotoGifts,
  findForRequest,
  parentConfirmPhotoGift,
  retryReadyPhotoGifts,
  tryAddReady,
  type ApproveDeps,
} from "@repo/families/photo-gift-admin";
import { kidSnapTiles, parentSnapView, setSnapOptIn } from "@repo/families/photo-gifts";
import { PHOTO_GIFT_FIND_PER_ADMIN_HOUR } from "@repo/lib/limits";
import { PHOTO_GIFTS_CONSENT_VERSION, productKey } from "@repo/lib/photo-gifts";
import { calendarDateIn, getSeasonYear, isoDay } from "@repo/lib/season";
import { DAY_MS } from "@repo/lib/time";
import { processImage } from "@repo/storage/images";
import { ensureHouseStore, getHouseStoreId } from "@repo/stores/house-store";
import { getSeasonState } from "@repo/stores/season";
import { FAKE_FIND, fakeVisionClient } from "@repo/vision";
import { runPriceChecks } from "@repo/families/soft-price";
import { lockGiftsInSession } from "@repo/wishlists/engine";
import { adminPrivateWaiting } from "@repo/wishlists/favorites";
import { adminFulfilment } from "@repo/wishlists/fulfilment";
import { createMfaAdmin, makeChecks, noGiftWrap } from "./lib.ts";

const [base] = process.argv.slice(2);
if (!base) throw new Error("usage: browser-snap-admin.ts <adminUrl>");
const { check, report } = makeChecks();
const tag = randomBytes(4).toString("hex");
const year = getSeasonYear(new Date());
const oid = () => new mongooseLib.Types.ObjectId();

const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
// Gift wrapping fee off for this run (its amounts are plain prices); put back last in `finally`. See lib.ts.
const restoreGiftWrap = await noGiftWrap();
await Store.init(); // the "one house store" unique index must exist before seeding

// ── Save what we change (restored in finally) ────────────────────────────────────────────────────────────────────
const savedSeason = await Season.collection.findOne({ year });
const savedSettings = await PlatformSettings.collection.findOne({ key: "platform" });
const savedFindLimits = await RateLimit.collection.find({ key: { $regex: "^(snapfind:|upclookup:)" } }).toArray();
const restore = async () => {
  await Season.collection.deleteOne({ year });
  if (savedSeason) await Season.collection.insertOne(savedSeason);
  await PlatformSettings.collection.deleteOne({ key: "platform" });
  if (savedSettings) await PlatformSettings.collection.insertOne(savedSettings);
  await RateLimit.collection.deleteMany({ key: { $regex: "^(snapfind:|upclookup:)" } });
  if (savedFindLimits.length) await RateLimit.collection.insertMany(savedFindLimits);
};
const inDays = (d: number) => isoDay(calendarDateIn(new Date(Date.now() + d * DAY_MS)));
const switchTo = (on: boolean) => PlatformSettings.collection.updateOne({ key: "platform" }, { $set: { key: "platform", photoGiftsEnabled: on } }, { upsert: true });
await Season.collection.updateOne({ year }, { $set: { year, freezeDate: inDays(20), forceFrozen: false }, $unset: { closeDate: "" } }, { upsert: true });
await switchTo(true);
if ((await getSeasonState()).phase !== "open") {
  await restore();
  throw new Error("could not open the season in the dev DB today (try again on another day)");
}

const startedAt = new Date();
// Barcode on Elf Shop items (docs/plans/upc-match.md): this script's requests carry the FIXED fake barcode number (the
// fake barcode database only knows that one). Section 3 saves it on a public Elf Shop item, so no item may hold it
// before we start, and none may keep it afterwards (also run in `finally`): browser-snap, browser-snap-early and
// ux-snap-walk snap the same number on this shared dev database.
const FIXED_UPC = "036000291452";
const unbindFixedUpc = () => Item.collection.updateMany({ upc: FIXED_UPC }, { $unset: { upc: "" } });
await unbindFixedUpc();
// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────────────────────────
const houseBefore = await getHouseStoreId();
const house = await ensureHouseStore();
const houseId = house.storeId;
const admin = await createMfaAdmin(`e2e-snapadmin-${tag}@spiritofsanta.test`);
const parentUser = await User.create({ email: `e2e-snapadmin-parent-${tag}@spiritofsanta.test`, passwordHash: "x".repeat(60), role: "parent", status: "active" });
const fam = await Family.create({ ownerUserId: parentUser._id, familyName: `Elf${tag}`, consent: { version: "test", acceptedAt: new Date() } });
await User.updateOne({ _id: parentUser._id }, { $set: { familyId: fam._id } });
const parent = { id: String(parentUser._id), familyId: String(fam._id) };
const kids: mongooseLib.Types.ObjectId[] = [];
const piIds: string[] = [];
const consent = { enabledAt: new Date(), consentVersion: PHOTO_GIFTS_CONSENT_VERSION, byUserId: parentUser._id };
const mkKid = async (name: string, extra: Record<string, unknown> = {}) => {
  const k = await Kid.create({ familyId: fam._id, firstName: `${name}${tag}`, birthYear: 2017, displayName: `${name[0]}.`, registration: { status: "registered", registeredAt: new Date(), method: "card" }, photoGifts: consent, ...extra });
  kids.push(k._id);
  return String(k._id);
};
/** Backed Christmas Magic: a tip 10 days old (past the 7-day hold), ledger row + balance (snap-money.ts pattern). */
const credit = async (kidId: string, cp: number) => {
  const at = new Date(Date.now() - 10 * DAY_MS);
  const pi = `pi_e2esnapadm${randomBytes(6).toString("hex")}`;
  piIds.push(pi);
  const cents = Math.ceil((cp * 150) / 100);
  await Payment.collection.insertOne({ stripePaymentIntentId: pi, livemode: false, purpose: "tip", status: "succeeded", seasonYear: year, kidId: new mongooseLib.Types.ObjectId(kidId), familyId: fam._id, fulfilment: "credited", pointsCreditedCentipoints: cp, amountCents: cents, currency: "usd", refundedCents: 0, succeededAt: at, createdAt: at, updatedAt: at });
  await Transaction.collection.insertOne({ kidId: new mongooseLib.Types.ObjectId(kidId), familyId: fam._id, seasonYear: year, type: "earn_tip", amountCentipoints: cp, cents, stripePaymentIntentId: pi, idempotencyKey: `stripe:pi:${pi}`, createdAt: at });
  await Kid.updateOne({ _id: kidId }, { $inc: { availableCentipoints: cp } });
};
const AI = { category: "toy", screenPhoto: false, brand: "LEGO", productName: "City Fire Station", visibleIdentifiers: ["60320"], upc: FIXED_UPC, ageGrade: "6_8", confidence: "high" };
const mkRequest = async (kidId: string, extra: Record<string, unknown> = {}) => {
  const [r] = await PhotoGiftRequest.create([{ familyId: fam._id, kidId, seasonYear: year, status: "pending_admin", ai: AI, ...extra }]);
  return String(r!._id);
};
const req = (id: string) => PhotoGiftRequest.findById(id).select("+listing.url").lean();
const audits = (id: string, action: string) => AuditLog.countDocuments({ targetId: id, action });
const PRICE = 11879; // ceil((9999 + 800) × 1.10)
const TODAY = isoDay(calendarDateIn(new Date()));
const input = (over: Record<string, unknown> = {}) => ({
  mode: "approve",
  ageSuitable: true,
  notBlocked: true,
  recallCheckedOn: TODAY,
  retailer: "lego",
  productUrl: FAKE_FIND.good[0].url,
  title: "LEGO City Fire Station",
  titleEs: "Estación de bomberos LEGO City",
  listPriceCents: 9999,
  taxShipCents: 800,
  imageUrl: "",
  exactMatch: true,
  shareFavorite: true,
  ...over,
});

// Children: one per path. All opted in to the CURRENT wording.
const kExact = await mkKid("Ava"); // UI: Find it → Use this → approve exact → auto-added
const kNeeds = await mkKid("Ben"); // exact, not covered → ready_needs_magic → retry after a tip
const kYes = await mkKid("Cal"); // close match → parent's Yes → added
const kNo = await mkKid("Dot"); // close match with a picture (fake download) → parent's No
const kMax = await mkKid("Eli", { photoGiftMaxCents: 5000 }); // over the parent's max → rejected
const kReject = await mkKid("Fay"); // UI reject → parent note, nothing for the child
const kOld = await mkKid("Gus"); // expiry + re-price
const kOpt = await mkKid("Hal"); // S5 review: approved, then the parent turns Snap a Gift off → item archived
const kTile = await mkKid("Ivy"); // S5 review: covered / stale ready requests show "checking", not "Needs 0 more"
await credit(kExact, 15_000);
await credit(kNeeds, 5_000);
await credit(kYes, 15_000);
await credit(kNo, 15_000);
await credit(kMax, 15_000);
await credit(kOld, 15_000);
await credit(kTile, 15_000);
const rExact = await mkRequest(kExact);
const rReject = await mkRequest(kReject);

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
const rowOf = (id: string) => page.locator(`main:visible li[data-testid="photo-request"][data-id="${id}"]`);

try {
  // ── 0. Admin only ──────────────────────────────────────────────────────────────────────────────────────────────
  await page.goto(`${base}/photo-gifts`);
  await page.waitForURL(/\/signin/, { timeout: 60_000 }).catch(() => {});
  check("signed-out visitor is sent to sign-in from /photo-gifts", page.url().includes("/signin"));
  await hydrated(page);
  await page.fill('[name="email"]', admin.email);
  await page.fill('[name="password"]', admin.password);
  await page.fill('[name="code"]', await admin.nextCode());
  await page.click("main:visible button[type=submit]");
  await page.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });
  await page.goto(`${base}/photo-gifts`);
  await hydrated(page);
  check("nav has the Snap a Gift link", (await page.locator('nav a[href$="/photo-gifts"]').count()) > 0);

  // ── 1. The queue row: AI words, the child's AGE (never a name: plan §7, S5 review), backed Christmas Magic ─────
  const row = rowOf(rExact);
  check("queue shows the waiting request", (await row.count()) === 1);
  const rowText = await row.innerText();
  check("row shows the AI's product words", rowText.includes("LEGO City Fire Station"), rowText.slice(0, 200));
  const age = year - 2017;
  // Barcode first (2026-12-25): the checked number is on the row, so the admin can compare it with the product page.
  check("row shows the barcode number from the child's picture", (await row.locator('[data-testid="ai-upc"]').getAttribute("data-upc")) === "036000291452" && (await row.locator('[data-testid="ai-upc"]').innerText()).includes("Barcode (UPC): 036000291452"));
  check("row shows the child's age and NO first name or family name", (await row.locator('[data-testid="who"]').innerText()).includes(`Age ${age}`) && !rowText.includes(`Ava${tag}`) && !rowText.includes(`Elf${tag}`), rowText.slice(0, 200));
  check("row shows the child's backed Christmas Magic (150)", (await row.locator('[data-testid="backed"]').innerText()).includes("150"));
  check("no Elf Shop item holds this barcode yet: the row has no 'already saved' line", (await row.locator('[data-testid="barcode-held"]').count()) === 0);

  // ── 2. The store search (2026-12-26: it runs by itself; here also "Search again"; fake: pauses once, then 5 rows of which 3 are dropped) ─────────────────────────────────────────
  await row.locator('[data-testid="store-option"]').first().waitFor({ timeout: 60_000 });
  await row.getByRole("button", { name: "Search again" }).click();
  for (let i = 0; i < 60 && !(await AuditLog.exists({ targetId: rExact, action: "photo_gift.find", actorUserId: admin.id })); i++) await page.waitForTimeout(500);
  // Barcode database (UPCitemdb; the dev server answers with its fake): the admin sees what the number is, as a hint.
  const says = row.locator('[data-testid="ai-upc-title"]');
  await says.waitFor({ timeout: 30_000 });
  check("Find it shows what the barcode database says the number is", (await says.innerText()).includes("Acme Toys Robot Builder Kit 500"));
  const looked = await PhotoGiftRequest.findOne({ kidId: kExact }).select("ai").lean();
  check("the lookup answer is kept on the request (asked once)", looked?.ai?.upcTitle === "Robot Builder Kit 500" && looked.ai.upcBrand === "Acme Toys" && looked.ai.upcCheckedAt instanceof Date);
  const urls = await row.locator('[data-testid="candidate-url"]').evaluateAll((els) => els.map((e) => (e as HTMLAnchorElement).href));
  check("Find it shows exactly the 2 allowlisted suggestions", JSON.stringify(urls) === JSON.stringify(FAKE_FIND.good.map((g) => g.url)), JSON.stringify(urls));
  const html = await page.content();
  check("look-alike / wrong-retailer / http-picture suggestions never reach the page", !html.includes("evil.example") && !html.includes("A-1") && !html.includes("A-2"));
  const findAudit = await AuditLog.findOne({ targetId: rExact, action: "photo_gift.find", actorUserId: admin.id }).lean<{ actorUserId: unknown; details: { count: number; dropped: number; outcome: string; resumes: number } }>();
  check("photo_gift.find audited by the admin with counts only", !!findAudit && String(findAudit.actorUserId) === admin.id && findAudit.details.count === 2 && findAudit.details.dropped === 3 && findAudit.details.resumes === 1, JSON.stringify(findAudit?.details));

  // ── 3. The long form (the one-confirm way is browser-snap-onetap.ts): prefilled form → approve (exact) → auto-added, fully funded ─────────────────────────────────
  await row.getByRole("button", { name: "Not exactly this? Change the details" }).click();
  const form = row.locator('[data-testid="approve-form"]');
  check("Use this prefills retailer, link and name", (await form.locator('[name="retailer"]').inputValue()) === "lego" && (await form.locator('[name="productUrl"]').inputValue()) === FAKE_FIND.good[0].url && (await form.locator('[name="title"]').inputValue()) === FAKE_FIND.good[0].title);
  // S5 review: the page price is web-page text (untrusted): a hint only, the admin types the price.
  check("Use this does NOT fill the price; the page price is a hint", (await form.locator('[name="listPrice"]').inputValue()) === "" && (await form.innerText()).includes("The page said $99.99"));
  check("the 3 required checks start unticked / empty", !(await form.locator('[name="ageSuitable"]').isChecked()) && !(await form.locator('[name="notBlocked"]').isChecked()) && (await form.locator('[name="recallCheckedOn"]').inputValue()) === "");
  check("the form says what it was rendered for (approve)", (await form.locator('input[name="mode"]').inputValue()) === "approve");
  check("Share as a Kids' favorite is on by default", await form.locator('[name="shareFavorite"]').isChecked());
  // Barcode on the Elf Shop item: an explicit tick, never pre-ticked. The box sends "yes"; the number is only in the label.
  const bind = form.locator('input[name="bindBarcode"]');
  check("the approve form offers 'Save barcode … on the Elf Shop item', UNTICKED, showing the number", (await bind.count()) === 1 && !(await bind.isChecked()) && (await form.locator('[data-testid="bind-barcode"]').innerText()).includes(`Save barcode ${FIXED_UPC}`));
  check("the tick sends only 'yes': no form field carries the barcode number", (await bind.getAttribute("value")) === "yes" && (await form.locator("input, select, textarea").evaluateAll((els, n) => els.every((e) => !String((e as HTMLInputElement).value).includes(n)), FIXED_UPC)));
  const pubFilter = { storeId: new mongooseLib.Types.ObjectId(houseId), seasonYear: year, productKey: productKey(FAKE_FIND.good[0].url), privateForKidId: null, "favorite.source": { $exists: true } };
  // An older run may have left this product's public listing behind; if an admin un-shared it, an approval leaves it alone.
  const pubBefore = await Item.collection.findOne(pubFilter, { projection: { status: 1 } });
  const expectBound = pubBefore?.status === "archived" ? "unshared" : "bound";
  await bind.check();
  // No Blob token locally: approve without the picture here (the picture path is tested below with a fake upload).
  await form.locator('[name="imageUrl"]').fill("");
  await form.locator('[name="listPrice"]').fill("99.99");
  await form.locator('[name="taxShip"]').fill("8.00");
  await form.locator('[name="exactMatch"]').check();
  await form.locator('[name="ageSuitable"]').check();
  await form.locator('[name="notBlocked"]').check();
  await form.locator('[name="recallCheckedOn"]').fill(TODAY);
  await form.getByRole("button", { name: "Approve and price" }).click();
  await page.locator(`main:visible [data-testid="recent-row"][data-id="${rExact}"]`).waitFor({ timeout: 60_000 });
  const after = await req(rExact);
  check("approved exact match was added at once", after?.status === "added", after?.status);
  check("server price = ceil((99.99 + 8.00) × 1.10) = $118.79", after?.listing?.priceCents === PRICE && after?.listing?.bufferBps === 1000, String(after?.listing?.priceCents));
  check("listing keeps the admin's link + the Kids' favorite tick", after?.listing?.url === FAKE_FIND.good[0].url && after?.listing?.shareFavorite === true && after?.listing?.exactMatch === true);
  const item = await Item.findById(String(after?.itemId)).lean<{ storeId: unknown; privateForKidId: unknown; photoRequestId: unknown; priceCents: number; inventory: number; status: string; retailer: string; productUrl: string; nameEs?: string }>();
  // inventory 1 at approval; the add RESERVED it (0 left), as for any fully funded gift.
  check("a PRIVATE item for this child in the house store, priced by the server (its one unit reserved)", !!item && String(item.storeId) === houseId && String(item.privateForKidId) === kExact && String(item.photoRequestId) === rExact && item.priceCents === PRICE && item.inventory === 0 && item.status === "active" && item.retailer === "lego");
  const wish = await WishListItem.findById(String(after?.wishListItemId)).lean<{ _id: unknown; kidId: unknown; familyId: unknown; seasonYear: number; status: string; fundedCentipoints: number; costCentipoints: number; photoRequestId?: unknown }>();
  check("the wish is fully funded at once and remembers its request", wish?.status === "fully_funded" && wish.fundedCentipoints === PRICE && String(wish.photoRequestId) === rExact);
  check("approve + add audited", (await audits(rExact, "photo_gift.approve")) === 1 && (await audits(rExact, "photo_gift.add")) === 1);
  // ── 3b. The barcode tick (docs/plans/upc-match.md Part A) ─────────────────────────────────────────────────────
  const pubItem = await Item.collection.findOne(pubFilter, { projection: { upc: 1, status: 1 } });
  const pubId = String(pubItem?._id ?? "");
  const bindAudit = await AuditLog.findOne({ action: "photo_gift.approve", targetId: rExact }).lean<{ details: Record<string, unknown> }>();
  check(`the approve audit row records the barcode outcome (${expectBound}) and never the number`, bindAudit?.details.barcodeBound === expectBound && !JSON.stringify(bindAudit?.details).includes(FIXED_UPC), JSON.stringify(bindAudit?.details.barcodeBound));
  if (expectBound === "bound") {
    check("ticked + exact + shared → the PUBLIC Elf Shop item carries the request's barcode number", pubItem?.upc === FIXED_UPC, JSON.stringify(pubItem));
    const setAudit = await AuditLog.findOne({ action: "shop.barcode", targetId: pubId }).lean<{ actorUserId: unknown; details: Record<string, unknown> }>();
    check("shop.barcode audited by the admin: op set, via approve, the request id, and NO number", !!setAudit && String(setAudit.actorUserId) === admin.id && setAudit.details.op === "set" && setAudit.details.via === "approve" && setAudit.details.requestId === rExact && !JSON.stringify(setAudit.details).includes(FIXED_UPC), JSON.stringify(setAudit?.details));
  } else {
    check("an un-shared public listing is left alone by the approval: no barcode on it", !pubItem?.upc, JSON.stringify(pubItem));
  }
  check("the child's PRIVATE item never carries a barcode", !(await Item.collection.findOne({ _id: new mongooseLib.Types.ObjectId(String(after?.itemId)) }, { projection: { upc: 1 } }))?.upc && (await Item.collection.countDocuments({ privateForKidId: { $in: kids }, upc: { $exists: true } })) === 0);
  if (expectBound === "bound") {
    // The other waiting request carries the same barcode: its row now says the number is already on a shop item.
    const heldLine = rowOf(rReject).locator('[data-testid="barcode-held"]');
    await heldLine.waitFor({ timeout: 60_000 }).catch(() => {});
    check("a waiting request with the same barcode now says it is already saved on an Elf Shop item", (await heldLine.count()) === 1 && (await heldLine.getAttribute("data-item")) === pubId && (await heldLine.innerText()).includes("already saved on an Elf Shop item"));
  }
  const apAudit = await AuditLog.findOne({ targetId: rExact, action: "photo_gift.approve" }).lean<{ details: { ageSuitable?: boolean; notBlocked?: boolean; recallCheckedOn?: string } }>();
  check("the approve audit row + listing record the 3 checks", apAudit?.details.ageSuitable === true && apAudit.details.notBlocked === true && apAudit.details.recallCheckedOn === TODAY && after?.listing?.recallCheckedOn === TODAY, JSON.stringify(apAudit?.details));
  check("recent list says Added", (await page.locator(`main:visible [data-testid="recent-row"][data-id="${rExact}"]`).getAttribute("data-status")) === "added");
  // Locked (Christmas Magic spent) → on the admin's "To buy online" list (S3).
  if (wish) await withTransaction((s) => lockGiftsInSession([wish], s, new Date()));
  const f = await adminFulfilment(admin.id);
  check("after the lock it is on To buy online", f.toBuyOnline.rows.some((r) => r.id === String(wish?._id)));

  // ── 4. Reject from the page → parent note + nothing for the child ─────────────────────────────────────────────
  const rrow = rowOf(rReject);
  await rrow.locator('[data-testid="reject-form"] select[name="reason"]').selectOption("not_found");
  await rrow.getByRole("button", { name: "Close it" }).click();
  await page.locator(`main:visible [data-testid="recent-row"][data-id="${rReject}"]`).waitFor({ timeout: 60_000 });
  const rj = await req(rReject);
  check("rejected with the admin's reason, closedAt + purgeAt set", rj?.status === "rejected" && rj.rejectReason === "not_found" && !!rj.closedAt && !!rj.purgeAt);
  check("reject audited", (await audits(rReject, "photo_gift.reject")) === 1);
  const view = await parentSnapView(parent);
  check("the parent sees a 'couldn't get this one' note", view.notes.some((n) => n.id === rReject));
  check("the child sees nothing for it", (await kidSnapTiles(parent, kReject)).length === 0);

  // ── 5. Not covered yet → ready_needs_magic → daily retry after a tip ──────────────────────────────────────────
  const rNeeds = await mkRequest(kNeeds);
  const a1 = await approvePhotoGift(admin.id, rNeeds, input());
  check("exact match, not enough backed Magic → waits (needsMagic)", a1.ok && a1.outcome === "needsMagic", JSON.stringify(a1));
  check("no barcode tick → nothing about barcodes happens (none)", a1.ok && a1.barcodeBound === "none");
  check("request is ready_needs_magic", (await req(rNeeds))?.status === "ready_needs_magic");
  const tiles = await kidSnapTiles(parent, kNeeds);
  check("the child's tile says how much Christmas Magic is still needed", tiles.length === 1 && tiles[0]!.kind === "needsMagic" && tiles[0]!.needCentipoints === PRICE - 5000, JSON.stringify(tiles));
  check("the parent area lists it under 'Waiting for Christmas Magic' (S5 review)", (await parentSnapView(parent)).waiting.some((w) => w.id === rNeeds && w.priceCents === PRICE));
  // S5 review: a form rendered for "approve" (stale tab) can't re-price a request another admin already priced.
  const stalePrice = (await req(rNeeds))?.listing?.priceCents;
  const staleTab = await approvePhotoGift(admin.id, rNeeds, input({ listPriceCents: 1000, exactMatch: false }));
  check("a stale 'approve' tab on an already-priced request → changed, nothing written", !staleTab.ok && staleTab.error === "changed" && (await req(rNeeds))?.listing?.priceCents === stalePrice, JSON.stringify(staleTab));
  const freshReprice = await approvePhotoGift(admin.id, rNeeds, input({ mode: "reprice", seenItemId: String((await req(rNeeds))?.itemId), listPriceCents: 1000 }));
  check("a re-price of a FRESH price is refused (changed)", !freshReprice.ok && freshReprice.error === "changed", JSON.stringify(freshReprice));
  const q1 = await adminPhotoGiftQueue();
  check("queue lists it under 'waiting for Christmas Magic'", q1.rows.some((r) => r.id === rNeeds && r.status === "ready_needs_magic" && r.listing?.priceCents === PRICE));
  check("retry while still short: nothing added", (await retryReadyPhotoGifts(new Date(), { kidIds: [kNeeds] })).added === 0);
  await credit(kNeeds, 10_000);
  const retry = await retryReadyPhotoGifts(new Date(), { kidIds: [kNeeds] });
  check("daily retry adds it once covered", retry.added === 1 && (await req(rNeeds))?.status === "added", JSON.stringify(retry));
  check("added by the daily job (no actor)", !!(await AuditLog.findOne({ targetId: rNeeds, action: "photo_gift.add", actorUserId: null }).lean()));

  // ── 6. Close match → the parent's Yes ─────────────────────────────────────────────────────────────────────────
  const rYes = await mkRequest(kYes);
  const upcsBefore = await Item.collection.countDocuments({ upc: FIXED_UPC });
  const a2 = await approvePhotoGift(admin.id, rYes, input({ exactMatch: false, bindBarcode: true }));
  check("close match → asks the parent", a2.ok && a2.outcome === "askParent" && (await req(rYes))?.status === "pending_parent");
  // A close match is, by definition, not the product the barcode names: the tick is ignored and nothing is bound.
  check("barcode tick on a CLOSE match → skipped, no item gains the number", a2.ok && a2.barcodeBound === "skipped" && (await Item.collection.countDocuments({ upc: FIXED_UPC })) === upcsBefore, JSON.stringify(a2));
  check("the parent area lists it for Yes/No with the admin's name + price", (await parentSnapView(parent)).confirm.some((c) => c.id === rYes && c.priceCents === PRICE && c.titleEs === "Estación de bomberos LEGO City"));
  check("the child's tile says a grown-up needs to say yes", (await kidSnapTiles(parent, kYes)).some((t) => t.kind === "grownUp"));
  const other = await parentConfirmPhotoGift({ id: admin.id, familyId: String(oid()) }, rYes, true);
  check("another family can't answer it", !other.ok);
  const yes = await parentConfirmPhotoGift(parent, rYes, true);
  check("parent's Yes adds it (covered)", yes.ok && yes.outcome === "added" && (await req(rYes))?.status === "added", JSON.stringify(yes));
  check("Yes audited as parent_confirm", (await AuditLog.countDocuments({ targetId: rYes, action: "photo_gift.parent_confirm", actorUserId: parentUser._id })) === 1);
  check("a second Yes does nothing", !(await parentConfirmPhotoGift(parent, rYes, true)).ok);

  // ── 7. Seller picture: SSRF refusals, then a (fake) download + upload, then the parent's No ────────────────────
  const rNo = await mkRequest(kNo);
  const IMG = "https://www.lego.com/cdn/cs/set/assets/fake/60320.png";
  const png = await sharp({ create: { width: 40, height: 30, channels: 3, background: { r: 200, g: 30, b: 30 } } }).png().toBuffer();
  const fetched: string[] = [];
  const fakeUpload: ApproveDeps["upload"] = async (file, { folder, ownerId }) => {
    await processImage(file); // the SAME clean-up the real upload runs (magic bytes, re-encode, metadata gone)
    const pathname = `${folder}/${ownerId}/${randomUUID()}.webp`;
    return { url: `https://e2efakeblob.public.blob.vercel-storage.com/${pathname}`, pathname };
  };
  const okFetch: ApproveDeps["fetchImpl"] = async (u) => {
    fetched.push(u);
    return new Response(new Uint8Array(png), { status: 200, headers: { "content-type": "image/png" } });
  };
  const s1 = await approvePhotoGift(admin.id, rNo, input({ exactMatch: false, imageUrl: "https://169.254.169.254/latest/meta-data" }), { fetchImpl: okFetch, upload: fakeUpload });
  check("SSRF: a picture link off the retailer's hosts is refused by the form check (nothing fetched)", !s1.ok && s1.error === "invalid" && fetched.length === 0);
  const s2 = await approvePhotoGift(admin.id, rNo, input({ exactMatch: false, imageUrl: "http://www.lego.com/x.png" }), { fetchImpl: okFetch, upload: fakeUpload });
  check("SSRF: http picture link refused", !s2.ok && s2.error === "invalid" && fetched.length === 0);
  const redirectFetch: ApproveDeps["fetchImpl"] = async (u) => {
    fetched.push(u);
    return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" } });
  };
  const s3 = await approvePhotoGift(admin.id, rNo, input({ exactMatch: false, imageUrl: IMG }), { fetchImpl: redirectFetch, upload: fakeUpload });
  check("SSRF: a redirect off the allowlist is refused (only the first hop fetched)", !s3.ok && s3.error === "image" && s3.detail === "redirect_not_allowed" && fetched.length === 1, JSON.stringify(s3));
  const junkFetch: ApproveDeps["fetchImpl"] = async () => new Response("<html>not a picture</html>", { status: 200, headers: { "content-type": "image/png" } });
  const s4 = await approvePhotoGift(admin.id, rNo, input({ exactMatch: false, imageUrl: IMG }), { fetchImpl: junkFetch, upload: fakeUpload });
  check("a 'picture' that isn't one is refused by the image check", !s4.ok && s4.error === "image", JSON.stringify(s4));
  check("refused approvals changed nothing", (await req(rNo))?.status === "pending_admin" && !(await req(rNo))?.itemId);
  const withPic = await approvePhotoGift(admin.id, rNo, input({ exactMatch: false, imageUrl: IMG }), { fetchImpl: okFetch, upload: fakeUpload });
  const rn = await req(rNo);
  const picItem = await Item.findById(String(rn?.itemId)).lean<{ photo?: { pathname: string } }>();
  check("allowed picture: downloaded, cleaned, stored under items/<house store>", withPic.ok && !!picItem?.photo?.pathname.startsWith(`items/${houseId}/`) && rn?.listing?.imagePathname === picItem?.photo?.pathname);
  const no = await parentConfirmPhotoGift(parent, rNo, false);
  const rn2 = await req(rNo);
  check("parent's No closes it (parent_declined) and archives the private item", no.ok && rn2?.status === "rejected" && rn2.rejectReason === "parent_declined" && (await Item.findById(String(rn?.itemId)).lean<{ status: string }>())?.status === "archived");
  check("a declined one is NOT shown as 'couldn't get it'", !(await parentSnapView(parent)).notes.some((n) => n.id === rNo));

  // ── 8. Over the parent's highest price → rejected ─────────────────────────────────────────────────────────────
  const rMax = await mkRequest(kMax);
  // (Also ticks the barcode box: the shop item got its number in section 3, and an approval never overwrites one.)
  const a3 = await approvePhotoGift(admin.id, rMax, input({ bindBarcode: true }));
  if (expectBound === "bound") check("barcode tick when the shop item already has a number → kept (never overwritten), still exactly one holder", a3.ok && a3.barcodeBound === "kept" && (await Item.collection.countDocuments({ upc: FIXED_UPC })) === 1, JSON.stringify(a3));
  const rm = await req(rMax);
  check("over the parent's max → rejected (over_parent_max), nothing on the list", a3.ok && a3.outcome === "rejected" && rm?.status === "rejected" && rm.rejectReason === "over_parent_max" && !(await WishListItem.exists({ kidId: kMax })));

  // ── 9. Soft prices rule 8 (owner 2026-12-25): an OLD price needs no second manual pricing, and is never bought blind ─
  // A priced request whose price was captured 15 days ago (seeded by hand: approval always stamps "now"). The fake
  // page check reads the retail price from the link ("price-2500"): $25.00 + $2.00 tax/shipping + 10% = $29.70.
  const mkStale = async (kidId: string) => {
    const it = oid();
    await Item.collection.insertOne({ _id: it, storeId: new mongooseLib.Types.ObjectId(houseId), seasonYear: year, name: `Stale ${tag}`, priceCents: 2970, inventory: 1, status: "active", privateForKidId: new mongooseLib.Types.ObjectId(kidId), retailer: "lego", productUrl: `https://www.lego.com/en-us/product/stale-${tag}-${String(it).slice(-4)}-price-2500`, createdAt: new Date(), updatedAt: new Date() });
    const r = await mkRequest(kidId, { status: "ready_needs_magic", itemId: it, listing: { retailer: "lego", listPriceCents: 2500, taxShipCents: 200, bufferBps: 1000, priceCents: 2970, exactMatch: true, displayName: "Stale", capturedAt: new Date(Date.now() - 15 * DAY_MS) } });
    await Item.collection.updateOne({ _id: it }, { $set: { photoRequestId: new mongooseLib.Types.ObjectId(r) } });
    return { it, r };
  };
  // (a) The child has the Magic: the gift goes on the list with all of it and WAITS for a price check.
  const { it: waitItem, r: rW } = await mkStale(kOld);
  const waitRow = () => WishListItem.findOne({ kidId: kOld, itemId: waitItem }).lean<{ status: string; costCentipoints: number; fundedCentipoints: number; priceCheckSince?: Date; ref?: string }>();
  check("a 15-day-old price IS put on the list without a second pricing, but WAITS for its price check (not secured blind)",
    (await tryAddReady(rW)) === "added" && (await req(rW))?.status === "added" && ((w) => w?.status === "active" && w.fundedCentipoints === 2970 && w.costCentipoints === 2970 && !!w.priceCheckSince && !w.ref)(await waitRow()));
  check("…its item is queued for a priority check and the admin sees 'a child is waiting' for a private gift",
    !!(await Item.findById(waitItem).lean<{ soft?: { priorityAt?: Date } }>())?.soft?.priorityAt && (await adminPrivateWaiting()).some((p) => p.id === String(waitItem) && p.childrenWaiting === 1));
  const pc = await runPriceChecks(new Date(), { routine: "shop", client: fakeVisionClient(), itemIds: [String(waitItem)] });
  check("…the priority check reads its one page (old one-link private item) and the gift is secured at the validated price",
    pc.priority === 1 && pc.lookups === 1 && ((w) => w?.status === "fully_funded" && w.costCentipoints === 2970 && !!w.ref)(await waitRow()), JSON.stringify(pc));
  // (b) The manual re-price is still there (optional) for a request that is still waiting for Christmas Magic.
  const kPoor = await mkKid("Pip");
  const { it: staleItem, r: rS } = await mkStale(kPoor);
  check("a 15-day-old price without enough Christmas Magic just keeps waiting for Magic (needsMagic, never 'stale')", (await tryAddReady(rS)) === "needsMagic" && (await req(rS))?.status === "ready_needs_magic");
  await credit(kPoor, 15_000);
  check("the queue still marks the old price (a re-price is possible, not required)", (await adminPhotoGiftQueue()).rows.some((r) => r.id === rS && r.listing?.stale === true));
  check("re-price naming another item is refused (changed)", ((r) => !r.ok && r.error === "changed")(await approvePhotoGift(admin.id, rS, input({ mode: "reprice", seenItemId: String(oid()), listPriceCents: 2600 }))));
  check("an 'approve' form on a stale priced request is refused (changed)", ((r) => !r.ok && r.error === "changed")(await approvePhotoGift(admin.id, rS, input({ listPriceCents: 2600 }))));
  check("the queue row carries the item a re-price must name", (await adminPhotoGiftQueue()).rows.some((r) => r.id === rS && r.itemId === String(staleItem)));
  const rp = await approvePhotoGift(admin.id, rS, input({ mode: "reprice", seenItemId: String(staleItem), listPriceCents: 2600 }));
  check("re-price: new item, new price, then added", rp.ok && rp.outcome === "added" && (await req(rS))?.status === "added" && String((await req(rS))?.itemId) !== String(staleItem));
  check("re-price archived the old item", (await Item.findById(staleItem).lean<{ status: string }>())?.status === "archived");

  // ── 9b. S5 review: required checks, recall date, opt-out archives the item, honest child tiles ───────────────
  const rChk = await mkRequest(kOpt);
  check("approve without 'age-suitable' is refused", ((r) => !r.ok && r.error === "invalid")(await approvePhotoGift(admin.id, rChk, input({ ageSuitable: false }))));
  check("approve without 'not blocked' is refused", ((r) => !r.ok && r.error === "invalid")(await approvePhotoGift(admin.id, rChk, input({ notBlocked: false }))));
  check("a recall check older than 7 days is refused", ((r) => !r.ok && r.error === "recallCheck")(await approvePhotoGift(admin.id, rChk, input({ recallCheckedOn: inDays(-8) }))));
  check("a recall check dated in the future is refused", ((r) => !r.ok && r.error === "recallCheck")(await approvePhotoGift(admin.id, rChk, input({ recallCheckedOn: inDays(1) }))));
  check("refused checks changed nothing", (await req(rChk))?.status === "pending_admin" && !(await req(rChk))?.itemId);
  const optAp = await approvePhotoGift(admin.id, rChk, input({ exactMatch: false }));
  const optItem = String((await req(rChk))?.itemId);
  check("close match approved (pending_parent, live private item)", optAp.ok && (await Item.findById(optItem).lean<{ status: string }>())?.status === "active");
  await setSnapOptIn(parent, kOpt, false);
  check("parent turns Snap a Gift off → request cancelled AND its private item archived", (await req(rChk))?.status === "cancelled" && (await Item.findById(optItem).lean<{ status: string }>())?.status === "archived");
  check("opt-out audit counts the archived item", !!(await AuditLog.findOne({ targetId: kOpt, action: "photo_gift.optout", "details.archivedItems": 1 }).lean()));
  // Tiles: a ready request whose price backed Magic already covers, and a covered one with a stale price.
  const mkReady = async (capturedAt: Date) => {
    const it = oid();
    await Item.collection.insertOne({ _id: it, storeId: new mongooseLib.Types.ObjectId(houseId), seasonYear: year, name: `Tile ${tag}`, priceCents: 1000, inventory: 1, status: "active", privateForKidId: new mongooseLib.Types.ObjectId(kTile), retailer: "lego", productUrl: FAKE_FIND.good[0].url, createdAt: new Date(), updatedAt: new Date() });
    return mkRequest(kTile, { status: "ready_needs_magic", itemId: it, listing: { retailer: "lego", listPriceCents: 900, taxShipCents: 0, bufferBps: 1000, priceCents: 1000, exactMatch: true, displayName: "Tile", capturedAt } });
  };
  const tCovered = await mkReady(new Date());
  const tStale = await mkReady(new Date(Date.now() - 15 * DAY_MS));
  const tt = await kidSnapTiles(parent, kTile);
  check("covered but not added yet → 'checking', never 'Needs 0 more'", tt.find((x) => x.id === tCovered)?.kind === "checking", JSON.stringify(tt));
  check("stale price → 'checking'", tt.find((x) => x.id === tStale)?.kind === "checking", JSON.stringify(tt));
  check("no tile says it needs 0", !tt.some((x) => x.kind === "needsMagic" && x.needCentipoints <= 0));

  // ── 10. Expiry ────────────────────────────────────────────────────────────────────────────────────────────────
  const old = new Date(Date.now() - 15 * DAY_MS);
  const eAdmin = await mkRequest(kReject);
  await PhotoGiftRequest.collection.updateOne({ _id: new mongooseLib.Types.ObjectId(eAdmin) }, { $set: { createdAt: old } });
  const eFresh = await mkRequest(kReject);
  const eParent = await mkRequest(kReject, { status: "pending_parent", listing: { retailer: "lego", priceCents: 3000, capturedAt: old } });
  const eReady = await mkRequest(kReject, { status: "ready_needs_magic", listing: { retailer: "lego", priceCents: 3000, capturedAt: new Date(Date.now() - 31 * DAY_MS) } });
  const eReadyYoung = await mkRequest(kReject, { status: "ready_needs_magic", listing: { retailer: "lego", priceCents: 3000, capturedAt: old } });
  const ex = await expirePhotoGifts(new Date(), { kidIds: [kReject] });
  const st = async (id: string) => (await req(id))?.status;
  check("expiry: 15-day-old pending_admin / pending_parent and 31-day-old ready → expired", ex.expired === 3 && (await st(eAdmin)) === "expired" && (await st(eParent)) === "expired" && (await st(eReady)) === "expired", JSON.stringify(ex));
  check("expiry: a fresh request and a 15-day ready one stay", (await st(eFresh)) === "pending_admin" && (await st(eReadyYoung)) === "ready_needs_magic");
  check("expired ones have purgeAt + an audit row", !!(await req(eAdmin))?.purgeAt && (await audits(eAdmin, "photo_gift.expire")) === 1);
  check("expired ones show as notes to the parent", (await parentSnapView(parent)).notes.some((n) => n.id === eAdmin));
  const frozenNow = new Date(Date.now() + 21 * DAY_MS); // after this test season's freeze date
  check("season state at that moment is not open", (await getSeasonState(frozenNow)).phase !== "open");
  const ex2 = await expirePhotoGifts(frozenNow, { kidIds: [kReject] });
  check("at the freeze EVERYTHING still waiting expires", ex2.expired === 2 && (await st(eFresh)) === "expired" && (await st(eReadyYoung)) === "expired", JSON.stringify(ex2));

  // ── 11. Kill switch, season shut, rate limit ──────────────────────────────────────────────────────────────────
  const rSw = await mkRequest(kYes);
  await switchTo(false);
  check("switch off: approve refused", ((r) => !r.ok && r.error === "off")(await approvePhotoGift(admin.id, rSw, input())));
  check("switch off: Find it refused", ((r) => !r.ok && r.error === "off")(await findForRequest(admin.id, rSw, { client: fakeVisionClient() })));
  await page.goto(`${base}/photo-gifts`);
  // The queue streams in (Suspense): wait for the alert instead of reading the page at once.
  check("switch off: the page says so", await page.locator("main:visible").getByText("switched off").first().waitFor({ timeout: 60_000 }).then(() => true, () => false));
  await switchTo(true);
  check("season shut: approve refused", ((r) => !r.ok && r.error === "seasonClosed")(await approvePhotoGift(admin.id, rSw, input({ recallCheckedOn: isoDay(calendarDateIn(frozenNow)) }), { now: frozenNow })));
  for (let i = 1; i < PHOTO_GIFT_FIND_PER_ADMIN_HOUR; i++) await hitRateLimit(`snapfind:admin:${admin.id}`, 10_000, 3600);
  check("Find it is rate-limited per admin", ((r) => !r.ok && r.error === "limit")(await findForRequest(admin.id, rSw, { client: fakeVisionClient() })));
  check("bad input refused (Zod): link of another retailer", ((r) => !r.ok && r.error === "invalid")(await approvePhotoGift(admin.id, rSw, input({ retailer: "target" }))));

  // ── 12. Spanish page ──────────────────────────────────────────────────────────────────────────────────────────
  await page.goto(`${base}/es/photo-gifts`);
  await hydrated(page);
  check("Spanish page title", (await page.locator("main:visible h1").innerText()).includes("Foto de un regalo"));
  const esNav = await page.locator('nav a[href$="/photo-gifts"]').allTextContents();
  check("Spanish nav label", esNav.some((x) => x.includes("Foto de un regalo")), JSON.stringify(esNav));
  check("no page errors in the browser", errors.length === 0, errors.join(" | "));
} catch (e) {
  check("ran to the end", false, e instanceof Error ? e.message.split("\n")[0] : String(e));
} finally {
  await browser.close();
  await unbindFixedUpc(); // never leave the fixed fake barcode on a shop item of the shared dev database
  const reqIds = (await PhotoGiftRequest.collection.find({ familyId: fam._id }).project({ _id: 1 }).toArray()).map((r) => r._id);
  await WishListItem.collection.deleteMany({ kidId: { $in: kids } });
  await Transaction.collection.deleteMany({ kidId: { $in: kids } });
  await Payment.collection.deleteMany({ stripePaymentIntentId: { $in: piIds } });
  await Item.collection.deleteMany({ privateForKidId: { $in: kids } });
  // S6: approvals with "Share as a Kids' favorite" also made (or refreshed) the product's PUBLIC house listing.
  // Remove the ones this run created (an older listing of the same product, from another run, is left alone).
  await Item.collection.deleteMany({ storeId: new mongooseLib.Types.ObjectId(houseId), privateForKidId: null, "favorite.source": "request", createdAt: { $gte: startedAt } });
  await PhotoGiftRequest.collection.deleteMany({ familyId: fam._id });
  await AuditLog.collection.deleteMany({ $or: [{ actorUserId: { $in: [parentUser._id, new mongooseLib.Types.ObjectId(admin.id)] } }, { targetId: { $in: [...kids, ...reqIds] } }] });
  if (!houseBefore) await Store.collection.deleteOne({ _id: new mongooseLib.Types.ObjectId(houseId) });
  await Kid.collection.deleteMany({ _id: { $in: kids } });
  await Family.collection.deleteOne({ _id: fam._id });
  await User.collection.deleteMany({ _id: { $in: [parentUser._id, new mongooseLib.Types.ObjectId(admin.id)] } });
  await RateLimit.collection.deleteMany({ key: `snapfind:admin:${admin.id}` });
  await restore();
  await restoreGiftWrap();
  await mongoose.disconnect();
}
process.exit(report());
