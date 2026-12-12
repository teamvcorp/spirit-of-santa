/**
 * Real-browser E2E (Edge): /donate is open ALL YEAR (owner 2026-12-12, plan docs/plans/donate-year-round.md).
 *
 *   family dev server (Stripe TEST keys), then:
 *   node --conditions=react-server --env-file=apps/family/.env.local scripts/e2e/browser-donate-year-round.ts http://localhost:3010
 *
 * Proves, on a *_dev database only:
 *  1. FROZEN (from the freeze date on): the page shows the next-Christmas copy + its share-out day (EN + ES), the home
 *     Secret Santa card says so, and a REAL test-mode checkout is labelled pool Y+1 (sos_pool) with a 23.5 h expiry.
 *  2. The webhook stamps Payment.seasonYear = Y+1 for it; this season's split preview and pools never include it,
 *     next Christmas's pools do (same cleanHeldDonations rule as the split / season end).
 *  3. Webhook safety: a forged "this season" label, an old checkout time reused, and a pre-2026-12-12 checkout
 *     (no label) are each handled as documented (review / review / recomputed); a Nov 30 gift whose webhook comes late
 *     stays in this season's pool.
 *  4. OPEN (simulated: freeze moved to tomorrow): this-Christmas copy, checkout labelled pool Y, expires by the freeze.
 *  5. CLOSED (Dec 26-31, simulated) still takes gifts; the emergency force-freeze PAUSES the form.
 *  6. The two choices (owner 2026-12-12): "whole program" (GENERAL fund: unrestricted, never split, no fee) is the
 *     default; "kids near me" (ZIP). The ZIP box is pre-filled from a signed-in parent's Family.zip, from Vercel's
 *     US IP headers, and never for a plain local visitor. Legacy all-kids gifts (no designation) still split; a
 *     store's gift without a ZIP stays all-kids; a designation that doesn't match the checkout is held for review.
 *  7. Review fixes (2026-12-12): switching the choice UNTICKS the acknowledgment and the form says which wording it
 *     showed (the server refuses a mismatch; each wording has its own version); the payment moment (paidAt) dates the
 *     receipt; a refund ADDS to the review reason and leaves the public total; the admin decision service
 *     (decideDonationReview, M1): refunded/disputed = keep only, compare-and-set on what was seen, release to pool with
 *     the recomputed year + receipt + audit, a WON dispute released to the general fund and counted again.
 * Restores the Season document + platform settings exactly; deletes its payments/events/receipts; expires sessions.
 * Why the payment itself is a signed test event: the embedded card form isn't reliably scriptable (same as the other
 * donate E2Es); the checkout session it would pay IS real, and its metadata is what the event carries.
 */
import { randomBytes } from "node:crypto";
import { Types } from "mongoose";
import Stripe from "stripe";
import { chromium, type Browser, type Page } from "playwright-core";
import { hashSecret } from "@repo/auth/password";
import { AuditLog, cleanHeldDonations, connectDb, DonationReceipt, Family, Payment, PlatformSettings, Season, StripeEvent, User } from "@repo/db";
import { poolDonationTotal, startCommunityDonation } from "@repo/payments/community";
import { decideDonationReview } from "@repo/payments/donation-review";
import { generalFundTotals } from "@repo/payments/split";
import { calendarDateIn, getSeasonYear, isoDay, startOfDayInZone } from "@repo/lib/season";
import { buildPaymentMetadata, getStripe } from "@repo/payments/checkout";
import { nextPoolTotals, previewDonationSplit } from "@repo/payments/split";
import { getSeasonState } from "@repo/stores/season";
import { DONOR_ACK_VERSION, DONOR_ACK_VERSIONS } from "@repo/lib/donor-ack";
import { MAX_CHECKOUT_MS } from "@repo/lib/limits";
import { makeChecks } from "./lib.ts";

const [base] = process.argv.slice(2);
if (!base) throw new Error("usage: browser-donate-year-round.ts <familyUrl>");
// eslint-disable-next-line turbo/no-undeclared-env-vars
const whsec = process.env.STRIPE_WEBHOOK_SECRET ?? "";
if (!whsec.startsWith("whsec_")) throw new Error("STRIPE_WEBHOOK_SECRET missing");
// eslint-disable-next-line turbo/no-undeclared-env-vars
if (!(process.env.STRIPE_SECRET_KEY ?? "").startsWith("sk_test_")) throw new Error("refusing: Stripe TEST keys only");
const { check, report } = makeChecks();

const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
const Y = getSeasonYear();
const NEXT = Y + 1;
const ZIP_NEXT = "00703"; // test-only ZIPs (Puerto Rico range nobody registers in the dev DB)
const ZIP_OPEN = "00704";
const today = isoDay(calendarDateIn(new Date()));
// Saved exactly, put back in finally.
const savedSeason = await Season.collection.findOne({ year: Y });
const savedSettings = await PlatformSettings.collection.findOne({ key: "platform" });
const setSeason = async (fields: Record<string, unknown>) => {
  if (savedSeason) await Season.collection.replaceOne({ _id: savedSeason._id }, { ...savedSeason, forceFrozen: false, ...fields });
  else await Season.collection.replaceOne({ year: Y }, { year: Y, forceFrozen: false, ...fields }, { upsert: true });
};
// /donate needs a fee + the charity name; receipts stay OFF (no emails from this test).
await PlatformSettings.collection.updateOne(
  { key: "platform" },
  { $set: { donationFeeBps: 1250, "charity.legalName": "Academy Test Charity", receiptsEnabled: false } },
  { upsert: true },
);
// A test parent whose family ZIP should pre-fill the "near me" box once signed in.
const tag = randomBytes(4).toString("hex");
const PW = `donate pass ${tag}`;
const ZIP_PARENT = "00705";
const parentUser = await User.create({ email: `e2e-donate-yr-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(PW), role: "parent", status: "active", name: "Pat Donate" });
const parentFam = await Family.create({ ownerUserId: parentUser._id, familyName: `Donate${tag}`, alias: "Elves", zip: ZIP_PARENT, parentPinHash: await hashSecret("8159"), consent: { version: "2026-11-07-draft", acceptedAt: new Date() } });
await User.updateOne({ _id: parentUser._id }, { $set: { familyId: parentFam._id } });
const started = Math.floor(Date.now() / 1000) - 5;
const reviewer = new Types.ObjectId().toString(); // stands in for an admin's user id (audit rows removed at the end)
const piIds: string[] = [];
const evtIds: string[] = [];
const sessionIds: string[] = [];

let browser: Browser | undefined;
const errors: string[] = [];
const newPage = async (extraHTTPHeaders?: Record<string, string>) => {
  const p = await (await browser!.newContext(extraHTTPHeaders ? { extraHTTPHeaders } : {})).newPage();
  p.on("pageerror", (e) => errors.push(e.message));
  return p;
};
const hydrated = (p: Page) =>
  p.waitForFunction(() => {
    const b = [...document.querySelectorAll("main button[type=submit]")].filter((x) => x.checkVisibility());
    return b.length > 0 && b.every((x) => !(x as HTMLButtonElement).disabled);
  }, undefined, { timeout: 60_000 });
/** Page text once the Suspense content has streamed in (the form, or an alert). */
const donateText = async (p: Page, path = "/donate") => {
  await p.goto(`${base}${path}`);
  await p.locator("main:visible h1").first().waitFor({ timeout: 60_000 });
  await p.waitForLoadState("networkidle");
  await p.locator('main:visible form, main:visible [role=alert], main:visible [role=status]').first().waitFor({ timeout: 60_000 });
  return p.locator("main:visible").innerText();
};
/** Start a real test-mode checkout for a ZIP pool ($50 preset); returns the new Stripe session. */
async function startCheckout(p: Page, zip: string) {
  await donateText(p);
  await p.locator('main:visible [data-testid="donor-ack"]').check();
  await hydrated(p);
  await p.check('main:visible input[name="scope"][value="zip"]');
  await p.locator('main:visible [data-testid="donor-ack"]').check(); // switching the choice unticked it (C2)
  await p.fill('main:visible [name="zip"]', zip);
  await p.check('main:visible input[name="amount"][value="5000"]');
  const before = new Set(sessionIds);
  await p.locator("main:visible button[type=submit]").click();
  await p.locator('[data-testid="stripe-checkout"] iframe').first().waitFor({ timeout: 60_000 });
  const list = await getStripe().checkout.sessions.list({ created: { gte: started }, limit: 20 });
  const s = list.data.find((x) => x.metadata?.sos_purpose === "donation" && x.metadata?.sos_zip === zip && !before.has(x.id));
  if (s) sessionIds.push(s.id);
  return s;
}
/** Start a real test-mode checkout with the DEFAULT choice (whole program: nothing to pick, no ZIP). */
async function startGeneral(p: Page) {
  await donateText(p);
  await p.locator('main:visible [data-testid="donor-ack"]').check();
  await hydrated(p);
  await p.check('main:visible input[name="amount"][value="5000"]');
  const before = new Set(sessionIds);
  await p.locator("main:visible button[type=submit]").click();
  await p.locator('[data-testid="stripe-checkout"] iframe').first().waitFor({ timeout: 60_000 });
  const list = await getStripe().checkout.sessions.list({ created: { gte: started }, limit: 20 });
  const s = list.data.find((x) => x.metadata?.sos_purpose === "donation" && x.metadata?.sos_designation === "general" && !before.has(x.id));
  if (s) sessionIds.push(s.id);
  return s;
}
/** What the "near me" ZIP box holds once "near me" is picked (the box only appears then). */
async function nearMeZip(p: Page, path = "/donate") {
  await donateText(p, path);
  await p.locator('main:visible [data-testid="donor-ack"]').check(); // the give button stays disabled until ticked
  await hydrated(p);
  await p.check('main:visible input[name="scope"][value="zip"]');
  return p.locator('main:visible [name="zip"]').inputValue();
}
/** Deliver a signed payment_intent.succeeded (like Stripe would), with OUR metadata and Stripe's payment time. */
async function paid(md: Record<string, string>, amount: number, paidAtSec = Math.floor(Date.now() / 1000)) {
  const piId = `pi_e2eyr${randomBytes(6).toString("hex")}`;
  const evtId = `evt_e2eyr${randomBytes(6).toString("hex")}`;
  piIds.push(piId);
  evtIds.push(evtId);
  const body = JSON.stringify({ id: evtId, object: "event", type: "payment_intent.succeeded", livemode: false, created: Math.floor(Date.now() / 1000), data: { object: { id: piId, object: "payment_intent", amount, amount_received: amount, currency: "usd", status: "succeeded", livemode: false, metadata: md, created: paidAtSec } } });
  const res = await fetch(`${base}/api/webhooks/stripe`, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": Stripe.webhooks.generateTestHeaderString({ payload: body, secret: whsec }) }, body });
  return { status: res.status, pay: await Payment.findOne({ stripePaymentIntentId: piId }).lean() };
}
/** Deliver another signed Stripe event (refund / dispute) for one of our PaymentIntents. */
async function stripeEvent(type: string, object: Record<string, unknown>) {
  const evtId = `evt_e2eyr${randomBytes(6).toString("hex")}`;
  evtIds.push(evtId);
  const body = JSON.stringify({ id: evtId, object: "event", type, livemode: false, created: Math.floor(Date.now() / 1000), data: { object: { livemode: false, ...object } } });
  const res = await fetch(`${base}/api/webhooks/stripe`, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": Stripe.webhooks.generateTestHeaderString({ payload: body, secret: whsec }) }, body });
  return res.status;
}
const payOf = (piId: string) => Payment.findOne({ stripePaymentIntentId: piId }).lean();
const inPool = async (year: number, piId: string | undefined) => !!piId && !!(await Payment.exists({ ...cleanHeldDonations(year), stripePaymentIntentId: piId }));

try {
  browser = await chromium.launch({ channel: "msedge", headless: true });
  // ── 1. FROZEN: today is on/after this season's freeze date (real on Dec 1-25; simulated otherwise). ──
  const real = await getSeasonState();
  if (!(real.phase === "frozen" && real.datesLocked)) await setSeason({ freezeDate: today });
  const frozen = await getSeasonState();
  check("frozen after the freeze date (real or simulated)", frozen.phase === "frozen" && frozen.datesLocked, frozen.phase);
  const shareNext = startOfDayInZone(`${NEXT}-12-01`); // next season keeps its default date (not touched here)
  const page = await newPage();
  const en = await donateText(page);
  check("frozen: the giving form is shown (no closed card, ack box present)",
    (await page.locator('[data-testid="season-closed"]').count()) === 0 && (await page.locator('main:visible [data-testid="donor-ack"]').count()) === 1);
  check("frozen: next-Christmas copy with its share-out day and year",
    en.includes("already been shared among the kids") && en.includes("next Christmas") && en.includes(`December 1, ${NEXT}`) &&
      (await page.locator('main:visible [data-testid="next-christmas"]').getAttribute("data-pool-year")) === String(NEXT), en.slice(0, 400));
  const es = await newPage(); // its own context: /es sets the language cookie
  const esText = await donateText(es, "/es/donate");
  check("Spanish: next-Christmas copy names the day with its year", esText.includes("la próxima Navidad") && esText.includes(`1 de diciembre de ${NEXT}`), esText.slice(0, 300));
  await page.goto(`${base}/`);
  await page.locator("main").first().waitFor({ timeout: 60_000 });
  await page.waitForLoadState("networkidle");
  const home = await page.locator("main").first().innerText();
  check("home Secret Santa card: gifts now are for next Christmas", home.includes("pooled for next Christmas") && home.includes(`December 1, ${NEXT}`));

  const s1 = await startCheckout(page, ZIP_NEXT);
  const nowSec = Math.floor(Date.now() / 1000);
  check("real test-mode checkout is labelled NEXT Christmas's pool (sos_pool) with our open time",
    s1?.metadata?.sos_pool === String(NEXT) && Math.abs(Number(s1?.metadata?.sos_pool_at) - nowSec) < 120 && s1?.metadata?.sos_ack === DONOR_ACK_VERSIONS.kids, JSON.stringify(s1?.metadata));
  check("its expiry is the usual 23.5 h (next share-out is months away)",
    !!s1 && s1.expires_at <= nowSec + MAX_CHECKOUT_MS / 1000 + 5 && s1.expires_at > nowSec + 23 * 3600 && s1.expires_at * 1000 < shareNext.getTime());

  // ── 2. Paid → stamped with the POOL year, and only next Christmas's pools see it. ──
  const g1 = await paid(s1!.metadata as Record<string, string>, 5000);
  check("December gift recorded HELD with seasonYear = next year", g1.status === 200 && g1.pay?.fulfilment === "held" && g1.pay.seasonYear === NEXT && g1.pay.zip === ZIP_NEXT, JSON.stringify({ s: g1.status, f: g1.pay?.fulfilment, y: g1.pay?.seasonYear }));
  check("the ZIP gift records the KIDS wording version (one version per wording)", g1.pay?.donorAck?.version === DONOR_ACK_VERSIONS.kids);
  check("this season's split/season-end rule never sees it; next season's does", !(await inPool(Y, g1.pay?.stripePaymentIntentId)) && (await inPool(NEXT, g1.pay?.stripePaymentIntentId)));
  const preview = await previewDonationSplit();
  const next = await nextPoolTotals();
  check("split preview (this season) has no next-Christmas pool; next-Christmas totals do",
    preview.seasonYear === Y && !preview.pools.some((p) => p.zip === ZIP_NEXT) && next.seasonYear === NEXT && next.pools.some((p) => p.zip === ZIP_NEXT && p.totalCents >= 5000));
  check("/donate 'raised' now counts next Christmas's pool", (await donateText(page)).includes(`Given toward the ${NEXT} season so far`));

  // ── 3. Webhook safety. ──
  const now = Math.floor(Date.now() / 1000);
  const forged = await paid(buildPaymentMetadata({ sos_purpose: "donation", sos_zip: ZIP_NEXT, sos_ack: DONOR_ACK_VERSION, sos_ack_at: String(now), sos_pool: String(Y), sos_pool_at: String(now), sos_designation: "zip" }), 2500);
  check("forged 'this season' label on a December checkout → held for review, recomputed year, in NO pool",
    forged.pay?.fulfilment === "review" && forged.pay.needsReview === true && forged.pay.seasonYear === NEXT && (forged.pay.reviewReason ?? "").includes("pool_year_mismatch") &&
      !(await inPool(Y, forged.pay.stripePaymentIntentId)) && !(await inPool(NEXT, forged.pay.stripePaymentIntentId)));
  const shareThis = Math.floor(startOfDayInZone(frozen.dates.freeze).getTime() / 1000); // this season's share-out
  const oldOpen = shareThis - 3600; // a checkout opened an hour before it
  const stale = await paid(buildPaymentMetadata({ sos_purpose: "donation", sos_zip: ZIP_NEXT, sos_ack: DONOR_ACK_VERSION, sos_ack_at: String(oldOpen), sos_pool: String(Y), sos_pool_at: String(oldOpen), sos_designation: "zip" }), 2500);
  const staleOk = now - oldOpen > MAX_CHECKOUT_MS / 1000 + 300; // only meaningful once the share-out is > 23.5 h ago
  check("an old 'this season' checkout time reused on a payment today → held for review (never into the shared pool)",
    !staleOk || (stale.pay?.fulfilment === "review" && (stale.pay.reviewReason ?? "").includes("checkout_too_old") && !(await inPool(Y, stale.pay.stripePaymentIntentId))));
  const late = await paid(buildPaymentMetadata({ sos_purpose: "donation", sos_zip: ZIP_NEXT, sos_ack: DONOR_ACK_VERSION, sos_ack_at: String(oldOpen), sos_pool: String(Y), sos_pool_at: String(oldOpen), sos_designation: "zip" }), 2500, shareThis - 600);
  check("paid 10 min before the share-out, webhook delivered late → stays in THIS season's pool (next daily split run)",
    late.pay?.fulfilment === "held" && late.pay.seasonYear === Y && (await inPool(Y, late.pay.stripePaymentIntentId)));
  const crossed = await paid(buildPaymentMetadata({ sos_purpose: "donation", sos_zip: ZIP_NEXT, sos_ack: DONOR_ACK_VERSION, sos_ack_at: String(oldOpen), sos_pool: String(Y), sos_pool_at: String(oldOpen), sos_designation: "zip" }), 2500, shareThis + 60);
  check("a 'this season' checkout paid AFTER the share-out started → held for review, never in the shared pool",
    crossed.pay?.fulfilment === "review" && (crossed.pay.reviewReason ?? "").includes("paid_after_share_out") && !(await inPool(Y, crossed.pay.stripePaymentIntentId)));
  const legacy = await paid(buildPaymentMetadata({ sos_purpose: "donation", sos_zip: ZIP_NEXT, sos_ack: DONOR_ACK_VERSION, sos_ack_at: String(now - 600) }), 2500);
  check("a checkout without a pool label (opened before 2026-12-12) gets its year from the open time → next year, held",
    legacy.pay?.fulfilment === "held" && legacy.pay.seasonYear === NEXT);

  // ── 6. The two choices: whole program (general fund) vs kids near me (ZIP), and the ZIP pre-fill. ──
  const labels = await donateText(page);
  check("labels: 'whole program' and 'kids near me', with the whole-program hint",
    labels.includes("Give Christmas Magic to the whole program") && labels.includes("Give Christmas Magic to kids near me") &&
      labels.includes("An unrestricted gift: Spirit of Santa decides how to use it, for kids' gifts or to keep the program running. It isn't shared out on a set day, and no fee is taken."));
  // a11y (C3): the hint is OUTSIDE the radio's <label> and is the radio's description.
  const hintId = await page.locator('main:visible [data-testid="scope-all"]').getAttribute("aria-describedby");
  check("the whole-program hint describes its radio (aria-describedby), outside the label",
    !!hintId && (await page.locator(`main:visible [id="${hintId}"]`).innerText()).startsWith("An unrestricted gift") &&
      (await page.locator(`main:visible label [id="${hintId}"]`).count()) === 0);
  check("'whole program' is the default choice (and no ZIP box until 'near me' is picked)",
    (await page.locator('main:visible [data-testid="scope-all"]').isChecked()) && !(await page.locator('main:visible [data-testid="scope-zip"]').isChecked()) &&
      (await page.locator('main:visible [name="zip"]').count()) === 0);
  check("Spanish labels", (await donateText(es, "/es/donate")).includes("Da Magia Navideña a todo el programa") && (await es.locator("main:visible").innerText()).includes("Da Magia Navideña a los niños cerca de mí"));
  check("anonymous local visitor: no ZIP pre-filled (no Vercel IP headers in dev, no GPS)", (await nearMeZip(await newPage())) === "");
  check("Vercel US IP ZIP header pre-fills the box", (await nearMeZip(await newPage({ "x-vercel-ip-postal-code": "00706", "x-vercel-ip-country": "US" }))) === "00706");
  check("a non-US IP header (or a bad ZIP) pre-fills nothing",
    (await nearMeZip(await newPage({ "x-vercel-ip-postal-code": "00706", "x-vercel-ip-country": "CA" }))) === "" &&
      (await nearMeZip(await newPage({ "x-vercel-ip-postal-code": "7060", "x-vercel-ip-country": "US" }))) === "");
  const parentPage = await newPage({ "x-vercel-ip-postal-code": "00706", "x-vercel-ip-country": "US" }); // the family ZIP must win
  await parentPage.goto(`${base}/signin`);
  await hydrated(parentPage);
  await parentPage.fill('[name="email"]', parentUser.email);
  await parentPage.fill('[name="password"]', PW);
  await parentPage.click("main:visible button[type=submit]");
  await parentPage.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });
  check("signed-in parent: their own Family.zip pre-fills the 'near me' box (and wins over the IP guess)", (await nearMeZip(parentPage)) === ZIP_PARENT);
  check("signed-in parent: 'whole program' is still the default", (await donateText(parentPage)) !== "" && (await parentPage.locator('main:visible [data-testid="scope-all"]').isChecked()));

  const raisedBefore = await poolDonationTotal(NEXT);
  const gen = await startGeneral(page);
  check("whole-program checkout: designation general, no ZIP, pool label next year",
    gen?.metadata?.sos_designation === "general" && !gen.metadata.sos_zip && gen.metadata.sos_pool === String(NEXT) && gen.metadata.sos_ack === DONOR_ACK_VERSIONS.general, JSON.stringify(gen?.metadata));
  const g3 = await paid(gen!.metadata as Record<string, string>, 5000);
  check("whole-program gift recorded as GENERAL fund (designation general), never held for a split",
    g3.pay?.fulfilment === "general" && g3.pay.designation === "general" && g3.pay.seasonYear === NEXT && !g3.pay.needsReview &&
      !(await inPool(Y, g3.pay.stripePaymentIntentId)) && !(await inPool(NEXT, g3.pay.stripePaymentIntentId)), JSON.stringify({ f: g3.pay?.fulfilment, d: g3.pay?.designation }));
  // (The platform fee is only ever taken by the Dec 1 split, which never sees a general gift: no fee on it.)
  check("the 'given so far' total counts it", (await poolDonationTotal(NEXT)).cents - raisedBefore.cents >= 5000);
  check("admin general-fund totals list it under the pool year", (await generalFundTotals()).some((r) => r.seasonYear === NEXT && r.cents >= 5000));
  check("a ZIP gift records designation zip", g1.pay?.designation === "zip");
  const legacyAll = await paid(buildPaymentMetadata({ sos_purpose: "donation", sos_ack: DONOR_ACK_VERSION, sos_ack_at: String(now - 600) }), 2500);
  check("LEGACY all-kids gift (opened before 2026-12-12: no ZIP, no designation, no pool label) still held for the equal split",
    legacyAll.pay?.fulfilment === "held" && !legacyAll.pay.designation && legacyAll.pay.seasonYear === NEXT && (await inPool(NEXT, legacyAll.pay.stripePaymentIntentId)));
  const storeGift = await paid(buildPaymentMetadata({ sos_purpose: "donation", sos_store_id: new Types.ObjectId().toString(), sos_ack: DONOR_ACK_VERSION, sos_ack_at: String(now), sos_pool: String(NEXT), sos_pool_at: String(now), sos_designation: "allKids" }), 2500);
  check("a store's gift without a ZIP stays all-kids (held for the split, never general)",
    storeGift.pay?.fulfilment === "held" && storeGift.pay.designation === "allKids" && (await inPool(NEXT, storeGift.pay.stripePaymentIntentId)));
  const mismatch = await paid(buildPaymentMetadata({ sos_purpose: "donation", sos_zip: ZIP_NEXT, sos_ack: DONOR_ACK_VERSION, sos_ack_at: String(now), sos_pool: String(NEXT), sos_pool_at: String(now), sos_designation: "general" }), 2500);
  check("a designation that doesn't match the gift (general WITH a ZIP) → held for review, in no pool",
    mismatch.pay?.fulfilment === "review" && (mismatch.pay.reviewReason ?? "").includes("designation_mismatch") && !(await inPool(NEXT, mismatch.pay.stripePaymentIntentId)));
  const noDes = await paid(buildPaymentMetadata({ sos_purpose: "donation", sos_ack: DONOR_ACK_VERSION, sos_ack_at: String(now), sos_pool: String(NEXT), sos_pool_at: String(now) }), 2500);
  check("a pool label without a designation (not something our code makes) → held for review",
    noDes.pay?.fulfilment === "review" && (noDes.pay.reviewReason ?? "").includes("designation_missing"));

  // ── 7. Review fixes (2026-12-12). ──
  // C2: switching the choice unticks the box, and the form says which wording it showed.
  const ackPage = await newPage();
  await donateText(ackPage);
  await ackPage.locator('main:visible [data-testid="donor-ack"]').check();
  await hydrated(ackPage);
  const kindNow = () => ackPage.locator('main:visible input[name="ackKind"]').inputValue();
  check("C2 whole program: the form reports the general wording", (await kindNow()) === "general");
  await ackPage.check('main:visible input[name="scope"][value="zip"]');
  check("C2 switching to 'kids near me' unticks the acknowledgment (its wording changed) and disables the button",
    !(await ackPage.locator('main:visible [data-testid="donor-ack"]').isChecked()) && (await ackPage.locator("main:visible button[type=submit]").isDisabled()) && (await kindNow()) === "kids");
  await ackPage.locator('main:visible [data-testid="donor-ack"]').check();
  await ackPage.check('main:visible input[name="scope"][value="all"]');
  check("C2 and back again: unticked once more", !(await ackPage.locator('main:visible [data-testid="donor-ack"]').isChecked()) && (await kindNow()) === "general");
  const wrongKind = await startCommunityDonation({ zip: null, amountCents: 5000, locale: "en", ack: true, ackKind: "kids" }, base, (x) => x);
  const wrongKind2 = await startCommunityDonation({ zip: ZIP_NEXT, amountCents: 5000, locale: "en", ack: true, ackKind: "general" }, base, (x) => x);
  check("C2 server refuses a tick given under the OTHER wording (no checkout opened)", !wrongKind.ok && wrongKind.error === "ack" && !wrongKind2.ok && wrongKind2.error === "ack");
  const ackMix = await paid(buildPaymentMetadata({ sos_purpose: "donation", sos_ack: DONOR_ACK_VERSIONS.kids, sos_ack_at: String(now), sos_pool: String(NEXT), sos_pool_at: String(now), sos_designation: "general" }), 2500);
  check("C2 webhook: a whole-program gift carrying the kids wording → held for review",
    ackMix.pay?.fulfilment === "review" && (ackMix.pay.reviewReason ?? "").includes("ack_wording_mismatch"));

  // M2: the payment moment is stored and dates the receipt (the late gift was paid 10 min before the share-out but
  // processed just now).
  check("M2 Payment.paidAt = Stripe's payment time; the receipt is dated by it, not by processing time",
    late.pay?.paidAt?.getTime() === (shareThis - 600) * 1000 &&
      (await DonationReceipt.findOne({ stripePaymentIntentId: late.pay.stripePaymentIntentId }).lean())?.donatedAt?.getTime() === (shareThis - 600) * 1000);

  // M3 + M4: a refund on a pooled gift: the public total drops, and a refund on a held-for-review gift ADDS its reason.
  const totalBeforeRefund = await poolDonationTotal(NEXT);
  check("M3 refund webhook accepted", (await stripeEvent("charge.refunded", { id: `ch_e2eyr${tag}`, object: "charge", payment_intent: g1.pay!.stripePaymentIntentId, amount: 5000, amount_refunded: 5000 })) === 200);
  check("M3 a refunded gift leaves the 'given so far' total (and the split)",
    totalBeforeRefund.cents - (await poolDonationTotal(NEXT)).cents === 5000 && !(await inPool(NEXT, g1.pay!.stripePaymentIntentId)));
  await stripeEvent("charge.refunded", { id: `ch_e2eyr2${tag}`, object: "charge", payment_intent: mismatch.pay!.stripePaymentIntentId, amount: 2500, amount_refunded: 500 });
  const mismatchNow = await payOf(mismatch.pay!.stripePaymentIntentId);
  check("M4 the refund reason is ADDED to the earlier one (designation_mismatch kept)",
    (mismatchNow?.reviewReason ?? "").includes("designation_mismatch") && (mismatchNow?.reviewReason ?? "").includes("Refund issued"), mismatchNow?.reviewReason);

  // M1: the admin decision service (the admin form calls exactly this after Zod + requireRole).
  // seenUpdatedAt = the row's updatedAt as the admin page would have shown it (compare-and-set).
  const decide = (pay: { _id: unknown; fulfilment: string; updatedAt?: Date }, choice: "pool" | "general" | "keep", seen = pay.fulfilment) =>
    decideDonationReview(reviewer, { paymentId: String(pay._id), seenFulfilment: seen as "review", seenUpdatedAt: pay.updatedAt ?? new Date(0), choice });
  check("M1 refunded gift: release refused (keep only)", (await decide(mismatchNow!, "pool")).ok === false && (await decide(mismatchNow!, "general")).ok === false);
  const kept = await decide(mismatchNow!, "keep");
  const keptRow = await payOf(mismatch.pay!.stripePaymentIntentId);
  check("M1 'keep held': out of every pool, flag cleared, decision recorded",
    kept.ok && keptRow?.fulfilment === "review" && keptRow.needsReview === false && keptRow.adminReview?.choice === "keep" && !(await inPool(NEXT, keptRow.stripePaymentIntentId)));
  const forgedRow = await payOf(forged.pay!.stripePaymentIntentId);
  check("M1 compare-and-set: a form showing another state is refused ('changed')", (await decide(forgedRow!, "pool", "held")).ok === false && (await payOf(forged.pay!.stripePaymentIntentId))?.needsReview === true);
  check("M1 compare-and-set: a form drawn before the row last changed is refused ('changed')",
    (await decide({ ...forgedRow!, updatedAt: new Date(forgedRow!.updatedAt!.getTime() - 1000) }, "pool")).ok === false && (await payOf(forged.pay!.stripePaymentIntentId))?.needsReview === true);
  const released = await decide(forgedRow!, "pool");
  const relRow = await payOf(forged.pay!.stripePaymentIntentId);
  const relReceipt = await DonationReceipt.findOne({ stripePaymentIntentId: forged.pay!.stripePaymentIntentId }).lean();
  check("M1 'release to pool': held in its ZIP pool for the RECOMPUTED Christmas, flag cleared, receipt created",
    released.ok && released.seasonYear === NEXT && !released.moved && released.receipt === "created" &&
      relRow?.fulfilment === "held" && relRow.designation === "zip" && relRow.seasonYear === NEXT && relRow.needsReview === false && (await inPool(NEXT, relRow.stripePaymentIntentId)) &&
      !!relReceipt && relReceipt.receiptNo.startsWith(`SOS-${getSeasonYear(relRow.paidAt!)}-`), JSON.stringify(released));
  const audit = await AuditLog.findOne({ action: "donation.review", targetId: relRow!._id }).lean<{ actorUserId?: unknown; details?: { choice?: string; from?: { fulfilment?: string }; to?: { fulfilment?: string; seasonYear?: number } } }>();
  check("M1 audit row with from/to state and the admin", String(audit?.actorUserId) === reviewer && audit?.details?.choice === "pool" && audit.details.from?.fulfilment === "review" && audit.details.to?.fulfilment === "held" && audit.details.to.seasonYear === NEXT);
  check("M1 a second decision on the same gift is refused (already decided)", (await decide(forgedRow!, "pool")).ok === false);
  const crossedRow = await payOf(crossed.pay!.stripePaymentIntentId);
  const crossedRel = await decide(crossedRow!, "pool");
  check("M1 a gift opened before this season's share-out, released while frozen → THIS season's pool (next daily split run)",
    crossedRel.ok && crossedRel.seasonYear === Y && !crossedRel.moved && (await inPool(Y, crossed.pay!.stripePaymentIntentId)), JSON.stringify(crossedRel));
  // M5: a won dispute. Disputed → keep only; once WON → may be released (here: to the general fund, it has no ZIP).
  const disputeId = `dp_e2eyr${tag}`;
  await stripeEvent("charge.dispute.created", { id: disputeId, object: "dispute", payment_intent: noDes.pay!.stripePaymentIntentId, amount: 2500, status: "needs_response" });
  const disputed = await payOf(noDes.pay!.stripePaymentIntentId);
  check("M5 an open dispute: release refused", (await decide(disputed!, "general")).ok === false && (disputed?.reviewReason ?? "").includes("designation_missing"));
  await stripeEvent("charge.dispute.closed", { id: disputeId, object: "dispute", payment_intent: noDes.pay!.stripePaymentIntentId, amount: 2500, status: "won" });
  const won = await payOf(noDes.pay!.stripePaymentIntentId);
  const genBefore = (await generalFundTotals()).find((r) => r.seasonYear === NEXT)?.cents ?? 0;
  const wonRel = await decide(won!, "general");
  check("M5 a WON dispute may be released; counted in the general-fund total again",
    wonRel.ok && (await payOf(noDes.pay!.stripePaymentIntentId))?.fulfilment === "general" && ((await generalFundTotals()).find((r) => r.seasonYear === NEXT)?.cents ?? 0) - genBefore === 2500,
    JSON.stringify(wonRel));

  // ── 4. OPEN (simulated: this season's freeze moved to tomorrow, or the day after if midnight is < 1 h away). ──
  const tomorrow = isoDay(calendarDateIn(new Date(Date.now() + 86_400_000)));
  const freezeOpen = startOfDayInZone(tomorrow).getTime() - Date.now() < 3_600_000 ? isoDay(calendarDateIn(new Date(Date.now() + 2 * 86_400_000))) : tomorrow;
  await setSeason({ freezeDate: freezeOpen });
  check("simulated open season", (await getSeasonState()).phase === "open");
  const openText = await donateText(page);
  check("open: this-Christmas copy (no next-Christmas notice), share day without a year",
    (await page.locator('main:visible [data-testid="next-christmas"]').count()) === 0 && openText.includes("shared equally among the kids registered there on") && !openText.includes(`December 1, ${NEXT}`));
  const s2 = await startCheckout(page, ZIP_OPEN);
  const shareOpen = Math.floor(startOfDayInZone(freezeOpen).getTime() / 1000);
  check("open: checkout labelled THIS season's pool and expires by the share-out", s2?.metadata?.sos_pool === String(Y) && !!s2 && s2.expires_at <= shareOpen, JSON.stringify({ md: s2?.metadata, exp: s2?.expires_at, shareOpen }));
  const g2 = await paid(s2!.metadata as Record<string, string>, 5000);
  check("open: recorded held in this season's pool", g2.pay?.fulfilment === "held" && g2.pay.seasonYear === Y && (await inPool(Y, g2.pay.stripePaymentIntentId)));

  // ── 5. CLOSED still gives; the emergency force-freeze pauses. ──
  await setSeason({ closeDate: today, ...(savedSeason?.freezeDate ? { freezeDate: savedSeason.freezeDate } : {}) });
  check("simulated closed (Dec 26-31)", (await getSeasonState()).phase === "closed");
  const closedText = await donateText(page);
  check("closed: /donate still takes gifts for next Christmas", (await page.locator('[data-testid="season-closed"]').count()) === 0 && closedText.includes("next Christmas") && (await page.locator('main:visible [data-testid="donor-ack"]').count()) === 1);
  // M1: Dec 26-31 this season's pools are over (no more split runs; Jan 1 would keep them): a release goes to next Christmas.
  const overGift = await paid(buildPaymentMetadata({ sos_purpose: "donation", sos_zip: ZIP_NEXT, sos_ack: DONOR_ACK_VERSIONS.kids, sos_ack_at: String(oldOpen), sos_pool: String(Y + 5), sos_pool_at: String(oldOpen), sos_designation: "zip" }), 2500, shareThis - 1200);
  const overRel = await decide(overGift.pay!, "pool");
  check("M1 released after this season's sharing is over → moved to next Christmas's pool (admin told)",
    overGift.pay?.fulfilment === "review" && overRel.ok && overRel.moved && overRel.seasonYear === NEXT && (await inPool(NEXT, overGift.pay!.stripePaymentIntentId)), JSON.stringify(overRel));
  await setSeason({ freezeDate: freezeOpen, forceFrozen: true });
  check("simulated emergency force-freeze", (await getSeasonState()).phaseSource === "forced");
  const pausedText = await donateText(page);
  check("force-freeze: /donate is paused (no form)", pausedText.includes("paused for a moment") && (await page.locator('main:visible [data-testid="donor-ack"]').count()) === 0);
  check("no browser errors", errors.length === 0, errors.slice(0, 3).join(" || "));
} catch (err) {
  report();
  console.error("CRASHED:", err);
  throw err;
} finally {
  await browser?.close();
  for (const id of sessionIds) await getStripe().checkout.sessions.expire(id).catch(() => undefined);
  if (savedSeason) await Season.collection.replaceOne({ _id: savedSeason._id }, savedSeason);
  else await Season.collection.deleteOne({ year: Y });
  await PlatformSettings.collection.deleteOne({ key: "platform" });
  if (savedSettings) await PlatformSettings.collection.insertOne(savedSettings);
  await DonationReceipt.collection.deleteMany({ stripePaymentIntentId: { $in: piIds } });
  await AuditLog.collection.deleteMany({ actorUserId: new Types.ObjectId(reviewer) });
  await Payment.collection.deleteMany({ stripePaymentIntentId: { $in: piIds } });
  await StripeEvent.collection.deleteMany({ eventId: { $in: evtIds } });
  await Family.collection.deleteOne({ _id: parentFam._id });
  await User.collection.deleteOne({ _id: parentUser._id });
  await mongoose.disconnect();
}
process.exit(report());
