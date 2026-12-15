/**
 * Real-browser E2E (Edge) for Phase 5 slice 2a: community donations (/donate), admin platform
 * settings (/settings) and tax receipts.
 *
 *   family + admin servers (dev or `next start`; admin WITHOUT STRIPE_SECRET_KEY, like production: section 6c checks
 *   that a released gift's receipt is left to the family cron's backfill), then:
 *   node --conditions=react-server --env-file=apps/admin/.env.local --env-file=apps/family/.env.local \
 *        scripts/e2e/browser-community-donate.ts http://localhost:3000 http://localhost:3002
 *
 * Needs the season OPEN today (before the freeze). Saves and RESTORES the platform settings
 * document; creates and removes all its own data.
 */
import { randomBytes } from "node:crypto";
import Stripe from "stripe";
import { chromium, type Page } from "playwright-core";
import { AuditLog, connectDb, DonationReceipt, Payment, PlatformSettings, StripeEvent, User } from "@repo/db";
import { buildPaymentMetadata, getStripe } from "@repo/payments/checkout";
import { backfillWantedReceipts } from "@repo/payments/donation-review";
import { donorFieldsForNewReceipt, LOOKUP_FAILED, NO_EMAIL_FROM_STRIPE, refillDonorDetails, sendPendingReceipts, type DonorLookup } from "@repo/payments/receipts";
import { MAX_LOOKUP_ATTEMPTS } from "@repo/lib/limits";
import { DONOR_ACK_VERSION } from "@repo/lib/donor-ack";
import { createMfaAdmin, makeChecks } from "./lib.ts";

const [base, adminBase] = process.argv.slice(2);
if (!base || !adminBase) throw new Error("usage: browser-community-donate.ts <familyUrl> <adminUrl>");
// eslint-disable-next-line turbo/no-undeclared-env-vars
const whsec = process.env.STRIPE_WEBHOOK_SECRET ?? "";
if (!whsec.startsWith("whsec_")) throw new Error("STRIPE_WEBHOOK_SECRET missing");
const { check, report } = makeChecks();
const tag = randomBytes(4).toString("hex");

const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
// Save the real settings and start from "never set".
const savedSettings = await PlatformSettings.collection.findOne({ key: "platform" });
await PlatformSettings.collection.deleteOne({ key: "platform" });
const admin = await createMfaAdmin(`e2e-settings-${tag}@spiritofsanta.test`);
const piIds: string[] = [];
const evtIds: string[] = [];
const sessionIds: string[] = [];

const browser = await chromium.launch({ channel: "msedge", headless: true });
const errors: string[] = [];
const newPage = async () => {
  const p = await (await browser.newContext()).newPage();
  p.on("pageerror", (e) => errors.push(e.message));
  return p;
};
// Next 16 keeps the previous page in the DOM, hidden: only look at what is visible.
const hydrated = (p: Page) =>
  p.waitForFunction(() => {
    const b = [...document.querySelectorAll("main button[type=submit]")].filter((x) => x.checkVisibility());
    return b.length > 0 && b.every((x) => !(x as HTMLButtonElement).disabled);
  }, undefined, { timeout: 60_000 });
const text = async (p: Page, url: string) => {
  await p.goto(url);
  await p.locator("main:visible h1").first().waitFor({ timeout: 60_000 });
  await p.waitForLoadState("networkidle"); // the Suspense content streams in after the heading
  await p.locator("main:visible [role=alert], main:visible [role=status], main:visible form, main:visible p").first().waitFor({ timeout: 60_000 });
  return p.locator("main:visible").innerText();
};
const sendEvent = async (md: Record<string, string>, amount: number) => {
  const piId = `pi_e2ecom${randomBytes(6).toString("hex")}`;
  const evtId = `evt_e2ecom${randomBytes(6).toString("hex")}`;
  piIds.push(piId);
  evtIds.push(evtId);
  const now = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({ id: evtId, object: "event", type: "payment_intent.succeeded", livemode: false, created: now, data: { object: { id: piId, object: "payment_intent", amount, amount_received: amount, currency: "usd", status: "succeeded", livemode: false, metadata: md, created: now } } });
  const res = await fetch(`${base}/api/webhooks/stripe`, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": Stripe.webhooks.generateTestHeaderString({ payload: body, secret: whsec }) }, body });
  return { piId, evtId, body, status: res.status };
};

try {
  const visitor = await newPage();
  // 1. No fee chosen yet → the public page stays closed.
  check("no platform fee set → /donate is closed", (await text(visitor, `${base}/donate`)).includes("aren't open right now"));

  // 2. Admin sets the fee (bad values refused; receipts need the charity), audited.
  const ap = await newPage();
  await ap.goto(`${adminBase}/signin`);
  await hydrated(ap);
  await ap.fill('[name="email"]', admin.email);
  await ap.fill('[name="password"]', admin.password);
  await ap.fill('[name="code"]', await admin.nextCode());
  await ap.click("main:visible button[type=submit]");
  await ap.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });
  check("admin header has a Settings link", (await ap.locator('header a[href$="/settings"]').count()) > 0);
  const settingsText = await text(ap, `${adminBase}/settings`);
  check("settings page warns the fee isn't set", settingsText.includes("isn't set yet"));
  const save = async (fields: Record<string, string>, receipts = false) => {
    await hydrated(ap);
    for (const [k, v] of Object.entries(fields)) await ap.fill(`main:visible [name="${k}"]`, v);
    const box = ap.locator('main:visible input[name="receipts"]');
    if ((await box.isChecked()) !== receipts) await box.click();
    await ap.evaluate(() => {
      document.querySelectorAll("main input").forEach((i) => i.removeAttribute("pattern")); // server must check
      document.querySelectorAll("main form [role=alert], main form [role=status]").forEach((a) => a.remove()); // wait for a FRESH result
    });
    // The settings page has more than one form since Snap a Gift (its on/off switch): click THIS form's button.
    await ap.locator("main:visible button[type=submit]", { hasText: "Save settings" }).click();
    // The form's own result (the page also has a "fee isn't set" alert outside the form).
    const result = ap.locator("main:visible form [role=alert], main:visible form [role=status]").first();
    await result.waitFor({ timeout: 60_000 }).catch(async (e) => {
      console.error("DBG main:", (await ap.locator("main:visible").innerText()).slice(0, 500), "| db:", JSON.stringify(await PlatformSettings.findOne({ key: "platform" }).lean()));
      throw e;
    });
    return result.innerText();
  };
  check("fee over 30% refused", (await save({ fee: "45" })).includes("between 0 and 30"));
  check("bad EIN refused", (await save({ fee: "12.5", ein: "123" })).includes("12-3456789"));
  check("receipts ON without the charity refused", (await save({ fee: "12.5", ein: "", legalName: "" }, true)).includes("legal name and EIN"));
  check("fee 12.5% saved", (await save({ fee: "12.5", ein: "", legalName: "" })).includes("Saved"));
  const st1 = await PlatformSettings.findOne({ key: "platform" }).lean();
  check("stored as 1250 basis points, receipts off, audited",
    st1?.donationFeeBps === 1250 && st1.receiptsEnabled === false && (await AuditLog.countDocuments({ actorUserId: admin.id, action: "settings.update" })) === 1);
  // The donor acknowledgment names the charity (owner 2026-11-18): no charity name → still closed.
  check("fee set but no charity name → /donate still closed", (await text(visitor, `${base}/donate`)).includes("aren't open right now"));
  check("charity name saved (receipts still off)", (await save({ fee: "12.5", ein: "", legalName: "Academy Test Charity" })).includes("Saved"));

  // 3. Public page now open: rules stated plainly; no receipt promise while receipts are off.
  const page1 = await text(visitor, `${base}/donate`);
  check("acknowledgment box names the charity, starts unticked, pay button disabled until ticked",
    page1.includes("a program of Academy Test Charity") && page1.includes("will not receive any goods or services") &&
      !(await visitor.locator('main:visible [data-testid="donor-ack"]').isChecked()) &&
      (await visitor.locator("main:visible button[type=submit]").isDisabled()));
  // Server refuses WITHOUT the box (browser checks removed: the button forced on, `required` dropped).
  await visitor.evaluate(() => {
    document.querySelector("main [data-testid=donor-ack]")?.removeAttribute("required");
    const b = document.querySelector("main button[type=submit]") as HTMLButtonElement | null;
    if (b) b.disabled = false;
  });
  await visitor.locator("main:visible button[type=submit]").click();
  await visitor.locator("main:visible").getByText("tick the box").waitFor({ timeout: 60_000 });
  check("server refuses a gift without the acknowledgment (no checkout opened)", (await visitor.locator('[data-testid="stripe-checkout"]').count()) === 0);
  await visitor.locator('main:visible [data-testid="donor-ack"]').check();
  check("donate page states the equal split, the share day and the 12.5% fee", page1.includes("shared equally") && page1.includes("12.5%") && /December \d+/.test(page1));
  check("no tax-receipt promise while receipts are off", !page1.includes("501(c)(3)"));
  check("header has a Donate link", (await visitor.locator('header a[href$="/donate"]').count()) > 0);

  // 4. Server-side validation (browser hints removed); the typed choices are kept.
  await hydrated(visitor);
  // "Whole program" is the default (owner 2026-12-12); "near me" changes the acknowledgment wording, so the tick is
  // cleared and must be given again (review 2026-12-12, C2).
  check("'whole program' is the default choice", await visitor.locator('main:visible input[name="scope"][value="all"]').isChecked());
  await visitor.check('main:visible input[name="scope"][value="zip"]');
  check("switching to 'kids near me' clears the acknowledgment tick", !(await visitor.locator('main:visible [data-testid="donor-ack"]').isChecked()));
  await visitor.locator('main:visible [data-testid="donor-ack"]').check();
  await visitor.fill('main:visible [name="zip"]', "12");
  await visitor.evaluate(() => document.querySelectorAll("main input").forEach((i) => i.removeAttribute("pattern")));
  await visitor.locator("main:visible button[type=submit]").click();
  await visitor.locator("main:visible").getByText("5-digit ZIP").waitFor({ timeout: 60_000 });
  await hydrated(visitor);
  check("bad ZIP refused by the server; ZIP choice + typing kept",
    (await visitor.locator('main:visible input[name="scope"][value="zip"]').isChecked()) && (await visitor.inputValue('main:visible [name="zip"]')) === "12");
  await visitor.fill('main:visible [name="zip"]', "50588");
  await visitor.check('main:visible input[name="amount"][value="other"]');
  await visitor.fill('main:visible [name="other"]', "2");
  await visitor.locator("main:visible button[type=submit]").click();
  await visitor.locator("main:visible").getByText("Choose an amount between $5.00").waitFor({ timeout: 60_000 });
  check("gift under $5 refused by the server", true);

  // 5. $50 for ZIP 50588 → Stripe's embedded form.
  await hydrated(visitor);
  await visitor.check('main:visible input[name="amount"][value="5000"]');
  await visitor.locator("main:visible button[type=submit]").click();
  await visitor.locator('[data-testid="stripe-checkout"] iframe').first().waitFor({ timeout: 60_000 });
  check("$50 ZIP gift opens Stripe's embedded form", ((await visitor.locator('[data-testid="stripe-checkout"] iframe').first().getAttribute("src")) ?? "").startsWith("https://js.stripe.com/"));

  // 6. Paid (signed webhook) → held in the ZIP pool, receipt row once; out-of-bounds → review.
  const md = buildPaymentMetadata({ sos_purpose: "donation", sos_zip: "50588", sos_locale: "es", sos_ack: DONOR_ACK_VERSION, sos_ack_at: String(Math.floor(Date.now() / 1000) - 600) });
  const paid = await sendEvent(md, 5000);
  const pay = await Payment.findOne({ stripePaymentIntentId: paid.piId }).lean();
  check("donation recorded HELD in the 50588 pool, no points", paid.status === 200 && pay?.fulfilment === "held" && pay.zip === "50588" && pay.pointsCreditedCentipoints === 0);
  check("the donor's acknowledgment (wording version + time) is stored on the Payment",
    pay?.donorAck?.version === DONOR_ACK_VERSION && pay.donorAck.acceptedAt instanceof Date && Date.now() - pay.donorAck.acceptedAt.getTime() > 500_000);
  // Replay the same event: no second payment or receipt.
  await fetch(`${base}/api/webhooks/stripe`, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": Stripe.webhooks.generateTestHeaderString({ payload: paid.body, secret: whsec }) }, body: paid.body });
  check("receipt row created exactly once (replayed event)", (await DonationReceipt.countDocuments({ stripePaymentIntentId: paid.piId })) === 1);
  // The id is made up, so Stripe can't give the donor's email (it errors or finds no session): the row must WAIT for
  // the daily lookup instead of being stuck for good (owner 2026-12-15).
  const madeRow = await DonationReceipt.findOne({ stripePaymentIntentId: paid.piId }).lean();
  check("no donor email from Stripe → receipt row waits for the daily lookup (failed + lookupNeeded, 0 tries, clear reason)",
    madeRow?.status === "failed" && madeRow.lookupNeeded === true && madeRow.lookupAttempts === 0 && !madeRow.email &&
      [LOOKUP_FAILED, NO_EMAIL_FROM_STRIPE].includes(madeRow.lastError ?? ""), String(madeRow?.lastError));
  const tooBig = await sendEvent(buildPaymentMetadata({ sos_purpose: "donation" }), 6_000_000);
  check("$60,000 donation (over the cap) → review, not pooled", (await Payment.findOne({ stripePaymentIntentId: tooBig.piId }).lean())?.fulfilment === "review" && tooBig.status === 200);
  check("a gift held for review gets NO tax receipt", (await DonationReceipt.countDocuments({ stripePaymentIntentId: tooBig.piId })) === 0);

  // 6b. The admin decides on gifts held for a check (review 2026-12-12, M1): admin /donations shows each one with its
  //     Stripe id and ONLY the allowed choices; a stale form is refused (compare-and-set); a release is audited.
  const tb = await Payment.findOne({ stripePaymentIntentId: tooBig.piId }).lean();
  const refundedGift = await sendEvent(buildPaymentMetadata({ sos_purpose: "donation", sos_zip: "50588", sos_ack: DONOR_ACK_VERSION, sos_ack_at: String(Math.floor(Date.now() / 1000) - 60) }), 2500);
  await Payment.updateOne({ stripePaymentIntentId: refundedGift.piId }, { $set: { refundedCents: 2500, needsReview: true, reviewReason: "Refund issued in Stripe (E2E)" } });
  const refundedRow = await Payment.findOne({ stripePaymentIntentId: refundedGift.piId }).lean();
  const donationsText = await text(ap, `${adminBase}/donations`);
  const row = ap.locator(`main:visible li[data-payment="${String(tb!._id)}"]`);
  check("admin /donations lists the held gift with its Stripe payment id and real instructions",
    donationsText.includes(tooBig.piId) && donationsText.includes("Find the payment in the Stripe dashboard") && !donationsText.includes("Check each one in Stripe"));
  check("over-the-cap gift: release to pool (all children) / general fund / keep are offered",
    (await row.locator('[data-testid="review-pool"]').count()) === 1 && (await row.locator('[data-testid="review-general"]').count()) === 1 && (await row.locator('[data-testid="review-keep"]').count()) === 1 &&
      (await row.innerText()).includes("Release to pool (all children)"));
  const refundedLi = ap.locator(`main:visible li[data-payment="${String(refundedRow!._id)}"]`);
  check("a refunded gift offers ONLY 'keep held'", (await refundedLi.locator('[data-testid="review-pool"]').count()) === 0 && (await refundedLi.locator('[data-testid="review-general"]').count()) === 0 && (await refundedLi.locator('[data-testid="review-keep"]').count()) === 1);
  // Stale form: the gift changes under the open page (as a refund/dispute webhook would) → refused, nothing written.
  await Payment.updateOne({ _id: tb!._id }, { $set: { reviewReason: `${tb!.reviewReason} | changed meanwhile (E2E)` } });
  await row.locator("button[type=submit]:not([disabled])").waitFor({ timeout: 60_000 }); // hydrated (Split now may stay disabled)
  await row.locator('[data-testid="review-pool"]').check();
  await row.locator('[data-testid="review-confirm"]').check();
  await row.locator("button[type=submit]").click();
  await row.getByText("Something changed meanwhile").waitFor({ timeout: 60_000 });
  check("stale review form refused (compare-and-set), gift still held for a check", (await Payment.findOne({ _id: tb!._id }).lean())?.needsReview === true);
  await text(ap, `${adminBase}/donations`);
  await row.locator("button[type=submit]:not([disabled])").waitFor({ timeout: 60_000 }); // hydrated (Split now may stay disabled)
  await row.locator('[data-testid="review-pool"]').check();
  await row.locator('[data-testid="review-confirm"]').check();
  await row.locator("button[type=submit]").click();
  await row.getByText("Released to the Christmas").waitFor({ timeout: 60_000 });
  const tbAfter = await Payment.findOne({ _id: tb!._id }).lean();
  check("released: held for all children, flag cleared, decision + audit recorded; no receipt (no acknowledgment) and not re-flagged",
    tbAfter?.fulfilment === "held" && tbAfter.designation === "allKids" && tbAfter.needsReview === false && tbAfter.adminReview?.choice === "pool" &&
      (await AuditLog.countDocuments({ actorUserId: admin.id, action: "donation.review", targetId: tb!._id })) === 1 &&
      (await DonationReceipt.countDocuments({ stripePaymentIntentId: tooBig.piId })) === 0 && (await row.innerText()).includes("No tax receipt"));

  // 6c. Released gift WITH the donor's acknowledgment (owner 2026-12-15): admin has no STRIPE_SECRET_KEY, so it only
  //     flags the payment (receiptWanted) and says the receipt comes with the daily job; the family money cron's
  //     backfill step makes the receipt row and clears the flag (called directly here: the whole cron is heavy).
  const ackBig = await sendEvent(buildPaymentMetadata({ sos_purpose: "donation", sos_zip: "50588", sos_ack: DONOR_ACK_VERSION, sos_ack_at: String(Math.floor(Date.now() / 1000) - 300) }), 6_000_000);
  const ab = await Payment.findOne({ stripePaymentIntentId: ackBig.piId }).lean();
  check("over-the-cap gift WITH acknowledgment → held for a check, ack stored", ab?.fulfilment === "review" && ab.needsReview === true && ab.donorAck?.version === DONOR_ACK_VERSION);
  await text(ap, `${adminBase}/donations`);
  const ackRow = ap.locator(`main:visible li[data-payment="${String(ab!._id)}"]`);
  await ackRow.locator("button[type=submit]:not([disabled])").waitFor({ timeout: 60_000 });
  await ackRow.locator('[data-testid="review-pool"]').check();
  await ackRow.locator('[data-testid="review-confirm"]').check();
  await ackRow.locator("button[type=submit]").click();
  await ackRow.getByText("Released to the Christmas").waitFor({ timeout: 60_000 });
  const abAfter = await Payment.findOne({ _id: ab!._id }).lean();
  check("release without a Stripe key in admin: receipt deferred to the daily job, payment flagged receiptWanted, no receipt row yet",
    (await ackRow.innerText()).includes("next daily job") && abAfter?.fulfilment === "held" && abAfter.receiptWanted === true &&
      (await DonationReceipt.countDocuments({ stripePaymentIntentId: ackBig.piId })) === 0, await ackRow.innerText());
  // Only rows this run flagged may exist in *_dev (the flag is new), so the real filter is safe to run here.
  const bf = await backfillWantedReceipts();
  const ackReceipts = await DonationReceipt.find({ stripePaymentIntentId: ackBig.piId }).lean();
  check("family cron backfill: the receipt row appears (once) and the flag is cleared",
    bf.created >= 1 && bf.failed === 0 && ackReceipts.length === 1 && ackReceipts[0]!.amountCents === 6_000_000 &&
      (await Payment.findOne({ _id: ab!._id }).lean())?.receiptWanted === undefined, JSON.stringify(bf));
  const bf2 = await backfillWantedReceipts();
  check("backfill is idempotent (second run: nothing to do, still one row)",
    bf2.created === 0 && (await DonationReceipt.countDocuments({ stripePaymentIntentId: ackBig.piId })) === 1, JSON.stringify(bf2));
  // The no-acknowledgment gift released above never gets a row, and its flag is gone too.
  check("no-acknowledgment release: still no receipt row, flag cleared by the backfill",
    (await DonationReceipt.countDocuments({ stripePaymentIntentId: tooBig.piId })) === 0 && (await Payment.findOne({ _id: tb!._id }).lean())?.receiptWanted === undefined);
  await text(ap, `${adminBase}/settings`); // the settings steps below use this tab

  // 7. Waiting receipts (as if Stripe gave the donor's email): switching receipts on from TODAY
  //    sends today's gift, never one from before the start day.
  const mkReceipt = async (name: string, donatedAt: Date) => {
    const id = `pi_e2ecom${name}${randomBytes(6).toString("hex")}`;
    piIds.push(id);
    await DonationReceipt.create({ stripePaymentIntentId: id, receiptNo: `SOS-2026-E2E${name.toUpperCase()}${tag.toUpperCase()}`, seasonYear: 2026, amountCents: 2500, donatedAt, email: `delivered+e2e${name}@resend.dev`, donorName: "E2E Donor", locale: "en", link: `${base}/donate` });
    return id;
  };
  const today = await mkReceipt("today", new Date());
  const old = await mkReceipt("old", new Date(Date.now() - 10 * 86_400_000));
  const fromDay = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date()); // YYYY-MM-DD
  check("receipts ON without a start day refused", (await save({ fee: "12.5", legalName: "Academy Test Charity", ein: "12-3456789", address: "1 Test St", fromDay: "" }, true)).includes("start covering"));
  const msg = await save({ fee: "12.5", legalName: "Academy Test Charity", ein: "12-3456789", address: "1 Test St", fromDay }, true);
  const [rt, ro] = await Promise.all([DonationReceipt.findOne({ stripePaymentIntentId: today }).lean(), DonationReceipt.findOne({ stripePaymentIntentId: old }).lean()]);
  check("switching receipts on emails today's waiting receipt, with the charity stored on it",
    msg.includes("waiting receipt was emailed") && rt?.status === "sent" && !!rt.sentAt && rt.issuer?.ein === "12-3456789" && rt.issuer.legalName === "Academy Test Charity", msg);
  check("a gift from BEFORE the start day is never sent a receipt", ro?.status === "pending" && !ro.sentAt);
  const settingsNow = await text(ap, `${adminBase}/settings`);
  check("admin sees receipt counts + the gift before the start day", settingsNow.includes("Sent:") && settingsNow.includes("made before"));

  // 7b. Donor email lookup retried (owner 2026-12-15). Rows made the way the code makes them when Stripe failed
  //     (donorFieldsForNewReceipt with a throwing lookup), one stuck the OLD way (no flag), one at the try cap. The
  //     family cron step is called directly with a FAKE lookup (no Stripe call) and onlyPiIds (shared dev database).
  const mkWaiting = async (name: string, extra: Record<string, unknown> = {}) => {
    const id = `pi_e2ecom${name}${randomBytes(6).toString("hex")}`;
    piIds.push(id);
    const fields = await donorFieldsForNewReceipt(id, async () => {
      throw new Error("E2E: Stripe down");
    });
    await DonationReceipt.create({ stripePaymentIntentId: id, receiptNo: `SOS-2026-E2E${name.toUpperCase()}${tag.toUpperCase()}`, seasonYear: 2026, amountCents: 2500, donatedAt: new Date(), link: `${base}/donate`, ...fields, ...extra });
    return id;
  };
  const lookA = await mkWaiting("looka");
  const lookB = await mkWaiting("lookb");
  const capped = await mkWaiting("lookcap", { lookupAttempts: MAX_LOOKUP_ATTEMPTS });
  const legacy = `pi_e2ecomlooklegacy${randomBytes(6).toString("hex")}`;
  piIds.push(legacy);
  // Exactly what the code wrote BEFORE this fix: failed, no email, that lastError, no lookup fields.
  await DonationReceipt.create({ stripePaymentIntentId: legacy, receiptNo: `SOS-2026-E2ELEGACY${tag.toUpperCase()}`, seasonYear: 2026, amountCents: 2500, donatedAt: new Date(), link: `${base}/donate`, status: "failed", lastError: NO_EMAIL_FROM_STRIPE });
  const lookText = await text(ap, `${adminBase}/donations`);
  check("admin /donations shows rows waiting for the donor's email from Stripe (and the ones that used every try)",
    lookText.includes("waiting for Stripe to give us the donor's email") && lookText.includes(`stopped after ${MAX_LOOKUP_ATTEMPTS} tries`));

  const asked: string[] = [];
  const fake: DonorLookup = async (piId) => {
    asked.push(piId);
    if (piId === lookA) return { email: "delivered+e2elookup@resend.dev", donorName: "E2E Lookup Donor", locale: "es" };
    throw new Error("E2E: Stripe still down");
  };
  const rf = await refillDonorDetails({ onlyPiIds: [lookA, capped, legacy] }, { lookup: fake });
  const [ra, rc, rl] = await Promise.all([lookA, capped, legacy].map((id) => DonationReceipt.findOne({ stripePaymentIntentId: id }).lean()));
  check("daily lookup: the old stuck row is flagged, the capped row is NOT asked about, counts reported",
    rf.marked === 1 && rf.fixed === 1 && rf.stillMissing === 1 && rf.stopped === 1 && rf.failed === 0 && asked.length === 2 && !asked.includes(capped), JSON.stringify({ rf, asked: asked.length }));
  check("daily lookup: Stripe answers → email/name/locale filled, row back to pending, lookup fields gone",
    ra?.status === "pending" && ra.email === "delivered+e2elookup@resend.dev" && ra.donorName === "E2E Lookup Donor" && ra.locale === "es" &&
      ra.lookupNeeded === undefined && ra.lookupAttempts === undefined && ra.lastError === undefined);
  check("daily lookup: still failing → try counted, reason kept; capped row untouched",
    rl?.status === "failed" && rl.lookupNeeded === true && rl.lookupAttempts === 1 && rl.lastError === LOOKUP_FAILED && rc?.lookupAttempts === MAX_LOOKUP_ATTEMPTS);
  // Two runs at once on the REAL database: every Stripe question matches exactly one counted try (compare-and-set).
  const askedB: string[] = [];
  const slow: DonorLookup = async (piId) => {
    askedB.push(piId);
    await new Promise((r) => setTimeout(r, 300));
    return { locale: "en" };
  };
  const [x1, x2] = await Promise.all([refillDonorDetails({ onlyPiIds: [lookB] }, { lookup: slow }), refillDonorDetails({ onlyPiIds: [lookB] }, { lookup: slow })]);
  const rb = await DonationReceipt.findOne({ stripePaymentIntentId: lookB }).lean();
  check("two lookups at once: never more Stripe questions than counted tries",
    askedB.length === rb?.lookupAttempts && askedB.length + x1.skipped + x2.skipped === 2 && rb.lastError === NO_EMAIL_FROM_STRIPE, JSON.stringify({ asked: askedB.length, tries: rb?.lookupAttempts, x1, x2 }));
  // The send step right after it in the cron emails the fixed row (dev prints emails instead of sending them).
  const sentNow = await sendPendingReceipts({ onlyPiId: lookA });
  check("the send step emails the fixed receipt", sentNow.sent === 1 && (await DonationReceipt.findOne({ stripePaymentIntentId: lookA }).lean())?.status === "sent", JSON.stringify(sentNow));

  // Admin "Retry failed receipts": never calls Stripe (no key in admin); rows without an email get a fresh set of tries.
  await text(ap, `${adminBase}/donations`);
  // Hydrated = THIS button enabled ("Split now" may stay disabled outside the share-out).
  const retryBtn = ap.locator("main:visible button[type=submit]:not([disabled])", { hasText: "Retry failed receipts" });
  await retryBtn.waitFor({ timeout: 60_000 });
  await retryBtn.click();
  const retryMsg = ap.locator("main:visible [role=alert], main:visible [role=status]").filter({ hasText: "queued to send again" }).first();
  await retryMsg.waitFor({ timeout: 60_000 });
  const retryText = await retryMsg.innerText();
  const lookups = Number(/(\d+) still need the donor's email/.exec(retryText)?.[1] ?? -1);
  const [rc2, rl2] = await Promise.all([capped, legacy].map((id) => DonationReceipt.findOne({ stripePaymentIntentId: id }).lean()));
  const audit = await AuditLog.findOne({ actorUserId: admin.id, action: "donation.receipts_retry" }).lean();
  check("admin retry message says how many will be looked up by the next daily job", retryText.includes("the next daily job asks Stripe again") && lookups >= 3, retryText);
  check("admin retry: the capped row gets a fresh set of tries (0), still waiting for its email; audited with counts",
    rc2?.lookupAttempts === 0 && rc2.lookupNeeded === true && rc2.status === "failed" && rl2?.lookupAttempts === 0 &&
      (audit?.details as { lookups?: number } | undefined)?.lookups === lookups, JSON.stringify(audit?.details));
  const esText = await text(ap, `${adminBase}/es/donations`);
  check("Spanish admin /donations: rows waiting for the donor's email", esText.includes("que Stripe nos dé el correo del donante"));
  await text(ap, `${adminBase}/settings`);

  // 8. Public page now promises the receipt and names the charity; season total shown.
  const page2 = await text(visitor, `${base}/donate`);
  check("donate page names the 501(c)(3) and EIN once receipts are on", page2.includes("Academy Test Charity") && page2.includes("12-3456789"));
  check("season total shown", (await visitor.locator('main:visible [data-testid="season-total"]').count()) === 1);

  // 9. Thanks page: real unpaid session → not completed; unknown → not found; a non-donation session → not found.
  const s = await getStripe().checkout.sessions.create({
    ui_mode: "embedded_page", mode: "payment", metadata: md, return_url: `${base}/donate/thanks?session_id={CHECKOUT_SESSION_ID}`,
    line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: 2500, product_data: { name: "E2E community gift" } } }],
  });
  sessionIds.push(s.id);
  check("thanks: unpaid session → 'wasn't completed'", (await text(visitor, `${base}/donate/thanks?session_id=${s.id}`)).includes("wasn't completed"));
  check("thanks: unknown session → not found", (await text(visitor, `${base}/donate/thanks?session_id=cs_test_${"q".repeat(20)}`)).includes("couldn't find"));
  const other = await getStripe().checkout.sessions.create({
    ui_mode: "embedded_page", mode: "payment", return_url: `${base}/x?session_id={CHECKOUT_SESSION_ID}`,
    metadata: buildPaymentMetadata({ sos_purpose: "tip", sos_kid_id: "a".repeat(24), sos_family_id: "b".repeat(24) }),
    line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: 500, product_data: { name: "E2E not a donation" } } }],
  });
  sessionIds.push(other.id);
  check("thanks: someone's tip session isn't shown here", (await text(visitor, `${base}/donate/thanks?session_id=${other.id}`)).includes("couldn't find"));

  // 10. Spanish.
  const es = await newPage();
  check("Spanish donate page", (await text(es, `${base}/es/donate`)).includes("Dona a los niños"));
  check("no browser errors", errors.length === 0, errors.slice(0, 3).join(" || "));
} catch (err) {
  report();
  console.error("CRASHED:", err);
  throw err;
} finally {
  await browser.close();
  for (const id of sessionIds) await getStripe().checkout.sessions.expire(id).catch(() => undefined);
  await DonationReceipt.collection.deleteMany({ stripePaymentIntentId: { $in: piIds } });
  await Payment.collection.deleteMany({ stripePaymentIntentId: { $in: piIds } });
  await StripeEvent.collection.deleteMany({ eventId: { $in: evtIds } });
  await AuditLog.collection.deleteMany({ actorUserId: new mongoose.Types.ObjectId(admin.id) });
  await User.collection.deleteOne({ _id: new mongoose.Types.ObjectId(admin.id) });
  // Put the real settings back exactly as they were.
  await PlatformSettings.collection.deleteOne({ key: "platform" });
  if (savedSettings) await PlatformSettings.collection.insertOne(savedSettings);
  await mongoose.disconnect();
}
process.exit(report());
