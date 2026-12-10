/**
 * Real-browser E2E (Edge) for deed helpers H2 (docs/plans/deed-helpers.md): invites, accept page, helper page, switch
 * off / on. Runs against the family DEV server, so emails are PRINTED to its log (read here, like browser-admin-stores).
 *
 *   cd apps/family && NEXTAUTH_URL=http://localhost:3010 AUTH_URL=http://localhost:3010 npx next dev --port 3010 > <log>
 *   node --conditions=react-server --env-file=apps/family/.env.local scripts/e2e/browser-deed-helpers.ts \
 *        http://localhost:3010 <dev-log-file>
 *
 * Covers:
 *  1. parent invites by EMAIL (PIN page) → the invite email (no family name, no child names) → the accept page GET
 *     does NOT use the link (twice, like a mail scanner) → Accept with news left ticked → active; news = confirmed
 *     double opt-in (the emailed click proved the address), source "helper", the helper wording's version;
 *  2. /h/ page: the allowed child by DISPLAY NAME only (no first name, no other child, no family name) → post a deed →
 *     parent email "offer waiting" → the parent queue lists it → the helper's list never echoes the place;
 *  3. switch OFF → old /h/ link dead, the open offer cancelled (+ audit rows); switch back ON → new link works, old dead;
 *  4. invite by TEXT → an sms: link with the invite link, token has no email → accept REQUIRES a typed email; news
 *     unticked → nothing recorded; a 2nd text invite with news ticked → a news CONFIRM email, no subscriber row yet;
 *  5. a helper's own "Stop being a helper".
 * *_dev database only. The season only needs to be open or frozen (frozen today); if not, it is opened in the dev DB and
 * restored in `finally`. Creates and removes all its own data.
 */
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { chromium, type Page } from "playwright-core";
import { ActionToken, AuditLog, connectDb, DeedOffer, Family, FamilyHelper, Kid, Lock, NewsSubscription, Season, User } from "@repo/db";
import { hashSecret } from "@repo/auth/password";
import { HELPER_NEWS_CONSENT_VERSION } from "@repo/lib/news";
import { calendarDateIn, getSeasonYear, isoDay } from "@repo/lib/season";
import { DAY_MS } from "@repo/lib/time";
import { getSeasonState } from "@repo/stores/season";
import { makeChecks } from "./lib.ts";

const [base, logFile] = process.argv.slice(2);
if (!base || !logFile) throw new Error("usage: browser-deed-helpers.ts <familyUrl> <devLogFile>");
const { check, report } = makeChecks();
const tag = randomBytes(4).toString("hex");
const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
// H2 changed two indexes (FamilyHelper email unique -> partial; new link-hash + helperId indexes). Dev only.
await FamilyHelper.syncIndexes();
await ActionToken.syncIndexes();

// ── Season: open or frozen is enough; otherwise open it (dev DB only, restored in finally) ───────────────────────────
const year = getSeasonYear(new Date());
const savedSeason = await Season.collection.findOne({ year });
let seasonChanged = false;
const restoreSeason = async () => {
  if (!seasonChanged) return;
  await Season.collection.deleteOne({ year });
  if (savedSeason) await Season.collection.insertOne(savedSeason);
};
const phase = (await getSeasonState()).phase;
if (phase !== "open" && phase !== "frozen") {
  const inDays = (d: number) => isoDay(calendarDateIn(new Date(Date.now() + d * DAY_MS)));
  seasonChanged = true;
  await Season.collection.updateOne({ year }, { $set: { year, freezeDate: inDays(5), forceFrozen: false }, $unset: { closeDate: "" } }, { upsert: true });
}
console.log(`season phase: ${(await getSeasonState()).phase}`);

// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────────────────────────────
const PW = `helpers pass ${tag}`;
const PIN = "4826";
const registered = { status: "registered", registeredAt: new Date(), method: "card" } as const;
const user = await User.create({ email: `e2e-helpers-parent-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(PW), role: "parent", status: "active", locale: "en" });
const fam = await Family.create({ ownerUserId: user._id, familyName: `Helperfam${tag}`, parentPinHash: await hashSecret(PIN), consent: { version: "test", acceptedAt: new Date() } });
await User.updateOne({ _id: user._id }, { $set: { familyId: fam._id } });
const kid1 = await Kid.create({ familyId: fam._id, firstName: `Avafirst${tag}`, birthYear: 2017, displayName: `Star${tag}`, registration: registered });
const kid2 = await Kid.create({ familyId: fam._id, firstName: `Benfirst${tag}`, birthYear: 2018, displayName: `Moon${tag}`, registration: registered });
const roseEmail = `e2e-helper-rose-${tag}@spiritofsanta.test`;
const samEmail = `e2e-helper-sam-${tag}@spiritofsanta.test`;
const patEmail = `e2e-helper-pat-${tag}@spiritofsanta.test`;

const log = () => readFileSync(logFile, "utf8");
/** The newest dev-printed email of `template` to `to` (waits up to 15 s for the dev server to print it). */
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
const pollDb = async (fn: () => Promise<boolean>) => {
  for (let i = 0; i < 60; i++) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
};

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
const helperIds = async () => (await FamilyHelper.find({ familyId: fam._id }).select("_id").lean()).map((h) => h._id);

try {
  // ── Parent signs in and opens /parent/helpers (PIN first) ─────────────────────────────────────────────────────────
  const pctx = await browser.newContext();
  const page = await pctx.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${base}/signin`);
  await hydrated(page);
  await page.fill('[name="email"]', user.email);
  await page.fill('[name="password"]', PW);
  await page.click("main:visible button[type=submit]");
  await page.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 90_000 });
  await page.goto(`${base}/parent/helpers`);
  await page.waitForURL((u) => u.pathname.endsWith("/parent/pin"), { timeout: 90_000 });
  check("helpers page asks for the PIN and comes back after it (safeNext)", page.url().includes("next=%2Fparent%2Fhelpers"), page.url());
  await hydrated(page);
  await page.fill('[name="pin"]', PIN);
  await page.click("main:visible button[type=submit]");
  await page.waitForURL((u) => u.pathname.endsWith("/parent/helpers"), { timeout: 90_000 });

  // ── 1. Invite by email (only child 1) ─────────────────────────────────────────────────────────────────────────────
  const invite = async (name: string, email: string, onlyKid1: boolean) => {
    const form = page.locator('main [data-testid="invite-form"]');
    await form.waitFor({ timeout: 90_000 });
    await hydrated(page);
    await form.locator('[name="displayName"]').fill(name);
    await form.locator('[name="email"]').fill(email);
    if (onlyKid1) await form.locator(`input[name="kidIds"][value="${kid2._id}"]`).uncheck();
    await form.locator("button[type=submit]").click();
  };
  await invite("Grandma Rose", roseEmail, true);
  await page.locator("main").getByText(`Invitation sent to ${roseEmail}`).waitFor({ timeout: 90_000 });
  const rose = await FamilyHelper.findOne({ familyId: fam._id, email: roseEmail }).lean();
  check("email invite: helper 'invited', by email, only the chosen child", rose?.status === "invited" && rose.invitedBy === "email" && rose.kidIds.map(String).join() === String(kid1._id));
  // Review fix: accepting an EMAILED invite proves the address (news double opt-in), so its link must reach ONLY that
  // inbox, never the parent's screen: no share panel on invite, nor on "New invite link".
  check("emailed invite: the link is NOT shown to the parent", (await page.locator('main [data-testid="share-panel"]').count()) === 0);
  const firstInvite = await emailBlock(roseEmail, "inviteHelper");
  const firstToken = await ActionToken.findOne({ purpose: "invite_helper", helperId: rose?._id }).sort({ createdAt: -1 }).lean();
  const roseRow0 = page.locator(`main [data-testid="helper-row"][data-id="${rose?._id}"]`);
  await roseRow0.waitFor({ timeout: 90_000 });
  await hydrated(page);
  await roseRow0.locator('[data-testid="helper-link"]').click();
  await roseRow0.getByText(`Invitation sent to ${roseEmail}`).waitFor({ timeout: 90_000 });
  check("'New invite link' on an emailed invite: emailed again, link NOT shown, the older link cancelled", (await page.locator('main [data-testid="share-panel"]').count()) === 0 && !!firstInvite && !!(await ActionToken.findById(firstToken?._id).lean())?.usedAt && (await pollDb(async () => emailCount(roseEmail, "inviteHelper") === 2)));
  const inviteMail = await emailBlock(roseEmail, "inviteHelper");
  const acceptLink = linkIn(inviteMail, "/helper/accept\\?token=");
  check("invite email sent with an accept link", !!acceptLink, inviteMail?.slice(0, 120) ?? "no email");
  check(
    "invite email: helper name, STOP + pay-later explained, NO family name, NO child names",
    !!inviteMail && inviteMail.includes("Grandma Rose") && inviteMail.includes("STOP") && inviteMail.includes("pay later") && !inviteMail.includes(`Helperfam${tag}`) && !inviteMail.includes(`Avafirst${tag}`) && !inviteMail.includes(`Star${tag}`),
  );
  check("audit helper.invite", (await AuditLog.countDocuments({ action: "helper.invite", targetId: rose?._id })) === 1);

  // Accept page GET = look only. Twice, like a mail scanner pre-fetching, then in a real browser.
  await fetch(acceptLink!);
  await fetch(acceptLink!);
  const hctx = await browser.newContext();
  const hp = await hctx.newPage();
  hp.on("pageerror", (e) => errors.push(e.message));
  await hp.goto(acceptLink!);
  await hp.locator('main [data-testid="helper-hello"]').waitFor({ timeout: 90_000 });
  const tokenRow = await ActionToken.findOne({ purpose: "invite_helper", helperId: rose?._id }).sort({ createdAt: -1 }).lean();
  check("opening the accept link (3 times) does NOT use it", !!tokenRow && !tokenRow.usedAt);
  const acceptText = await hp.locator("main").innerText();
  check("accept page: no family name, no child names; invited email shown, not editable", !acceptText.includes(`Helperfam${tag}`) && !acceptText.includes(`Star${tag}`) && (await hp.locator('main [data-testid="invited-email"]').innerText()).includes(roseEmail) && (await hp.locator('main input[name="email"]').count()) === 0);
  check("news box is PRE-TICKED with the disclosure", (await hp.locator('main [data-testid="helper-news"]').isChecked()) && acceptText.includes("We'll also send you Spirit of Santa news. Unsubscribe any time with one click."));
  // H5 review fix: the REQUIRED 18+ / Terms + Privacy box (never pre-ticked), with both links.
  const adultBox = hp.locator('main [data-testid="helper-adult"]');
  // `has` is matched INSIDE the label, so it takes a relative locator (no "main" prefix).
  const adultLabel = hp.locator("main label", { has: hp.locator('[data-testid="helper-adult"]') });
  const adultHrefs = await adultLabel.locator("a").evaluateAll((as) => as.map((a) => a.getAttribute("href") ?? ""));
  check(
    "18+ box: required, NOT pre-ticked, links to /terms and /privacy",
    !(await adultBox.isChecked()) &&
      (await adultBox.getAttribute("required")) !== null &&
      acceptText.includes("I'm 18 or older and I agree to the Terms of Service and the Privacy Policy.") &&
      adultHrefs.some((h) => h.endsWith("/terms")) &&
      adultHrefs.some((h) => h.endsWith("/privacy")),
    `${JSON.stringify(adultHrefs)} / ${acceptText.includes("I'm 18 or older")}`,
  );
  await hydrated(hp);
  await adultBox.check();
  await hp.locator("main button[type=submit]").click();
  const roseLinkEl = hp.locator('main [data-testid="helper-link"]');
  await roseLinkEl.waitFor({ timeout: 90_000 });
  const roseLink1 = await roseLinkEl.inputValue();
  const roseActive = await FamilyHelper.findById(rose?._id).select("+linkTokenHash").lean();
  check("accepted: helper active with a link hash; token used; audit helper.accept (adult: true)", roseActive?.status === "active" && !!roseActive.linkTokenHash && !!(await ActionToken.findById(tokenRow?._id).lean())?.usedAt && (await AuditLog.countDocuments({ action: "helper.accept", targetId: rose?._id, "details.adult": true })) === 1);
  const roseNews = await NewsSubscription.findOne({ email: roseEmail }).lean();
  check("news (emailed invite): subscribed at once as confirmed double opt-in, source helper, helper wording version", roseNews?.status === "subscribed" && roseNews.source === "helper" && roseNews.consentVersion === HELPER_NEWS_CONSENT_VERSION && emailCount(roseEmail, "newsConfirm") === 0);
  check("helper link emailed to the helper", !!(await emailBlock(roseEmail, "helperLink")));

  // ── 2. The helper page ────────────────────────────────────────────────────────────────────────────────────────────
  await hp.goto(roseLink1);
  await hp.locator('main [data-testid="helper-kids"]').waitFor({ timeout: 90_000 });
  const hText = await hp.locator("main").innerText();
  check("helper page: the allowed child's DISPLAY name only (no first name, no other child, no family name)", hText.includes(`Star${tag}`) && !hText.includes(`Avafirst${tag}`) && !hText.includes(`Moon${tag}`) && !hText.includes(`Helperfam${tag}`));
  const metaRobots = await hp.locator('meta[name="robots"]').getAttribute("content");
  const metaRef = await hp.locator('meta[name="referrer"]').getAttribute("content");
  check("helper page: noindex + no-referrer", !!metaRobots?.includes("noindex") && metaRef === "no-referrer", `${metaRobots} / ${metaRef}`);
  await hydrated(hp);
  const post = hp.locator('main [data-testid="post-offer"]');
  await post.locator('[data-testid="choice-other"]').check();
  await post.locator('textarea[name="other"]').fill(`Rake the leaves ${tag}`);
  await post.locator('select[name="part"]').selectOption("afternoon");
  await post.locator('input[name="where"]').fill(`SECRET-PLACE-${tag}`);
  await post.locator('input[name="tip"][value="500"]').check();
  await post.locator("button[type=submit]").click();
  await hp.locator("main").getByText("Posted! The parent will look at it.").waitFor({ timeout: 90_000 });
  const offer = await DeedOffer.findOne({ helperId: rose?._id }).select("+where").lean();
  check("offer saved: pending_parent, the chosen child, place stored, tip 500", offer?.status === "pending_parent" && offer.kidIds.map(String).join() === String(kid1._id) && offer.where === `SECRET-PLACE-${tag}` && offer.suggestedTipCents === 500);
  await hp.locator('main [data-testid="helper-offer"]').first().waitFor({ timeout: 90_000 });
  const myOffers = await hp.locator('main [data-testid="helper-offers"]').innerText();
  check("helper's list shows the offer + status, never the place", myOffers.includes(`Rake the leaves ${tag}`) && myOffers.includes("Waiting for the parent") && !myOffers.includes(`SECRET-PLACE-${tag}`));
  const waitMail = await emailBlock(user.email, "deedOfferWaiting");
  check("parent emailed 'offer waiting' (no deed text, no place, with opt-out links)", !!waitMail && !waitMail.includes(`Rake the leaves`) && !waitMail.includes("SECRET-PLACE") && waitMail.includes("Stop emails like this"));

  await page.goto(`${base}/parent`);
  const queue = page.locator('main [data-testid="deed-offers"]');
  await queue.waitFor({ timeout: 90_000 });
  const qText = await queue.innerText();
  check("parent queue lists the helper's offer with the place", qText.includes("From your helper Grandma Rose") && qText.includes(`SECRET-PLACE-${tag}`));

  // ── 3. Switch off → link dead, open offer cancelled; switch back on → new link ────────────────────────────────────
  await page.goto(`${base}/parent/helpers`);
  const roseRow = page.locator(`main [data-testid="helper-row"][data-id="${rose?._id}"]`);
  await roseRow.waitFor({ timeout: 90_000 });
  await hydrated(page);
  await roseRow.locator('[data-testid="helper-off"]').click();
  check("switch off saved (offBy parent)", await pollDb(async () => (await FamilyHelper.findById(rose?._id).lean())?.status === "off") && (await FamilyHelper.findById(rose?._id).lean())?.offBy === "parent");
  const offAfter = await FamilyHelper.findById(rose?._id).select("+linkTokenHash").lean();
  check("switch off: link version bumped, link hash removed", offAfter?.linkVersion === (roseActive?.linkVersion ?? 0) + 1 && !offAfter?.linkTokenHash);
  check("switch off: the open offer is CANCELLED in the same change (+ audit rows)", (await DeedOffer.findById(offer?._id).lean())?.status === "cancelled" && (await AuditLog.countDocuments({ action: "deed_offer.cancel", targetId: offer?._id })) === 1 && (await AuditLog.countDocuments({ action: "helper.off", targetId: rose?._id })) === 1);
  await hp.goto(roseLink1);
  await hp.locator("main").getByText("This helper link doesn't work any more").waitFor({ timeout: 90_000 });
  check("old /h/ link is dead", true);

  await page.locator(`main [data-testid="helper-row"][data-id="${rose?._id}"]`).waitFor({ timeout: 90_000 });
  await hydrated(page);
  await page.locator(`main [data-testid="helper-row"][data-id="${rose?._id}"] [data-testid="helper-on"]`).click();
  const newLinkEl = page.locator(`main [data-testid="helper-row"][data-id="${rose?._id}"] [data-testid="share-link"]`);
  await newLinkEl.waitFor({ timeout: 90_000 });
  const roseLink2 = await newLinkEl.inputValue();
  const roseOn = await FamilyHelper.findById(rose?._id).lean();
  check("switch back on (parent had switched off): active, offBy cleared, new link differs from the old one", roseOn?.status === "active" && !roseOn.offBy && roseLink2 !== roseLink1 && roseLink2.includes("/h/"));
  await hp.goto(roseLink2);
  await hp.locator('main [data-testid="helper-kids"]').waitFor({ timeout: 90_000 });
  await hp.goto(roseLink1);
  await hp.locator("main").getByText("This helper link doesn't work any more").waitFor({ timeout: 90_000 });
  check("new link works, old one still dead", true);

  // ── 4. Invite by TEXT (no email): sms: link; accept requires a typed email; news unticked → nothing ──────────────
  await page.goto(`${base}/parent/helpers`);
  await invite("Coach Sam", "", false);
  const sms = page.locator('main [data-testid="invite-sms"]').first();
  await sms.waitFor({ timeout: 90_000 });
  const smsHref = (await sms.getAttribute("href")) ?? "";
  const samLink = await page.locator('main [data-testid="share-link"]').first().inputValue();
  check("text invite: an sms: link prefilled with the invite link (parent's own phone)", smsHref.startsWith("sms:?&body=") && decodeURIComponent(smsHref).includes(samLink) && samLink.includes("/helper/accept?token="));
  const sam = await FamilyHelper.findOne({ familyId: fam._id, displayName: "Coach Sam" }).lean();
  const samToken = await ActionToken.findOne({ purpose: "invite_helper", helperId: sam?._id }).lean();
  check("text invite: helper has no email, invitedBy text, token has no email, no email sent", sam?.invitedBy === "text" && !sam.email && !!samToken && !samToken.email);
  await hp.goto(samLink);
  await hp.locator('main [data-testid="accept-form"]').waitFor({ timeout: 90_000 });
  check("text accept: email field is required", (await hp.locator('main input[name="email"]').getAttribute("required")) !== null);
  await hydrated(hp);
  await hp.locator('main input[name="email"]').fill(samEmail);
  await hp.locator('main [data-testid="helper-news"]').uncheck();
  await hp.locator('main [data-testid="helper-adult"]').check();
  await hp.locator("main button[type=submit]").click();
  await hp.locator('main [data-testid="helper-link"]').waitFor({ timeout: 90_000 });
  const samAfter = await FamilyHelper.findById(sam?._id).lean();
  check("text accept: active with the typed email; news unticked → no subscriber, no confirm email", samAfter?.status === "active" && samAfter.email === samEmail && !(await NewsSubscription.exists({ email: samEmail })) && emailCount(samEmail, "newsConfirm") === 0);

  await page.goto(`${base}/parent/helpers`);
  await invite("Neighbor Pat", "", false);
  await page.locator('main [data-testid="share-link"]').first().waitFor({ timeout: 90_000 });
  const patLink = await page.locator('main [data-testid="share-link"]').first().inputValue();
  await hp.goto(patLink);
  await hp.locator('main [data-testid="accept-form"]').waitFor({ timeout: 90_000 });
  await hydrated(hp);
  await hp.locator('main input[name="email"]').fill(patEmail);
  // H5 review fix: the SERVER refuses an accept without the 18+ box (the browser's `required` is removed to prove it):
  // nothing saved, the invite still unused, nobody subscribed, no news confirm email.
  const pat0 = await FamilyHelper.findOne({ familyId: fam._id, displayName: "Neighbor Pat" }).lean();
  await hp.locator('main [data-testid="helper-adult"]').evaluate((el) => el.removeAttribute("required"));
  await hp.locator("main button[type=submit]").click();
  await hp.locator("main").getByText("Please tick the box to confirm you are 18 or older").waitFor({ timeout: 90_000 });
  const patToken0 = await ActionToken.findOne({ purpose: "invite_helper", helperId: pat0?._id }).sort({ createdAt: -1 }).lean();
  check(
    "accept WITHOUT the 18+ box: refused on the server; still invited, invite unused, no subscriber, no confirm email, no audit",
    (await FamilyHelper.findById(pat0?._id).lean())?.status === "invited" &&
      !!patToken0 &&
      !patToken0.usedAt &&
      !(await NewsSubscription.exists({ email: patEmail })) &&
      emailCount(patEmail, "newsConfirm") === 0 &&
      (await AuditLog.countDocuments({ action: "helper.accept", targetId: pat0?._id })) === 0,
  );
  // The form kept what was typed (email + news ticked); now tick the box and accept for real.
  await hydrated(hp);
  check("after the refusal the typed email is kept", (await hp.locator('main input[name="email"]').inputValue()) === patEmail);
  await hp.locator('main [data-testid="helper-adult"]').check();
  await hp.locator("main button[type=submit]").click();
  await hp.locator('main [data-testid="helper-link"]').waitFor({ timeout: 90_000 });
  check("typed email + news ticked → a news CONFIRM email, NOT subscribed yet", !!(await emailBlock(patEmail, "newsConfirm")) && !(await NewsSubscription.exists({ email: patEmail })));
  check("helping works either way: Pat is active", (await FamilyHelper.findOne({ familyId: fam._id, email: patEmail }).lean())?.status === "active");

  // ── 5. The helper's own "Stop being a helper" ─────────────────────────────────────────────────────────────────────
  // Sam's personal link comes from the welcome email (the page on screen now is Pat's).
  const samMail = await emailBlock(samEmail, "helperLink");
  const samHelperLink = linkIn(samMail, "/h/");
  await hp.goto(samHelperLink!);
  await hp.locator('main [data-testid="step-down"]').waitFor({ timeout: 90_000 });
  await hydrated(hp);
  await hp.locator('main [data-testid="step-down"] button[type=submit]').click();
  await hp.locator("main").getByText("You're no longer a helper for this family").waitFor({ timeout: 90_000 });
  const samOff = await FamilyHelper.findById(sam?._id).lean();
  check("helper stepped down: off, offBy helper, audit by helper", samOff?.status === "off" && samOff.offBy === "helper" && (await AuditLog.countDocuments({ action: "helper.off", targetId: sam?._id, "details.by": "helper" })) === 1);

  // H5 review fix: the parent's "Switch back on" can NOT undo the helper's own decision: Sam gets a NEW INVITE (a text
  // invite, so the parent sees an accept link to send), the old acceptance is cleared, and no personal link exists.
  await page.goto(`${base}/parent/helpers`);
  const samRow = page.locator(`main [data-testid="helper-row"][data-id="${sam?._id}"]`);
  await samRow.waitFor({ timeout: 90_000 });
  await hydrated(page);
  await samRow.locator('[data-testid="helper-on"]').click();
  const samShare = samRow.locator('[data-testid="share-link"]');
  await samShare.waitFor({ timeout: 90_000 });
  const samReLink = await samShare.inputValue();
  const samOn = await FamilyHelper.findById(sam?._id).select("+linkTokenHash").lean();
  check(
    "switch back on after the helper stopped: INVITED (must accept again), acceptedAt + offBy cleared, no personal link; audit selfStopped",
    samOn?.status === "invited" &&
      !samOn.acceptedAt &&
      !samOn.offBy &&
      !samOn.linkTokenHash &&
      samReLink.includes("/helper/accept?token=") &&
      (await AuditLog.countDocuments({ action: "helper.on", targetId: sam?._id, "details.to": "invited", "details.selfStopped": true })) === 1,
  );
  await hp.goto(samHelperLink!);
  await hp.locator("main").getByText("This helper link doesn't work any more").waitFor({ timeout: 90_000 });
  check("the stopped helper's old personal link stays dead", true);

  // Notification setting exists for the new kind.
  await page.goto(`${base}/parent/notifications`);
  await page.locator('main input[name="requests"]').waitFor({ timeout: 90_000 });
  check("/parent/notifications has the 'Good-deed offers' switch (on by default)", await page.locator('main input[name="requests"]').isChecked());

  check("no browser errors", errors.length === 0, errors.slice(0, 3).join(" | "));
} catch (err) {
  report();
  console.error("CRASHED:", err);
  process.exitCode = 1;
} finally {
  await browser.close();
  const hids = await helperIds();
  const offers = (await DeedOffer.find({ familyId: fam._id }).select("_id").lean()).map((o) => o._id);
  await AuditLog.collection.deleteMany({ targetId: { $in: [...hids, ...offers, fam._id, user._id, kid1._id, kid2._id] } });
  await DeedOffer.collection.deleteMany({ familyId: fam._id });
  await ActionToken.collection.deleteMany({ $or: [{ familyId: fam._id }, { email: { $in: [roseEmail, samEmail, patEmail] } }] });
  await NewsSubscription.collection.deleteMany({ email: { $in: [roseEmail, samEmail, patEmail] } });
  await Lock.collection.deleteMany({ _id: { $in: [`family-helpers:${fam._id}`, ...hids.map((h) => `helper-offers:${h}`)] } as never });
  await FamilyHelper.collection.deleteMany({ familyId: fam._id });
  await Kid.collection.deleteMany({ familyId: fam._id });
  await Family.collection.deleteMany({ _id: fam._id });
  await User.collection.deleteMany({ _id: user._id });
  await restoreSeason();
  await mongoose.disconnect();
}
process.exit(report() || process.exitCode || 0);
