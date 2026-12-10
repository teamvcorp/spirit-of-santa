/**
 * Real-browser E2E (Edge) for deed helpers H3 (docs/plans/deed-helpers.md "Public requests"): "Ask for a good deed" on a
 * child's /k/ page, the email confirm, the parent's Yes / No and the requester's emails. Runs against the family DEV
 * server, so emails are PRINTED to its log (read here, like browser-deed-helpers.ts).
 *
 *   cd apps/family && NEXTAUTH_URL=http://localhost:3010 AUTH_URL=http://localhost:3010 npx next dev --port 3010 > <log>
 *   node --conditions=react-server --env-file=apps/family/.env.local scripts/e2e/browser-deed-requests.ts \
 *        http://localhost:3010 <dev-log-file>
 *
 * Covers:
 *  1. the form on /k/: safety line, news box PRE-TICKED with the owner's disclosure, required ticks → submit → the
 *     request is "unconfirmed" (news tick only RECORDED), hidden from the parent;
 *  2. the confirm email carries NO typed text (no name, deed, place) and no family/child names; opening the link (3x)
 *     uses nothing; the button confirms → pending_parent + audit, the parent gets "offer waiting", news subscribed with
 *     source "requester"; the link works once;
 *  3. the parent queue shows the requester's contact details + the place; Yes → "The family said yes. A parent will
 *     contact you." / No → "can't this time": neither names the family, a child or the place;
 *  4. news: unticked → nothing recorded; an address that UNSUBSCRIBED before is NOT re-subscribed;
 *  5. an unconfirmed request never reaches the parent and expires after 48 h (the link then fails);
 *  6. honeypot → the normal answer, nothing saved; daily caps answer like success, nothing saved; the per-child cap
 *     counts CONFIRMED requests only (unconfirmed junk blocks nothing; the confirm click past the cap is "busy");
 *  7. "Send a tip" on the same page: frozen today → the existing "closed" note (and the ask form still shows); with the
 *     season opened in the dev DB only → $10 opens Stripe's embedded checkout (restored in `finally`).
 * *_dev database only. Creates and removes all its own data.
 */
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import mongooseLib from "mongoose";
import { chromium, type Page } from "playwright-core";
import { ActionToken, AuditLog, connectDb, DeedOffer, Family, Kid, Lock, NewsSubscription, RateLimit, Season, trusted, User } from "@repo/db";
import { hashSecret } from "@repo/auth/password";
import { confirmRequestEmail, expireOffers, listParentQueue } from "@repo/deeds/offers";
import { donationToken, hashDeedToken } from "@repo/deeds/qr";
import { confirmDeedRequest, submitPublicRequest } from "@repo/deeds/requests";
import { createActionToken } from "@repo/auth/tokens";
import { DEED_REQUESTS_PER_EMAIL_PER_DAY, DEED_REQUESTS_PER_KID_PER_DAY } from "@repo/lib/limits";
import { REQUESTER_NEWS_CONSENT_VERSION } from "@repo/lib/news";
import { calendarDateIn, getSeasonYear, isoDay } from "@repo/lib/season";
import { DAY_MS } from "@repo/lib/time";
import { getSeasonState } from "@repo/stores/season";
import { makeChecks } from "./lib.ts";

const [base, logFile] = process.argv.slice(2);
if (!base || !logFile) throw new Error("usage: browser-deed-requests.ts <familyUrl> <devLogFile>");
const { check, report } = makeChecks();
const tag = randomBytes(4).toString("hex");
const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
// This run sends 5 forms from one address (the per-visitor limit is 10 per 15 minutes): start from a clean counter so
// a re-run within 15 minutes isn't refused. Dev DB only, and only this form's own counter.
await RateLimit.collection.deleteMany({ key: /^qr-deed-request:/ });

// ── Season: requests need open or frozen (frozen today). Saved now; changed later only for the tip check. ───────────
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
const PW = `requests pass ${tag}`;
const PIN = "5937";
const registered = { status: "registered", registeredAt: new Date(), method: "card" } as const;
const user = await User.create({ email: `e2e-req-parent-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(PW), role: "parent", status: "active", locale: "en" });
const fam = await Family.create({ ownerUserId: user._id, familyName: `Reqfam${tag}`, parentPinHash: await hashSecret(PIN), consent: { version: "test", acceptedAt: new Date() } });
await User.updateOne({ _id: user._id }, { $set: { familyId: fam._id } });
const kid1 = await Kid.create({ familyId: fam._id, firstName: `Kidfirst${tag}`, birthYear: 2017, displayName: `Sparkle${tag}`, registration: registered });
const kid2 = await Kid.create({ familyId: fam._id, firstName: `Kidtwo${tag}`, birthYear: 2018, displayName: `Comet${tag}`, registration: registered });
const tok1 = donationToken(String(kid1._id), 1);
const tok2 = donationToken(String(kid2._id), 1);
await Kid.updateOne({ _id: kid1._id }, { $set: { donationLinkVersion: 1, donationTokenHash: hashDeedToken(tok1) } });
await Kid.updateOne({ _id: kid2._id }, { $set: { donationLinkVersion: 1, donationTokenHash: hashDeedToken(tok2) } });
const mail = (who: string) => `e2e-req-${who}-${tag}@spiritofsanta.test`;
const [patEmail, leeEmail, unsubEmail, staleEmail, botEmail, capEmail, capEmail2, capEmail3] = ["pat", "lee", "unsub", "stale", "bot", "cap", "cap2", "cap3"].map(mail) as [string, string, string, string, string, string, string, string];
const allEmails = [patEmail, leeEmail, unsubEmail, staleEmail, botEmail, capEmail, capEmail2, capEmail3];
const secrets = [`Reqfam${tag}`, `Kidfirst${tag}`, `Sparkle${tag}`, `Kidtwo${tag}`, `Comet${tag}`, `PUBLIC-PLACE-${tag}`];
const parent = { id: String(user._id), familyId: String(fam._id) };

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
const linkIn = (block: string | null, path: string) => (block ? new RegExp(`https?://\\S+${path}\\S*`).exec(block)?.[0] ?? null : null);
const noSecrets = (text: string | null) => !!text && secrets.every((s) => !text.includes(s));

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

/** Fill and send the "Ask for a good deed" form on the /k/ page `p` is showing. */
async function ask(p: Page, o: { name: string; email: string; deed: string; news?: boolean; phone?: string; honeypot?: boolean }) {
  const form = p.locator('main [data-testid="ask-deed"]');
  await form.waitFor({ timeout: 90_000 });
  await hydrated(p);
  await form.locator('input[name="name"]').fill(o.name);
  await form.locator('input[name="email"]').fill(o.email);
  if (o.phone) await form.locator('input[name="phone"]').fill(o.phone);
  if (o.news === false) await form.locator('[data-testid="ask-news"]').uncheck();
  await form.locator('[data-testid="choice-other"]').check();
  await form.locator('textarea[name="other"]').fill(o.deed);
  await form.locator('select[name="part"]').selectOption("afternoon");
  await form.locator('input[name="where"]').fill(`PUBLIC-PLACE-${tag}`);
  await form.locator('input[name="tip"][value="500"]').check();
  await form.locator('[data-testid="ask-agree"]').check();
  await form.locator('[data-testid="ask-adult"]').check();
  if (o.honeypot) await form.locator('input[name="company_url"]').evaluate((el) => ((el as HTMLInputElement).value = "http://spam.example"));
  await form.locator("button[type=submit]").click();
  await p.locator("main").getByText("Check your email for a link to confirm your request").waitFor({ timeout: 90_000 });
}
const offerFor = (email: string) => DeedOffer.findOne({ familyId: fam._id, "requester.email": email }).select("+requester +where").lean();

/** Open /parent, entering the PIN whenever the parent area asks for it (it locks itself after a while). */
async function openParent(p: Page) {
  await p.goto(`${base}/parent`);
  // The PIN redirect may land after the first URL is shown: wait for the PIN field OR the offers card.
  await p.locator('main:visible [name="pin"], main:visible [data-testid="deed-offers"]').first().waitFor({ timeout: 90_000 });
  if ((await p.locator('main:visible [name="pin"]').count()) > 0) {
    await hydrated(p);
    await p.fill('main:visible [name="pin"]', PIN);
    await p.click("main:visible button[type=submit]");
    await p.waitForURL((u) => u.pathname.endsWith("/parent"), { timeout: 90_000 });
    await p.locator('main:visible [data-testid="deed-offers"]').waitFor({ timeout: 90_000 });
  }
}

/** Open a confirm link in the browser and press the button; returns the page text after. */
async function confirmIn(p: Page, link: string) {
  await p.goto(link);
  await p.locator('main [data-testid="confirm-request"]').waitFor({ timeout: 90_000 });
  await hydrated(p);
  await p.locator("main button[type=submit]").click();
  await p.locator("main [role=status], main [role=alert]").first().waitFor({ timeout: 90_000 });
  return p.locator("main").innerText();
}

try {
  const sctx = await browser.newContext();
  const sp = await sctx.newPage();
  sp.on("pageerror", (e) => errors.push(e.message));

  // ── 1. The form on /k/ ────────────────────────────────────────────────────────────────────────────────────────────
  await sp.goto(`${base}/k/${tok1}`);
  await sp.locator('main [data-testid="ask-section"]').waitFor({ timeout: 90_000 });
  const kText = await sp.locator("main").innerText();
  check("/k/ page shows 'Ask for a good deed' with the safety line", kText.includes("Ask for a good deed") && kText.includes("Suggest a public place. A parent decides and will contact you. Kids are never contacted directly."));
  check("news box PRE-TICKED with the owner's disclosure", (await sp.locator('main [data-testid="ask-news"]').isChecked()) && kText.includes("We'll also send you Spirit of Santa news. Unsubscribe any time with one click."));
  check("contact-details tick and 18+ tick are required and start unticked",
    (await sp.locator('main [data-testid="ask-agree"]').getAttribute("required")) !== null && (await sp.locator('main [data-testid="ask-adult"]').getAttribute("required")) !== null && !(await sp.locator('main [data-testid="ask-agree"]').isChecked()));
  check("'Tips are never required' shown; page shows the display name only", kText.includes("Tips are never required.") && kText.includes(`Sparkle${tag}`) && !kText.includes(`Kidfirst${tag}`) && !kText.includes(`Reqfam${tag}`));

  await ask(sp, { name: "Pat Requester", email: patEmail, deed: `Walk the dog ${tag}`, phone: "(555) 234-5678" });
  const pat0 = await offerFor(patEmail);
  check("request saved UNCONFIRMED with contacts, place, tip; news tick only recorded",
    pat0?.status === "unconfirmed" && pat0.requester?.phoneE164 === "+15552345678" && pat0.where === `PUBLIC-PLACE-${tag}` && pat0.suggestedTipCents === 500 && pat0.newsConsentVersion === REQUESTER_NEWS_CONSENT_VERSION && !(await NewsSubscription.exists({ email: patEmail })));
  check("an unconfirmed request is hidden from the parent", (await listParentQueue(parent, "en")).length === 0);

  // ── 2. The confirm email + link ───────────────────────────────────────────────────────────────────────────────────
  const confirmMail = await emailBlock(patEmail, "deedRequestConfirm");
  const confirmLink = linkIn(confirmMail, "/ask/confirm\\?token=");
  check("confirm email sent with an /ask/confirm link", !!confirmLink, confirmMail?.slice(0, 160) ?? "no email");
  check("confirm email: NO typed text (name, deed, place) and no family/child names", noSecrets(confirmMail) && !confirmMail!.includes("Pat Requester") && !confirmMail!.includes(`Walk the dog`));
  await fetch(confirmLink!);
  await fetch(confirmLink!);
  const ctx2 = await browser.newContext();
  const cp = await ctx2.newPage();
  cp.on("pageerror", (e) => errors.push(e.message));
  await cp.goto(confirmLink!);
  await cp.locator('main [data-testid="confirm-request"]').waitFor({ timeout: 90_000 });
  const tokRow = await ActionToken.findOne({ purpose: "deed_request_confirm", offerId: pat0?._id }).lean();
  check("opening the confirm link (3 times) uses nothing", !!tokRow && !tokRow.usedAt && (await DeedOffer.findById(pat0?._id).lean())?.status === "unconfirmed");
  const cpText = await cp.locator("main").innerText();
  check("confirm page names no family, child or place", noSecrets(cpText));
  const metaRobots = await cp.locator('meta[name="robots"]').getAttribute("content");
  const metaRef = await cp.locator('meta[name="referrer"]').getAttribute("content");
  check("confirm page: noindex + no-referrer", !!metaRobots?.includes("noindex") && metaRef === "no-referrer");
  const done = await confirmIn(cp, confirmLink!);
  check("button confirms", done.includes("Confirmed! Your request is now with the parent."));
  const pat1 = await DeedOffer.findById(pat0?._id).lean();
  check("confirmed → pending_parent, token used, audit confirm_email", pat1?.status === "pending_parent" && !!pat1.emailConfirmedAt && !!(await ActionToken.findById(tokRow?._id).lean())?.usedAt && (await AuditLog.countDocuments({ action: "deed_offer.confirm_email", targetId: pat0?._id })) === 1);
  const waitMail = await emailBlock(user.email, "deedOfferWaiting");
  check("parent emailed 'offer waiting' (no deed, no place, no requester name)", !!waitMail && !waitMail.includes("Walk the dog") && !waitMail.includes("PUBLIC-PLACE") && !waitMail.includes("Pat Requester"));
  const patNews = await NewsSubscription.findOne({ email: patEmail }).lean();
  check("news: confirmed click subscribes, source requester, requester wording version", patNews?.status === "subscribed" && patNews.source === "requester" && patNews.consentVersion === REQUESTER_NEWS_CONSENT_VERSION && emailCount(patEmail, "newsConfirm") === 0);
  const again = await confirmIn(cp, confirmLink!);
  check("the confirm link works once", again.includes("already been used or has expired"));

  // ── 3. Parent queue + Yes ─────────────────────────────────────────────────────────────────────────────────────────
  const pctx = await browser.newContext();
  const pg = await pctx.newPage();
  pg.on("pageerror", (e) => errors.push(e.message));
  await pg.goto(`${base}/signin`);
  await hydrated(pg);
  await pg.fill('[name="email"]', user.email);
  await pg.fill('[name="password"]', PW);
  await pg.click("main:visible button[type=submit]");
  await pg.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 90_000 });
  await openParent(pg);
  const row = pg.locator(`main [data-testid="deed-offer"][data-id="${pat0?._id}"]`);
  await row.waitFor({ timeout: 90_000 });
  const rowText = await row.innerText();
  check("parent queue: requester name, email, phone and the place", rowText.includes("Pat Requester") && rowText.includes(patEmail) && rowText.includes(`PUBLIC-PLACE-${tag}`) && rowText.includes(`Walk the dog ${tag}`));
  check("parent queue: 'Other' words → the parent is told they will be on the thank-you page", rowText.includes("These words will be shown on the thank-you page for this deed"));
  await hydrated(pg);
  await row.locator('[data-testid="offer-yes"]').click();
  const yesMail = await emailBlock(patEmail, "deedRequestYes");
  check("Yes → requester email 'The family said yes. A parent will contact you.'", !!yesMail && yesMail.includes("The family said yes") && yesMail.includes("A parent will contact you"));
  check("Yes email names no family, child or place (and no deed text)", noSecrets(yesMail) && !yesMail!.includes("Walk the dog"));
  check("offer approved + audit decide", (await DeedOffer.findById(pat0?._id).lean())?.status === "approved" && (await AuditLog.countDocuments({ action: "deed_offer.decide", targetId: pat0?._id })) === 1);

  // ── 4. News unticked + No ─────────────────────────────────────────────────────────────────────────────────────────
  await sp.goto(`${base}/k/${tok1}`);
  await ask(sp, { name: "Lee Asker", email: leeEmail, deed: `Read a story ${tag}`, news: false });
  const lee0 = await offerFor(leeEmail);
  check("news unticked: request still made, no tick recorded", lee0?.status === "unconfirmed" && !lee0.newsConsentVersion);
  const leeLink = linkIn(await emailBlock(leeEmail, "deedRequestConfirm"), "/ask/confirm\\?token=");
  await confirmIn(cp, leeLink!);
  check("news unticked + confirmed: nothing recorded, no confirm email", !(await NewsSubscription.exists({ email: leeEmail })) && emailCount(leeEmail, "newsConfirm") === 0);
  await openParent(pg);
  const leeRow = pg.locator(`main [data-testid="deed-offer"][data-id="${lee0?._id}"]`);
  await leeRow.waitFor({ timeout: 90_000 });
  await hydrated(pg);
  await leeRow.locator('[data-testid="offer-no"]').click();
  const noMail = await emailBlock(leeEmail, "deedRequestNo");
  check("No → polite 'can't this time' email, no family/child/place", !!noMail && noMail.includes("can't do it this time") && noSecrets(noMail));
  check("declined offer closed with purgeAt", await (async () => { const o = await DeedOffer.findById(lee0?._id).lean(); return o?.status === "declined" && !!o.purgeAt; })());

  // An address that unsubscribed before: confirming with the box ticked must NOT re-subscribe it.
  await NewsSubscription.collection.insertOne({ email: unsubEmail, status: "unsubscribed", source: "public", locale: "en", consentVersion: "test", consentAt: new Date(), unsubscribedAt: new Date(), rev: 1, syncAttempts: 0, createdAt: new Date(), updatedAt: new Date() });
  await sp.goto(`${base}/k/${tok1}`);
  await ask(sp, { name: "Una Sub", email: unsubEmail, deed: `Shovel snow ${tag}` });
  await confirmIn(cp, linkIn(await emailBlock(unsubEmail, "deedRequestConfirm"), "/ask/confirm\\?token=")!);
  check("an UNSUBSCRIBED address is not re-subscribed (request still confirmed)", (await NewsSubscription.findOne({ email: unsubEmail }).lean())?.status === "unsubscribed" && (await offerFor(unsubEmail))?.status === "pending_parent");

  // ── 5. Unconfirmed → never reaches the parent, expires after 48 h ─────────────────────────────────────────────────
  await sp.goto(`${base}/k/${tok1}`);
  await ask(sp, { name: "Stale Asker", email: staleEmail, deed: `Carry boxes ${tag}` });
  const stale0 = await offerFor(staleEmail);
  const staleLink = linkIn(await emailBlock(staleEmail, "deedRequestConfirm"), "/ask/confirm\\?token=");
  await DeedOffer.collection.updateOne({ _id: new mongooseLib.Types.ObjectId(String(stale0?._id)) }, { $set: { createdAt: new Date(Date.now() - 49 * 3_600_000) } });
  check("unconfirmed request never in the parent queue", !(await listParentQueue(parent, "en")).some((r) => r.id === String(stale0?._id)));
  await expireOffers();
  check("unconfirmed request older than 48 h → expired by the daily job", (await DeedOffer.findById(stale0?._id).lean())?.status === "expired");
  check("its confirm link then fails", (await confirmIn(cp, staleLink!)).includes("already been used or has expired"));

  // ── 6. Honeypot + daily caps (silent: same answer, nothing saved) ─────────────────────────────────────────────────
  await sp.goto(`${base}/k/${tok1}`);
  await ask(sp, { name: "Bot", email: botEmail, deed: `Spam ${tag}`, honeypot: true });
  check("honeypot: normal answer, nothing saved, no email", !(await offerFor(botEmail)) && emailCount(botEmail, "deedRequestConfirm") === 0);
  const raw = (email: string) => ({ deed: { other: `Cap test ${tag}` }, when: { day: inDays(1), part: "any" }, where: `PUBLIC-PLACE-${tag}`, requester: { name: "Cap Tester", email }, agree: true, adult: true, locale: "en" });
  // Per child (review H3): only CONFIRMED requests count, so unconfirmed junk from made-up addresses can't block a
  // child's real requests for the day. kid1 has pat, lee, unsub CONFIRMED today = 3 of DEED_REQUESTS_PER_KID_PER_DAY (5).
  const confirmedToday = () => DeedOffer.countDocuments({ kidIds: kid1._id, source: "public", emailConfirmedAt: trusted({ $gte: new Date(Date.now() - 3_600_000) }) });
  const junkEmails = Array.from({ length: DEED_REQUESTS_PER_KID_PER_DAY + 1 }, (_, i) => mail(`junk${i}`));
  const junk = [];
  for (const e of junkEmails) junk.push(await submitPublicRequest(tok1, raw(e), { origin: base }));
  const junkOffers = await Promise.all(junkEmails.map((e) => offerFor(e)));
  check(`unconfirmed junk (${junkEmails.length}, more than the per-child cap) is all saved and blocks nothing`, junk.every((r) => r.ok) && junkOffers.every((o) => o?.status === "unconfirmed"));
  // A real person can still ask and confirm: 3 → 4 → 5 confirmed.
  const okA = await confirmRequestEmail(String(junkOffers[0]?._id), junkEmails[0]!);
  const okB = await confirmRequestEmail(String(junkOffers[1]?._id), junkEmails[1]!);
  check("confirms after the junk still reach the parent, up to the cap", okA.ok && okB.ok && (await confirmedToday()) === DEED_REQUESTS_PER_KID_PER_DAY);
  // Cap reached: a third confirm click answers "busy", changes nothing, and its link stays usable (for tomorrow).
  const c2 = await createActionToken("deed_request_confirm", { email: junkEmails[2]!, offerId: String(junkOffers[2]?._id), locale: "en" }, { cancelOlder: false });
  const busy = await confirmDeedRequest(c2.raw);
  check(
    `per-child cap ${DEED_REQUESTS_PER_KID_PER_DAY} confirmed/day: the next confirm is 'busy', request stays unconfirmed, link not used up`,
    !busy.ok && busy.reason === "busy" && (await DeedOffer.findById(junkOffers[2]?._id).lean())?.status === "unconfirmed" && !(await ActionToken.findById(c2.id).lean())?.usedAt && (await confirmedToday()) === DEED_REQUESTS_PER_KID_PER_DAY,
  );
  // And a NEW ask for that child now answers "ok" but saves nothing (no link that would be refused anyway).
  const capped = await submitPublicRequest(tok1, raw(capEmail3), { origin: base });
  check("cap reached: a new ask answers 'ok' (silent) but saves nothing", capped.ok && !(await offerFor(capEmail3)));
  // Per email: Pat has 1 (kid1); kid2 takes 2 more, then the next answers ok but saves nothing.
  const results = [];
  for (let i = 0; i < DEED_REQUESTS_PER_EMAIL_PER_DAY; i++) results.push(await submitPublicRequest(tok2, raw(patEmail), { origin: base }));
  check(`per-email cap ${DEED_REQUESTS_PER_EMAIL_PER_DAY}/day: all answer 'ok', only ${DEED_REQUESTS_PER_EMAIL_PER_DAY} saved`, results.every((r) => r.ok) && (await DeedOffer.countDocuments({ "requester.email": patEmail })) === DEED_REQUESTS_PER_EMAIL_PER_DAY);
  const bad = await submitPublicRequest(tok1, { ...raw(capEmail3), adult: false }, { origin: base });
  check("a fixable error is shown (missing 18+ tick → invalid)", !bad.ok && bad.error === "invalid");

  // ── 7. "Send a tip" on the same page still works ──────────────────────────────────────────────────────────────────
  if ((await getSeasonState()).phase === "frozen") {
    await sp.goto(`${base}/k/${tok1}`);
    await sp.locator('main [data-testid="ask-section"]').waitFor({ timeout: 90_000 });
    const frozenText = await sp.locator("main").innerText();
    check("frozen: tip shows the existing 'closed' note; asking still works", frozenText.includes("Giving for this Christmas has closed") && (await sp.locator('main input[name="amount"]').count()) === 0 && (await sp.locator('main [data-testid="ask-deed"]').count()) === 1);
    await openSeason(); // dev DB only, restored in finally
  }
  const tctx = await browser.newContext();
  const tp = await tctx.newPage();
  tp.on("pageerror", (e) => errors.push(e.message));
  await tp.goto(`${base}/k/${tok1}`);
  await tp.locator('main input[name="amount"][value="1000"]').waitFor({ timeout: 90_000 });
  await hydrated(tp);
  await tp.check('main input[name="amount"][value="1000"]');
  await tp.locator('main form:not([data-testid="ask-deed"]) button[type=submit]').click();
  await tp.locator('[data-testid="stripe-checkout"] iframe').first().waitFor({ timeout: 60_000 });
  check("tip on the /k/ page still opens Stripe's embedded checkout", ((await tp.locator('[data-testid="stripe-checkout"] iframe').first().getAttribute("src")) ?? "").startsWith("https://js.stripe.com/"));

  check("no browser errors", errors.length === 0, errors.slice(0, 3).join(" | "));
} catch (err) {
  report();
  console.error("CRASHED:", err);
  process.exitCode = 1;
} finally {
  await browser.close();
  const offers = (await DeedOffer.find({ familyId: fam._id }).select("_id").lean()).map((o) => o._id);
  await AuditLog.collection.deleteMany({ targetId: { $in: [...offers, fam._id, user._id, kid1._id, kid2._id] } });
  await DeedOffer.collection.deleteMany({ familyId: fam._id });
  await ActionToken.collection.deleteMany({ $or: [{ email: { $in: [...allEmails, user.email] } }, { offerId: { $in: offers } }] } as never);
  await NewsSubscription.collection.deleteMany({ email: { $in: allEmails } });
  await Lock.collection.deleteMany({ _id: { $in: [`kid-requests:${kid1._id}`, `kid-requests:${kid2._id}`] } as never });
  await Kid.collection.deleteMany({ familyId: fam._id });
  await Family.collection.deleteMany({ _id: fam._id });
  await User.collection.deleteMany({ _id: user._id });
  await restoreSeason();
  await mongoose.disconnect();
}
process.exit(report() || process.exitCode || 0);
