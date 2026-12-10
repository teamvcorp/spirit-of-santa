/**
 * Real-browser E2E (Edge) for deed helpers H4 (docs/plans/deed-helpers.md "Kid board + finishing a deed" + "Sharing"):
 * the child's "Good deeds you can do" board, recording a deed "From an offer", thanks/tip for the person who offered
 * (helper page + requester email, suggested tip pre-selected), the helper's pay-later opt-in, and the parent's
 * per-child sharing switch (Kid.publicAsks). Runs against the family DEV server, so emails are PRINTED to its log.
 *
 *   cd apps/family && NEXTAUTH_URL=http://localhost:3010 AUTH_URL=http://localhost:3010 npx next dev --port 3010 > <log>
 *   node --conditions=react-server --env-file=apps/family/.env.local scripts/e2e/browser-deed-board.ts \
 *        http://localhost:3010 <dev-log-file>
 *
 * Covers:
 *  1. a helper's offer + a public request, both approved → the kid page (no PIN) lists both: deed, "From <helper>" /
 *     "From a neighbor", when; NEVER the place, the requester's name or email;
 *  2. the parent deed form (PIN) "From an offer" → the deed copies the offer (+ its suggested tip, offerId), the offer is
 *     done and linked ONCE (audit deed_offer.done); recording it again is refused; two records racing on one offer →
 *     exactly one deed;
 *  3. the helper's own /h/ page shows "Say thanks / Tip" → the deed's /d/ link (another helper's page doesn't);
 *  4. season frozen (today): /d/ keeps the existing "giving closed" behaviour (thanks only) and /h/ shows no pay-later;
 *     season opened in the dev DB only (restored in `finally`): /d/ pre-selects the suggested tip with "Suggested by the
 *     person who asked", /h/ shows the existing pay-later form (box unticked, suggested amount selected);
 *  5. the requester's offer recorded → ONE "done" email with the /d/ link and no family/child/place/deed/requester names;
 *  6. sharing OFF (parent child page, PIN, note shown, audited) → no Share button, no ask form on /k/, the server refuses
 *     a new request AND the confirm click of an earlier one; the tip on /k/ still shows; /k/ link-preview tags never name
 *     the child; ON again → all back.
 * *_dev database only. Creates and removes all its own data.
 */
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { chromium, type Page } from "playwright-core";
import { ActionToken, AuditLog, connectDb, Deed, DeedOffer, DeedType, Family, FamilyHelper, Kid, Lock, NewsSubscription, RateLimit, Season, User } from "@repo/db";
import { hashSecret } from "@repo/auth/password";
import { recordDeed } from "@repo/deeds/deeds";
import { confirmRequestEmail, createHelperOffer, parentDecideOffer } from "@repo/deeds/offers";
import { deedToken, donationToken, hashDeedToken, helperToken } from "@repo/deeds/qr";
import { submitPublicRequest } from "@repo/deeds/requests";
import { calendarDateIn, getSeasonYear, isoDay } from "@repo/lib/season";
import { DAY_MS } from "@repo/lib/time";
import { getSeasonState } from "@repo/stores/season";
import { makeChecks } from "./lib.ts";

const [base, logFile] = process.argv.slice(2);
if (!base || !logFile) throw new Error("usage: browser-deed-board.ts <familyUrl> <devLogFile>");
const { check, report } = makeChecks();
const tag = randomBytes(4).toString("hex");
const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
// Pay-later/tip forms count per visitor; a re-run within 15 minutes must not be refused. Dev DB, these counters only.
await RateLimit.collection.deleteMany({ key: /^qr-(deed-request|view|act|tip|paylater):/ });

// ── Season: offers + deeds need open or frozen (frozen today). Opened later only for the tip checks. ────────────────
const year = getSeasonYear(new Date());
const savedSeason = await Season.collection.findOne({ year });
let seasonChanged = false;
const restoreSeason = async () => {
  if (!seasonChanged) return;
  await Season.collection.deleteOne({ year });
  if (savedSeason) await Season.collection.insertOne(savedSeason);
};
const inDays = (d: number) => isoDay(calendarDateIn(new Date(Date.now() + d * DAY_MS)));
const openSeason = async () => {
  seasonChanged = true;
  await Season.collection.updateOne({ year }, { $set: { year, freezeDate: inDays(5), forceFrozen: false }, $unset: { closeDate: "" } }, { upsert: true });
};
const phase0 = (await getSeasonState()).phase;
if (phase0 !== "open" && phase0 !== "frozen") await openSeason();
console.log(`season phase: ${(await getSeasonState()).phase}`);

// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────────────────────────────
const PW = `board pass ${tag}`;
const PIN = "6284";
const registered = { status: "registered", registeredAt: new Date(), method: "card" } as const;
const user = await User.create({ email: `e2e-board-parent-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(PW), role: "parent", status: "active", locale: "en" });
const fam = await Family.create({ ownerUserId: user._id, familyName: `Boardfam${tag}`, parentPinHash: await hashSecret(PIN), consent: { version: "test", acceptedAt: new Date() } });
await User.updateOne({ _id: user._id }, { $set: { familyId: fam._id } });
// No publicAsks value at all: a child saved before H4 must count as ON (default sharing ON, owner 2026-12-09).
const kid = await Kid.create({ familyId: fam._id, firstName: `Kidfirst${tag}`, birthYear: 2016, displayName: `Twinkle${tag}`, registration: registered });
await Kid.collection.updateOne({ _id: kid._id }, { $unset: { publicAsks: "" } });
const kidId = String(kid._id);
const kTok = donationToken(kidId, 1);
await Kid.updateOne({ _id: kid._id }, { $set: { donationLinkVersion: 1, donationTokenHash: hashDeedToken(kTok) } });
const type = await DeedType.create({ title: { en: `Rake the leaves ${tag}`, es: `Rastrillar hojas ${tag}` }, active: true, sortOrder: 9999 });
const mkHelper = async (name: string) => {
  const h = await FamilyHelper.create({ familyId: fam._id, displayName: name, email: `e2e-board-${name.toLowerCase()}-${tag}@spiritofsanta.test`, status: "active", kidIds: [kid._id], acceptedAt: new Date() });
  const token = helperToken(String(h._id), 1);
  await FamilyHelper.updateOne({ _id: h._id }, { $set: { linkTokenHash: hashDeedToken(token) } });
  return { id: String(h._id), familyId: String(fam._id), kidIds: [kidId], linkVersion: 1, token };
};
const rose = await mkHelper(`Rose${tag}`);
const otto = await mkHelper(`Otto${tag}`);
const parent = { id: String(user._id), familyId: String(fam._id) };
const PLACE = `SECRET-PLACE-${tag}`;
const reqEmail = `e2e-board-req-${tag}@spiritofsanta.test`;
const req2Email = `e2e-board-req2-${tag}@spiritofsanta.test`;
const req3Email = `e2e-board-req3-${tag}@spiritofsanta.test`;
const allEmails = [reqEmail, req2Email, req3Email];
const REQ_NAME = `Pat Asker ${tag}`;
const secrets = [`Boardfam${tag}`, `Kidfirst${tag}`, `Twinkle${tag}`, PLACE, REQ_NAME, `Shovel the walk ${tag}`];

const log = () => readFileSync(logFile, "utf8");
async function emailBlock(to: string, template: string): Promise<string | null> {
  for (let i = 0; i < 30; i++) {
    const block = log().split("[email:dev] to=").filter((b) => b.startsWith(`${to} template=${template}`)).at(-1);
    if (block) return block.split("[email:dev] ---- end")[0]!;
    await new Promise((r) => setTimeout(r, 500));
  }
  return null;
}
const emailCount = (to: string, template: string) => log().split("[email:dev] to=").filter((b) => b.startsWith(`${to} template=${template}`)).length;
const noSecrets = (text: string | null) => !!text && secrets.every((s) => !text.includes(s));
const publicRaw = (email: string, name: string, deed: string) => ({
  deed: { other: deed },
  when: { day: inDays(1), part: "afternoon" },
  where: PLACE,
  suggestedTipCents: 2500,
  requester: { name, email },
  agree: true,
  adult: true,
  locale: "en",
});

const browser = await chromium.launch({ channel: "msedge", headless: true });
const errors: string[] = [];
const hydrated = (p: Page) =>
  p.waitForFunction(
    () => {
      const b = [...document.querySelectorAll("main button[type=submit]")].filter((x) => x.checkVisibility());
      return b.length > 0 && b.every((x) => !(x as HTMLButtonElement).disabled);
    },
    undefined,
    { timeout: 90_000 },
  );
/** Go to a PIN-protected page; enter the PIN when the parent area asks for it, then wait for `ready`. */
async function gotoPin(p: Page, path: string, ready: string) {
  await p.goto(`${base}${path}`);
  await p.locator(`main:visible [name="pin"], main:visible ${ready}`).first().waitFor({ timeout: 90_000 });
  if ((await p.locator('main:visible [name="pin"]').count()) > 0) {
    await hydrated(p);
    await p.fill('main:visible [name="pin"]', PIN);
    await p.click("main:visible button[type=submit]");
    await p.locator(`main:visible ${ready}`).first().waitFor({ timeout: 90_000 });
  }
}
/** The parent records `offerId` from the deed form (PIN) and lands back on the kid page. */
async function recordFromOffer(p: Page, offerId: string) {
  await gotoPin(p, `/kids/${kidId}/deed`, '[data-testid="from-offer"]');
  await hydrated(p);
  await p.check(`main input[name="choice"][value="offer:${offerId}"]`);
  await p.click('main form:has([data-testid="from-offer"]) button[type=submit]');
  await p.waitForURL((u) => u.pathname.endsWith(`/kids/${kidId}`), { timeout: 90_000 });
}

try {
  // ── 1. Two approved offers → the kid board ────────────────────────────────────────────────────────────────────────
  const helperOffer = await createHelperOffer(rose, { kidIds: [kidId], deed: { deedTypeId: String(type._id) }, when: { day: inDays(1), part: "morning" }, where: PLACE, suggestedTipCents: 1000 });
  const raceOffer = await createHelperOffer(rose, { kidIds: [kidId], deed: { other: `Race deed ${tag}` }, when: { day: inDays(2), part: "any" }, where: PLACE });
  const sub = await submitPublicRequest(kTok, publicRaw(reqEmail, REQ_NAME, `Shovel the walk ${tag}`), { origin: base });
  const pubOffer = await DeedOffer.findOne({ "requester.email": reqEmail }).lean();
  if (!helperOffer.ok || !raceOffer.ok || !sub.ok || !pubOffer) throw new Error("fixture offers failed");
  const pubId = String(pubOffer._id);
  await confirmRequestEmail(pubId, reqEmail);
  for (const id of [helperOffer.offerId, raceOffer.offerId, pubId]) await parentDecideOffer(parent, id, "yes");
  check("fixtures: three approved offers", (await DeedOffer.countDocuments({ familyId: fam._id, status: "approved" })) === 3);

  const pctx = await browser.newContext();
  const pg = await pctx.newPage();
  pg.on("pageerror", (e) => errors.push(e.message));
  await pg.goto(`${base}/signin`);
  await hydrated(pg);
  await pg.fill('[name="email"]', user.email);
  await pg.fill('[name="password"]', PW);
  await pg.click("main:visible button[type=submit]");
  await pg.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 90_000 });

  await pg.goto(`${base}/kids/${kidId}`);
  await pg.locator('main [data-testid="kid-board"]').waitFor({ timeout: 90_000 });
  const board = await pg.locator('main [data-testid="kid-board"]').innerText();
  const helperRow = await pg.locator(`main [data-testid="kid-board-row"][data-id="${helperOffer.offerId}"]`).innerText();
  const pubRow = await pg.locator(`main [data-testid="kid-board-row"][data-id="${pubId}"]`).innerText();
  check("kid board: 'Good deeds you can do' lists the approved offers", (await pg.locator("main").innerText()).includes("Good deeds you can do") && (await pg.locator('main [data-testid="kid-board-row"]').count()) === 3);
  check("kid board: helper row = catalog title + 'From <helper>' + when", helperRow.includes(`Rake the leaves ${tag}`) && helperRow.includes(`From Rose${tag}`) && helperRow.includes("morning"));
  check("kid board: public request = 'From a neighbor' (never the requester's name)", pubRow.includes("From a neighbor") && pubRow.includes(`Shovel the walk ${tag}`));
  check("kid board: NEVER the place, the requester's name or email", !board.includes(PLACE) && !board.includes(REQ_NAME) && !board.includes(reqEmail) && !(await pg.content()).includes(PLACE));
  check("sharing ON by default (no stored value): Share / Copy link button on the kid page", (await pg.locator('main [data-testid="share-kid-link"]').count()) === 1);

  // ── 2. Record from an offer (PIN) ─────────────────────────────────────────────────────────────────────────────────
  await recordFromOffer(pg, helperOffer.offerId);
  const hDeed = await Deed.findOne({ offerId: helperOffer.offerId }).lean();
  const hOffer = await DeedOffer.findById(helperOffer.offerId).lean();
  check("recorded from the offer: deed copies the catalog type + suggested tip + offerId", !!hDeed && String(hDeed.deedTypeId) === String(type._id) && hDeed.suggestedTipCents === 1000 && hDeed.status === "pending");
  check("offer done, linked to that deed, closed with purgeAt; audit deed_offer.done once", hOffer?.status === "done" && String(hOffer.deedId) === String(hDeed?._id) && !!hOffer.purgeAt && (await AuditLog.countDocuments({ action: "deed_offer.done", targetId: helperOffer.offerId })) === 1);
  check("deed.create audit names the offer", (await AuditLog.countDocuments({ action: "deed.create", "details.offerId": helperOffer.offerId } as never)) === 1);
  const again = await recordDeed(parent, kidId, { offerId: helperOffer.offerId }, "en");
  check("recording the same offer again is refused (offerUnavailable), no second deed", !again.ok && again.error === "offerUnavailable" && (await Deed.countDocuments({ offerId: helperOffer.offerId })) === 1);
  await pg.locator('main [data-testid="kid-board"]').waitFor({ timeout: 90_000 });
  check("a done offer leaves the kid board", (await pg.locator(`main [data-testid="kid-board-row"][data-id="${helperOffer.offerId}"]`).count()) === 0);
  const race = await Promise.all([recordDeed(parent, kidId, { offerId: raceOffer.offerId }, "en"), recordDeed(parent, kidId, { offerId: raceOffer.offerId }, "en")]);
  check(
    "two records racing on one offer: exactly one deed, the other refused",
    race.filter((r) => r.ok).length === 1 && race.some((r) => !r.ok && r.error === "offerUnavailable") && (await Deed.countDocuments({ offerId: raceOffer.offerId })) === 1 && (await DeedOffer.findById(raceOffer.offerId).lean())?.status === "done",
  );

  // ── 3. The helper's own page: "Say thanks / Tip" → the deed's /d/ link ────────────────────────────────────────────
  const dTok = deedToken(String(hDeed!._id));
  const hctx = await browser.newContext();
  const hp = await hctx.newPage();
  hp.on("pageerror", (e) => errors.push(e.message));
  await hp.goto(`${base}/h/${rose.token}`);
  const rowSel = `main [data-testid="helper-offer"][data-id="${helperOffer.offerId}"]`;
  const thanksRow = hp.locator(`${rowSel}[data-status="done"]:has([data-testid="helper-thanks-link"])`);
  await thanksRow.waitFor({ timeout: 90_000 });
  const href = (await thanksRow.locator('[data-testid="helper-thanks-link"]').getAttribute("href")) ?? "";
  check("helper page: a done offer shows 'Say thanks / Tip' linking to the deed's /d/ page", href.endsWith(`/d/${dTok}`) && (await thanksRow.innerText()).includes("Say thanks / Tip"));
  check("helper page never shows the place", !(await hp.content()).includes(PLACE));
  await hp.goto(`${base}/h/${otto.token}`);
  await hp.locator('main [data-testid="helper-name"]').waitFor({ timeout: 90_000 });
  check("another helper's page has no thanks link (only the helper who posted it)", (await hp.locator('main [data-testid="helper-thanks-link"]').count()) === 0 && !(await hp.content()).includes(dTok));

  // ── 4. Tip pre-selection + pay-later (frozen: existing closed behaviour; then opened in the dev DB) ───────────────
  if ((await getSeasonState()).phase === "frozen") {
    await hp.goto(`${base}/d/${dTok}`);
    await hp.locator('main [data-testid="kid-name"]').waitFor({ timeout: 90_000 });
    const frozenD = await hp.locator("main").innerText();
    check("frozen: /d/ keeps the existing behaviour (thanks only, giving closed, no tip form)", frozenD.includes("Say thank you") && (await hp.locator('main input[name="amount"]').count()) === 0 && (await hp.locator('main [data-testid="suggested-tip"]').count()) === 0);
    await hp.goto(`${base}/h/${rose.token}`);
    await hp.locator(`${rowSel} [data-testid="helper-thanks"]`).waitFor({ timeout: 90_000 });
    check("frozen: helper page shows no pay-later form", (await hp.locator('main [data-testid="helper-thanks"] input[name="phone"]').count()) === 0);
    await openSeason(); // dev DB only, restored in finally
  }
  await hp.goto(`${base}/d/${dTok}`);
  await hp.locator('main [data-testid="suggested-tip"]').waitFor({ timeout: 90_000 });
  const dText = await hp.locator("main").innerText();
  check("/d/ page: 'Suggested by the person who asked ($10.00). Tips are never required'", dText.includes("Suggested by the person who asked ($10.00). Tips are never required"));
  check("/d/ page: the suggested $10 is pre-selected in the tip form (not the usual $5)", (await hp.locator('main form:has([data-testid="suggested-tip"]) input[name="amount"][value="1000"]').isChecked()) && !(await hp.locator('main form:has([data-testid="suggested-tip"]) input[name="amount"][value="500"]').isChecked()));
  check("/d/ page: saying thank you stays free (button present)", dText.includes("Say thank you"));
  await hp.goto(`${base}/h/${rose.token}`);
  const plForm = hp.locator(`${rowSel} [data-testid="helper-thanks"] form:has(input[name="phone"])`);
  await plForm.waitFor({ timeout: 90_000 });
  check("helper page: the EXISTING pay-later form, consent box unticked, suggested $10 selected",
    (await plForm.locator('input[type="checkbox"]').count()) === 1 && !(await plForm.locator('input[type="checkbox"]').isChecked()) && (await plForm.locator('input[name="amount"][value="1000"]').isChecked()) && (await plForm.innerText()).includes("Reply STOP to opt out"));

  // ── 5. The requester's offer recorded → "done" email with the /d/ link only ───────────────────────────────────────
  await recordFromOffer(pg, pubId);
  const pDeed = await Deed.findOne({ offerId: pubId }).lean();
  check("public offer recorded: 'Other' text copied as 'pending' (shown; admin spot-check optional), suggested tip kept", pDeed?.customReview === "pending" && pDeed.customParentOk === true && pDeed.customDescription === `Shovel the walk ${tag}` && pDeed.suggestedTipCents === 2500 && (await DeedOffer.findById(pubId).lean())?.status === "done");
  const doneMail = await emailBlock(reqEmail, "deedOfferDone");
  check("requester emailed: the deed's /d/ link", !!doneMail && doneMail.includes(`/d/${deedToken(String(pDeed?._id))}`), doneMail?.slice(0, 200) ?? "no email");
  check("requester 'done' email: no family, child, place, deed text or requester name", noSecrets(doneMail));
  check("requester 'done' email sent once", emailCount(reqEmail, "deedOfferDone") === 1);

  // ── 6. Sharing switch (parent child page, PIN) ────────────────────────────────────────────────────────────────────
  // An unconfirmed request made while sharing is ON: its confirm click must be refused once sharing is OFF.
  await submitPublicRequest(kTok, publicRaw(req2Email, "Lee Late", `Walk the dog ${tag}`), { origin: base });
  const late = await DeedOffer.findOne({ "requester.email": req2Email }).lean();
  await gotoPin(pg, `/parent/kids/${kidId}`, '[data-testid="public-asks"]');
  const card = await pg.locator('main [data-testid="sharing-card"]').innerText();
  check("parent child page: sharing ON with the note 'Turn this off if it isn't right for your child's age'", card.includes("Turn this off if it isn't right for your child's age.") && (await pg.locator('main [data-testid="public-asks-state"]').getAttribute("data-on")) === "true");
  await hydrated(pg);
  await pg.click('main [data-testid="public-asks"] button[type=submit]');
  await pg.locator('main [data-testid="public-asks-state"][data-on="false"]').waitFor({ timeout: 90_000 });
  check("turned OFF: stored false + audit kid.public_asks {on:false}", (await Kid.findById(kid._id).lean())?.publicAsks === false && (await AuditLog.countDocuments({ action: "kid.public_asks", targetId: kid._id, "details.on": false } as never)) === 1);
  await pg.goto(`${base}/kids/${kidId}`);
  await pg.locator('main [data-testid="kid-deeds"]').waitFor({ timeout: 90_000 });
  check("OFF: no Share button on the kid page (donation link still shown)", (await pg.locator('main [data-testid="share-kid-link"]').count()) === 0 && (await pg.locator("main [data-donate-url]").count()) === 1);
  const sctx = await browser.newContext();
  const sp = await sctx.newPage();
  sp.on("pageerror", (e) => errors.push(e.message));
  await sp.goto(`${base}/k/${kTok}`);
  await sp.locator('main [data-testid="kid-name"]').waitFor({ timeout: 90_000 });
  check("OFF: /k/ has no 'Ask for a good deed' form, the tip still shows", (await sp.locator('main [data-testid="ask-section"]').count()) === 0 && (await sp.locator('main input[name="amount"]').count()) > 0);
  const refused = await submitPublicRequest(kTok, publicRaw(req3Email, "Sam Script", `Scripted ${tag}`), { origin: base });
  check("OFF: the server refuses a scripted request (nothing saved)", !refused.ok && refused.error === "notFound" && !(await DeedOffer.exists({ "requester.email": req3Email })));
  const lateConfirm = await confirmRequestEmail(String(late?._id), req2Email);
  check("OFF: the confirm click of an earlier request is refused (never reaches the parent)", !lateConfirm.ok && (await DeedOffer.findById(late?._id).lean())?.status === "unconfirmed");
  const og = await sp.evaluate(() => [...document.querySelectorAll('meta[property^="og:"], meta[name^="twitter:"], title')].map((m) => m.getAttribute("content") ?? m.textContent ?? "").join(" | "));
  check("/k/ link preview (og/twitter/title) never names the child", og.length > 0 && !og.includes(`Twinkle${tag}`) && !og.includes(`Kidfirst${tag}`), og.slice(0, 160));

  await gotoPin(pg, `/parent/kids/${kidId}`, '[data-testid="public-asks"]');
  await hydrated(pg);
  await pg.click('main [data-testid="public-asks"] button[type=submit]');
  await pg.locator('main [data-testid="public-asks-state"][data-on="true"]').waitFor({ timeout: 90_000 });
  await pg.goto(`${base}/kids/${kidId}`);
  await pg.locator('main [data-testid="share-kid-link"]').waitFor({ timeout: 90_000 });
  await sp.goto(`${base}/k/${kTok}`);
  await sp.locator('main [data-testid="ask-section"]').waitFor({ timeout: 90_000 });
  const back = await submitPublicRequest(kTok, publicRaw(req3Email, "Sam Back", `Back on ${tag}`), { origin: base });
  check("ON again: Share button + ask form back, a request is accepted, audit on:true", back.ok && (await DeedOffer.exists({ "requester.email": req3Email })) !== null && (await AuditLog.countDocuments({ action: "kid.public_asks", targetId: kid._id, "details.on": true } as never)) === 1);

  check("no browser errors", errors.length === 0, errors.slice(0, 3).join(" | "));
} catch (err) {
  report();
  console.error("CRASHED:", err);
  process.exitCode = 1;
} finally {
  await browser.close();
  const offers = (await DeedOffer.find({ familyId: fam._id }).select("_id").lean()).map((o) => o._id);
  const deeds = (await Deed.find({ familyId: fam._id }).select("_id").lean()).map((d) => d._id);
  await AuditLog.collection.deleteMany({ targetId: { $in: [...offers, ...deeds, fam._id, user._id, kid._id] } });
  await DeedOffer.collection.deleteMany({ familyId: fam._id });
  await Deed.collection.deleteMany({ familyId: fam._id });
  await ActionToken.collection.deleteMany({ $or: [{ email: { $in: [...allEmails, user.email] } }, { offerId: { $in: offers } }] } as never);
  await NewsSubscription.collection.deleteMany({ email: { $in: allEmails } });
  await FamilyHelper.collection.deleteMany({ familyId: fam._id });
  await Lock.collection.deleteMany({ _id: { $in: [`kid-requests:${kidId}`, `kid-deeds:${kidId}`, `helper-offers:${rose.id}`, `helper-offers:${otto.id}`] } as never });
  await DeedType.collection.deleteMany({ _id: type._id });
  await Kid.collection.deleteMany({ familyId: fam._id });
  await Family.collection.deleteMany({ _id: fam._id });
  await User.collection.deleteMany({ _id: user._id });
  await restoreSeason();
  await mongoose.disconnect();
}
process.exit(report() || process.exitCode || 0);
