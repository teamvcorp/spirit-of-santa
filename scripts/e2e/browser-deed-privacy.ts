/**
 * E2E for deed helpers H5 (compliance): legal pages, the parent's data export + page, erase (child + family), the
 * daily purge of switched-off helpers, and that every close path sets the offer's purge date.
 *
 *   node --conditions=react-server --env-file=apps/family/.env.local scripts/e2e/browser-deed-privacy.ts http://localhost:3010
 *
 * *_dev database only (refuses anything else). The season is NOT opened (nothing here needs it: export, erase, purge,
 * the parent's "no" and the legal pages work in any phase; fixture offers are inserted directly). Creates and removes
 * all its own users, family, children, helpers, offers, tokens, news rows, deeds, locks and audit rows. Emails print to
 * the dev server / this process's console (never sent: EMAIL_DEV_SEND is not set).
 */
import { randomBytes } from "node:crypto";
import { chromium, type Page } from "playwright-core";
import { ActionToken, AuditLog, connectDb, Deed, DeedOffer, Family, FamilyHelper, Kid, Lock, NewsSubscription, User, withTransaction } from "@repo/db";
import { hashSecret } from "@repo/auth/password";
import { TOKEN_TTL_MS } from "@repo/auth/tokens";
import { expireOffers, linkOfferToDeed, parentDecideOffer } from "@repo/deeds/offers";
import { switchHelperOff } from "@repo/deeds/helpers";
import { familyDataExport } from "@repo/families/data-export";
import { eraseFamily, eraseKid } from "@repo/families/erase";
import { PARENT_CONSENT_VERSION, PRIVACY_VERSION, TERMS_VERSION } from "@repo/lib/family";
import { DEED_OFFER_PURGE_DAYS, DEED_REQUEST_CONFIRM_HOURS, FAMILY_HELPER_PURGE_DAYS } from "@repo/lib/limits";
import { getSeasonState } from "@repo/stores/season";
import { DAY_MS } from "@repo/lib/time";
import { makeChecks } from "./lib.ts";

const [base] = process.argv.slice(2);
if (!base) throw new Error("usage: browser-deed-privacy.ts <familyUrl>");
const { check, report } = makeChecks();
const tag = randomBytes(4).toString("hex");
const PW = `deed privacy ${tag}`;
const PIN = "7395";
const now = new Date();
const ago = (d: number) => new Date(now.getTime() - d * DAY_MS);
const ahead = (d: number) => new Date(now.getTime() + d * DAY_MS);
/** "Within a minute of" (the engine stamps its own `now`). */
const near = (d: Date | null | undefined, want: Date) => !!d && Math.abs(new Date(d).getTime() - want.getTime()) < 60_000;

const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
const oid = () => new mongoose.Types.ObjectId();
// The two indexes this slice added (dev DB only; prod: npm run db:sync-indexes). Same as the H2 E2E does.
await FamilyHelper.syncIndexes();
await ActionToken.syncIndexes();
const seasonYear = (await getSeasonState(now)).year;

// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────────────────────────
const user = await User.create({ email: `e2e-deedpriv-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(PW), role: "parent", status: "active" });
const fam = await Family.create({ ownerUserId: user._id, familyName: `DeedPriv${tag}`, parentPinHash: await hashSecret(PIN), consent: { version: "test", acceptedAt: new Date() } });
await User.updateOne({ _id: user._id }, { $set: { familyId: fam._id } });
const F = String(fam._id);
const parent = { id: String(user._id), familyId: F };
const mkKid = async (name: string, extra: Record<string, unknown> = {}) =>
  (await Kid.create({ familyId: fam._id, firstName: `${name}${tag}`, birthYear: 2016, displayName: `${name[0]}.`, itemCap: 5, availableCentipoints: 0, escrowedCentipoints: 0, registration: { status: "registered", registeredAt: new Date(), method: "card" }, ...extra }))._id;
const A = await mkKid("Ava"); // ERASED in section 5
const B = await mkKid("Ben", { publicAsks: false }); // the parent switched sharing OFF for Ben
const C = await mkKid("Cal");

const helperIds: unknown[] = [];
const mkHelper = async (name: string, status: string, kidIds: unknown[], extra: Record<string, unknown> = {}) => {
  const _id = oid();
  helperIds.push(_id);
  await FamilyHelper.collection.insertOne({ _id, familyId: fam._id, displayName: `${name} ${tag}`, email: `e2e-${name.toLowerCase()}-${tag}@spiritofsanta.test`, invitedBy: "email", status, linkVersion: 2, kidIds, createdAt: ago(120), updatedAt: ago(1), ...(status !== "invited" ? { acceptedAt: ago(119) } : {}), ...extra });
  return _id;
};
const rose = await mkHelper("Rose", "active", [A, B]);
const otto = await mkHelper("Otto", "active", [A]);
const oldOff = await mkHelper("Olds", "off", [B], { offAt: ago(FAMILY_HELPER_PURGE_DAYS + 10) }); // purged by the job
const newOff = await mkHelper("News", "off", [B], { offAt: ago(10) }); // kept (only 10 days)
const busyOff = await mkHelper("Busy", "off", [C], { offAt: ago(FAMILY_HELPER_PURGE_DAYS + 10) }); // old, but has an OPEN offer → kept
const invited = await mkHelper("Ivy", "invited", [C]);

const offerIds: unknown[] = [];
const requester = (n: string) => ({ name: `Pat ${n} ${tag}`, email: `e2e-pat${n}-${tag}@spiritofsanta.test`, phoneE164: "+15552345678" });
const mkOffer = async (extra: Record<string, unknown>) => {
  const _id = oid();
  offerIds.push(_id);
  await DeedOffer.collection.insertOne({
    _id,
    familyId: fam._id,
    seasonYear,
    customText: `Rake leaves ${tag}`,
    when: { day: "2026-12-20", part: "morning" },
    where: `ELM-STREET-${tag}`,
    locale: "en",
    expiresAt: ahead(20),
    createdAt: ago(2),
    updatedAt: ago(2),
    ...extra,
  });
  return _id;
};
// O1: Ava only, public, confirmed, waiting (deleted when Ava is erased, with its confirm link).
const o1 = await mkOffer({ kidIds: [A], source: "public", requester: requester("1"), status: "pending_parent", emailConfirmedAt: ago(1), suggestedTipCents: 500 });
// O2: Rose's offer for Ava AND Ben, approved (Ava's id dropped on erase; cancelled when Rose is switched off).
const o2 = await mkOffer({ kidIds: [A, B], source: "helper", helperId: rose, status: "approved", decidedAt: ago(1) });
// O3: Ben, public, NEVER confirmed (only counted in the export; its live confirm link deleted with the family).
const o3 = await mkOffer({ kidIds: [B], source: "public", requester: requester("3"), status: "unconfirmed", createdAt: ago(0.5) });
// O4: Ben, Rose, done → recorded as a deed with a suggested tip.
const deedB = oid();
const o4 = await mkOffer({ kidIds: [B], source: "helper", helperId: rose, status: "done", deedId: deedB, closedAt: ago(1), purgeAt: ahead(DEED_OFFER_PURGE_DAYS - 1) });
await Deed.collection.insertOne({ _id: deedB, kidId: B, familyId: fam._id, seasonYear, customDescription: `Rake leaves ${tag}`, customReview: "pending", status: "pending", offerId: o4, suggestedTipCents: 500, qrTokenHash: randomBytes(32).toString("hex"), expiresAt: ahead(5), createdAt: ago(1), updatedAt: ago(1) });
// O5: Cal, public, confirmed, waiting → the parent says NO (close path "declined").
const o5 = await mkOffer({ kidIds: [C], source: "public", requester: requester("5"), status: "pending_parent", emailConfirmedAt: ago(1) });
// O6: Cal, Otto... no: Cal, public confirmed, waiting but PAST its expiry → the daily job expires it ("expired").
const o6 = await mkOffer({ kidIds: [C], source: "public", requester: requester("6"), status: "pending_parent", emailConfirmedAt: ago(3), expiresAt: ago(1) });
// O7: Cal, helper Busy (switched off long ago) but still OPEN (made by hand: keeps Busy from being purged).
const o7 = await mkOffer({ kidIds: [C], source: "helper", helperId: busyOff, status: "pending_parent" });
// O8: Ben, Rose, approved → linked to a deed ("done").
const o8 = await mkOffer({ kidIds: [B], source: "helper", helperId: rose, status: "approved", decidedAt: ago(1) });

const tokenIds: unknown[] = [];
const mkToken = async (purpose: string, extra: Record<string, unknown>) => {
  const _id = oid();
  tokenIds.push(_id);
  await ActionToken.collection.insertOne({ _id, purpose, tokenHash: randomBytes(32).toString("hex"), expiresAt: ahead(1), createdAt: now, ...extra });
  return _id;
};
const tO1 = await mkToken("deed_request_confirm", { email: requester("1").email, offerId: o1, usedAt: ago(1) });
const tO3 = await mkToken("deed_request_confirm", { email: requester("3").email, offerId: o3 });
const tIvy = await mkToken("invite_helper", { email: `e2e-ivy-${tag}@spiritofsanta.test`, familyId: fam._id, helperId: invited });
const tOld = await mkToken("invite_helper", { email: `e2e-olds-${tag}@spiritofsanta.test`, familyId: fam._id, helperId: oldOff, usedAt: ago(100) });
const tokenDoc = (id: unknown) => ActionToken.collection.findOne({ _id: id as never });
const offerDoc = (id: unknown) => DeedOffer.collection.findOne({ _id: id as never });
const helperDoc = (id: unknown) => FamilyHelper.collection.findOne({ _id: id as never });
// A requester who said yes to news: THEIR consent, which must survive the family's deletion.
const patNewsEmail = requester("1").email;
await NewsSubscription.collection.insertOne({ email: patNewsEmail, status: "subscribed", source: "requester", locale: "en", consentVersion: "e2e", consentAt: ago(2), confirmedAt: ago(1), rev: 1, createdAt: now, updatedAt: now });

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
  // ── 1. Legal pages, EN + ES (server-rendered: plain fetch) ────────────────────────────────────────────────────
  const get = async (path: string) => (await fetch(base + path)).text();
  const [pEn, pEs, tEn, tEs] = await Promise.all([get("/privacy"), get("/es/privacy"), get("/terms"), get("/es/terms")]);
  const hP = sectionText(pEn, "helpers");
  check("privacy EN: 'Good-deed helpers and requests' section", hP.includes("Good-deed helpers and requests"), hP.slice(0, 80));
  check("privacy EN: helpers see display names only, parent approves, switch off / stop", hP.includes("display names only") && hP.includes("only after a parent approves it") && hP.includes("can switch a helper off at any time") && hP.includes("a helper can stop at any time"));
  check(
    `privacy EN: requests = name, confirmed email, optional phone, 18+, ${DEED_REQUEST_CONFIRM_HOURS} h, parent decides + contacts, kids never contacted`,
    hP.includes("their email (they must confirm it by clicking a link we send)") && hP.includes("a phone number") && hP.includes("18 or older") && hP.includes(`within ${DEED_REQUEST_CONFIRM_HOURS} hours stops`) && hP.includes("the parent contacts the person who asked") && hP.includes("children are never contacted"),
  );
  check("privacy EN: place parent-only, sharing ON by default + switch off per child", hP.includes("shown only to the parent") && hP.includes("Sharing a child's link is ON by default") && hP.includes("switch it off for each child"));
  check("privacy EN: pre-ticked news box explained, never a condition, unsubscribe", hP.includes("a box starts ticked") && hP.includes("news is never a condition") && hP.includes("one-click unsubscribe"));
  check("privacy EN: only text = pay-later after their own tick", hP.includes("the only text message we ever send a helper or someone who asked is the pay-later text"));
  check(
    `privacy EN: retention ${DEED_OFFER_PURGE_DAYS} days after close, helpers ${FAMILY_HELPER_PURGE_DAYS} days after switch-off, erase rules`,
    hP.includes(`is deleted ${DEED_OFFER_PURGE_DAYS} days after it closes`) && hP.includes(`deleted ${FAMILY_HELPER_PURGE_DAYS} days later`) && hP.includes("deleting your family account deletes all its helpers, offers and requests at once"),
  );
  check("privacy EN: news section names helpers + people who ask", sectionText(pEn, "news").includes("as a good-deed helper or someone who asks for a good deed"));
  check("privacy EN: versions shown (bumped in H5)", pEn.includes(`Version ${PRIVACY_VERSION}`) && pEn.includes(PARENT_CONSENT_VERSION) && PRIVACY_VERSION >= "2026-12-09" && PARENT_CONSENT_VERSION >= "2026-12-09");
  const hPEs = sectionText(pEs, "helpers");
  check(
    "privacy ES: section in Spanish (nombre para mostrar, 18 años, ACTIVADO, retention days)",
    hPEs.includes("Ayudantes de buenas acciones y solicitudes") && hPEs.includes("nombre para mostrar") && hPEs.includes("18 años o más") && hPEs.includes("ACTIVADO por defecto") && hPEs.includes(`se borra ${DEED_OFFER_PURGE_DAYS} días después de cerrarse`) && hPEs.includes(`en ${DEED_REQUEST_CONFIRM_HOURS} horas`),
    hPEs.slice(0, 80),
  );
  const hT = sectionText(tEn, "helpers");
  check("terms EN: 18+, safe public place, never contact a child, tips optional, no background checks", hT.includes("you must be 18 or older") && hT.includes("safe, public place") && hT.includes("Never try to contact a child directly") && hT.includes("tips are never required") && hT.includes("does not check the background"));
  check("terms EN: version shown (bumped in H5)", tEn.includes(TERMS_VERSION) && TERMS_VERSION >= "2026-12-09");
  const hTEs = sectionText(tEs, "helpers");
  check("terms ES: section in Spanish", hTEs.includes("debes tener 18 años o más") && hTEs.includes("Nunca intentes contactar directamente a un niño") && hTEs.includes("no revisa los antecedentes"));
  check("no raw message keys / ICU braces on the legal pages", !/Privacy\.sections|Terms\.sections|\{purgeDays\}|\{helperDays\}|\{confirmHours\}/.test(hP + hPEs + hT + hTEs));

  // ── 2. Data export (in-process) ──────────────────────────────────────────────────────────────────────────────
  // H5 review fix: capture the export's DeedOffer READ (mongoose debug hook) to prove unconfirmed requests are excluded
  // by the database query itself (never loaded, only counted), not loaded and filtered afterwards.
  const offerFinds: Record<string, unknown>[] = [];
  mongoose.set("debug", (coll: string, method: string, filter: unknown) => {
    if (coll === "deedoffers" && method === "find") offerFinds.push(filter as Record<string, unknown>);
  });
  const ex = await familyDataExport(parent, "en");
  mongoose.set("debug", false);
  const exportFind = offerFinds.find((f) => "$or" in f);
  const loadedIds = exportFind ? (await DeedOffer.collection.find(exportFind).project({ _id: 1 }).toArray()).map((d) => String(d._id)) : [];
  check("export: the DeedOffer query itself excludes the unconfirmed request (never loaded)", offerFinds.length === 1 && !!exportFind && loadedIds.length === 7 && !loadedIds.includes(String(o3)), JSON.stringify(offerFinds).slice(0, 200));
  const helperNamed = (n: string) => ex?.goodDeedHelpers.find((h) => h.name === `${n} ${tag}`);
  check("export: all 6 helpers with name, email, status", ex?.goodDeedHelpers.length === 6 && helperNamed("Rose")?.status === "active" && helperNamed("Rose")?.email === `e2e-rose-${tag}@spiritofsanta.test` && helperNamed("Ivy")?.status === "invited");
  check("export: helper children by first name", JSON.stringify(helperNamed("Rose")?.children) === JSON.stringify([`Ava${tag}`, `Ben${tag}`]));
  const newOffRow = helperNamed("News");
  check(`export: a switched-off helper shows when + its deletion day (+${FAMILY_HELPER_PURGE_DAYS} d)`, near(newOffRow?.switchedOffAt, ago(10)) && near(newOffRow?.deleteOn, ahead(FAMILY_HELPER_PURGE_DAYS - 10)));
  const offersOut = ex?.goodDeedOffers ?? [];
  check("export: the 7 offers that reached the parent are listed; the unconfirmed one is only counted", offersOut.length === 7 && ex?.unconfirmedRequests === 1 && !JSON.stringify(ex).includes(requester("3").email) && !JSON.stringify(ex).includes(requester("3").name));
  const o1Row = offersOut.find((o) => o.requester?.email === requester("1").email);
  check("export: a confirmed request carries who asked (name, email, phone), the place, the tip, the child", o1Row?.requester?.name === requester("1").name && o1Row.requester.phone === "+15552345678" && o1Row.where === `ELM-STREET-${tag}` && o1Row.suggestedTipCents === 500 && o1Row.children[0] === `Ava${tag}` && o1Row.status === "pending_parent");
  check("export: helper offers name the helper; done one says it was recorded", offersOut.some((o) => o.from === "helper" && o.helperName === `Rose ${tag}` && o.status === "done" && o.recordedAsDeed && !!o.deleteOn));
  const kA = ex?.children.find((k) => k.firstName === `Ava${tag}`);
  const kB = ex?.children.find((k) => k.firstName === `Ben${tag}`);
  check("export: per-child sharing switch (missing = on, Ben off)", kA?.goodDeedRequestsOn === true && kB?.goodDeedRequestsOn === false);
  check("export: Ben's deed says it came from an offer + its suggested tip", !!kB?.goodDeeds.some((d) => d.fromOffer && d.suggestedTipCents === 500));
  check("export: no internal ids or link hashes", !JSON.stringify(ex).includes(String(rose)) && !JSON.stringify(ex).includes(String(o1)) && !/tokenHash|linkTokenHash/.test(JSON.stringify(ex)));

  // ── 3. The data page (PIN) EN + ES, and the JSON download ────────────────────────────────────────────────────
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${base}/signin`);
  await hydrated(page);
  await page.fill('[name="email"]', user.email);
  await page.fill('[name="password"]', PW);
  await page.click("main:visible button[type=submit]");
  await page.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });
  await page.goto(`${base}/parent/pin?next=${encodeURIComponent("/parent/our-data")}`);
  await hydrated(page);
  await page.fill('[name="pin"]', PIN);
  await page.click("main:visible button[type=submit]");
  await page.waitForURL((u) => u.pathname.endsWith("/parent/our-data"), { timeout: 60_000 });
  const card = page.locator('main:visible [data-testid="helpers-data"]');
  await card.waitFor({ timeout: 60_000 });
  const cardText = await card.innerText();
  check("data page EN: helpers + statuses", cardText.includes(`Good-deed helpers (6)`) && cardText.includes(`Rose ${tag} (active)`) && cardText.includes("switched off") && cardText.includes("invited, not accepted yet"), cardText.slice(0, 120));
  check("data page EN: offers with place, status, who asked; unconfirmed only counted", cardText.includes("Good-deed offers and requests (7)") && cardText.includes(`ELM-STREET-${tag}`) && cardText.includes("waiting for your answer") && cardText.includes(`Asked by ${requester("1").name}`) && cardText.includes("1 request never had its email confirmed") && !cardText.includes(requester("3").name));
  check(`data page EN: retention note (${DEED_OFFER_PURGE_DAYS} / ${FAMILY_HELPER_PURGE_DAYS} days)`, cardText.includes(`deleted ${DEED_OFFER_PURGE_DAYS} days after they close`) && cardText.includes(`deleted ${FAMILY_HELPER_PURGE_DAYS} days after being switched off`));
  const main = await page.locator("main:visible").innerText();
  check("data page EN: email settings name the 'requests' kind (H5 fix: label was missing)", main.includes("Good-deed offers waiting: Yes"));
  check("data page EN: per-child sharing row", main.includes("Good-deed requests through the link"));
  const dl = await page.request.get(`${base}/parent/our-data/download`);
  const json = (await dl.json()) as { goodDeedHelpers?: unknown[]; goodDeedOffers?: unknown[]; unconfirmedRequests?: number };
  check("JSON download: helpers + offers + unconfirmed count", dl.status() === 200 && json.goodDeedHelpers?.length === 6 && json.goodDeedOffers?.length === 7 && json.unconfirmedRequests === 1);
  const esCtx = await browser.newContext({ storageState: await ctx.storageState() });
  const esPage = await esCtx.newPage();
  esPage.on("pageerror", (e) => errors.push(e.message));
  await esPage.goto(`${base}/es/parent/our-data`);
  await esPage.locator('main:visible [data-testid="helpers-data"]').waitFor({ timeout: 60_000 });
  const esText = await esPage.locator('main:visible [data-testid="helpers-data"]').innerText();
  check("data page ES: Spanish labels", esText.includes("Ayudantes de buenas acciones (6)") && esText.includes("desactivado") && esText.includes("esperando tu respuesta") && esText.includes("nunca confirmó su correo"), esText.slice(0, 120));
  check("data page ES: 'requests' email kind in Spanish", (await esPage.locator("main:visible").innerText()).includes("Buenas acciones ofrecidas que esperan tu respuesta"));
  await esCtx.close();

  // ── 4. Every close path sets purgeAt (+DEED_OFFER_PURGE_DAYS); TTL indexes; the helper purge job ──────────────
  const ttl = (await DeedOffer.collection.indexes()).find((i) => i.key?.purgeAt === 1);
  check("TTL index on DeedOffer.purgeAt (expireAfterSeconds 0)", ttl?.expireAfterSeconds === 0, JSON.stringify(ttl ?? null));
  const tokTtl = (await ActionToken.collection.indexes()).find((i) => i.key?.expiresAt === 1);
  check(
    `ActionToken TTL (expiresAt + 30 d) covers unused invite (${TOKEN_TTL_MS.invite_helper / DAY_MS} d) + confirm (${DEED_REQUEST_CONFIRM_HOURS} h) links`,
    tokTtl?.expireAfterSeconds === 30 * 24 * 3600 && TOKEN_TTL_MS.invite_helper === 7 * DAY_MS && TOKEN_TTL_MS.deed_request_confirm === DEED_REQUEST_CONFIRM_HOURS * 3600 * 1000,
  );
  const idx = [...(await FamilyHelper.collection.indexes()), ...(await ActionToken.collection.indexes())].map((i) => JSON.stringify(i.key));
  check("new H5 indexes present (FamilyHelper offAt partial, ActionToken offerId)", idx.includes('{"offAt":1}') && idx.includes('{"offerId":1}'));
  const purgeSoon = (d: Date | null | undefined) => near(d, ahead(DEED_OFFER_PURGE_DAYS));

  const no = await parentDecideOffer(parent, String(o5), "no");
  const o5d = await offerDoc(o5);
  check("close path 'declined' (parent's No) sets closedAt + purgeAt", no.ok && o5d?.status === "declined" && purgeSoon(o5d.purgeAt) && near(o5d.closedAt, now));
  const linked = await withTransaction((session) => linkOfferToDeed(session, String(o8), String(oid()), { familyId: F, kidId: String(B), actorUserId: parent.id }));
  const o8d = await offerDoc(o8);
  check("close path 'done' (recorded as a deed) sets purgeAt", linked && o8d?.status === "done" && purgeSoon(o8d.purgeAt));

  const run = await expireOffers(now);
  const o6d = await offerDoc(o6);
  check("close path 'expired' (daily job) sets purgeAt", o6d?.status === "expired" && purgeSoon(o6d.purgeAt), JSON.stringify({ status: o6d?.status }));
  check(`purge job: helper switched off ${FAMILY_HELPER_PURGE_DAYS + 10} days ago is DELETED with its old invite link`, !(await helperDoc(oldOff)) && !(await tokenDoc(tOld)) && run.helpersPurged >= 1, JSON.stringify(run));
  check("purge job: audit helper.purge (id + days only, no name/email)", !!(await AuditLog.collection.findOne({ action: "helper.purge", targetId: oldOff as never, "details.days": FAMILY_HELPER_PURGE_DAYS, "details.email": { $exists: false } })));
  check("purge job: a helper switched off 10 days ago is kept", !!(await helperDoc(newOff)));
  check("purge job: an old switched-off helper with an OPEN offer is kept", !!(await helperDoc(busyOff)) && (await offerDoc(o7))?.status === "pending_parent");
  const again = await expireOffers(now);
  check("purge job: second run deletes nothing more of ours (idempotent)", !!(await helperDoc(newOff)) && !!(await helperDoc(busyOff)) && again.failed === 0);

  // ── 5. Erase ONE child (Ava) ─────────────────────────────────────────────────────────────────────────────────
  const er = await eraseKid(parent, String(A));
  check("erase child: done", er.ok);
  check("erase child: request naming only Ava DELETED, with its confirm link", !(await offerDoc(o1)) && !(await tokenDoc(tO1)));
  const o2d = await offerDoc(o2);
  check("erase child: Rose's offer for Ava + Ben keeps Ben only", o2d?.status === "approved" && JSON.stringify(o2d.kidIds.map(String)) === JSON.stringify([String(B)]));
  const roseD = await helperDoc(rose);
  const ottoD = await helperDoc(otto);
  check("erase child: Ava taken off every helper's children", JSON.stringify(roseD?.kidIds.map(String)) === JSON.stringify([String(B)]) && ottoD?.kidIds.length === 0);
  const kidAudit = await AuditLog.collection.findOne({ action: "kid.delete", targetId: A as never });
  check("erase child: kid.delete audit counts (offersDeleted 1, offersChanged 1, helpersChanged 2)", kidAudit?.details?.offersDeleted === 1 && kidAudit.details.offersChanged === 1 && kidAudit.details.helpersChanged === 2, JSON.stringify(kidAudit?.details ?? null));
  check("erase child: requester's news consent untouched", !!(await NewsSubscription.collection.findOne({ email: patNewsEmail, status: "subscribed" })));

  // Close path 'cancelled': switching Rose off cancels her open (approved) offer.
  await switchHelperOff(parent, String(rose));
  const o2c = await offerDoc(o2);
  check("close path 'cancelled' (helper switched off) sets purgeAt", o2c?.status === "cancelled" && purgeSoon(o2c.purgeAt));

  // ── 6. Erase the whole family ────────────────────────────────────────────────────────────────────────────────
  // Each child's erase (inside eraseFamily) already deletes the offers naming only that child. O9 names NO current child
  // (e.g. left over from an older bug): only the family-level step can catch it, which proves that step runs.
  const o9 = await mkOffer({ kidIds: [oid()], source: "helper", helperId: newOff, status: "cancelled", closedAt: ago(1), purgeAt: ahead(DEED_OFFER_PURGE_DAYS) });
  const ef = await eraseFamily(parent, { mode: "now" });
  check("erase family: done (now)", ef.ok && !ef.pending);
  check("erase family: every helper row deleted", (await FamilyHelper.collection.countDocuments({ familyId: fam._id })) === 0);
  check("erase family: every offer/request deleted", (await DeedOffer.collection.countDocuments({ familyId: fam._id })) === 0);
  check("erase family: invite + confirm links deleted (incl. the live ones)", !(await tokenDoc(tIvy)) && !(await tokenDoc(tO3)));
  const famAudit = await AuditLog.collection.findOne({ action: "family.delete", targetId: fam._id });
  check("erase family: family-level step deletes what no child's erase could (O9) and audits the counts", !(await offerDoc(o9)) && famAudit?.details?.helpersDeleted === 5 && famAudit.details.offersDeleted === 1, JSON.stringify(famAudit?.details ?? null));
  check("erase family: a requester's own news consent STAYS (theirs, not the family's)", !!(await NewsSubscription.collection.findOne({ email: patNewsEmail, status: "subscribed" })));
  check("no page errors in the browser", errors.length === 0, errors.slice(0, 3).join(" | "));
} catch (e) {
  check("script ran without throwing", false, e instanceof Error ? `${e.name}: ${e.message}` : String(e));
} finally {
  await browser.close().catch(() => {});
  const kids = [A, B, C];
  await Promise.all([
    DeedOffer.collection.deleteMany({ $or: [{ _id: { $in: offerIds } }, { familyId: fam._id }] } as never),
    FamilyHelper.collection.deleteMany({ $or: [{ _id: { $in: helperIds } }, { familyId: fam._id }] } as never),
    ActionToken.collection.deleteMany({ $or: [{ _id: { $in: tokenIds } }, { email: user.email }] } as never),
    Deed.collection.deleteMany({ kidId: { $in: kids } } as never),
    NewsSubscription.collection.deleteMany({ email: { $in: [patNewsEmail, user.email] } }),
    AuditLog.collection.deleteMany({ $or: [{ targetId: { $in: [...offerIds, ...helperIds, ...kids, fam._id] } }, { actorUserId: user._id }] } as never),
    Lock.collection.deleteMany({ _id: { $in: [...kids.flatMap((k) => [`kid-requests:${k}`, `kid-deeds:${k}`]), `family-helpers:${F}`, ...helperIds.map((h) => `helper-offers:${h}`)] } } as never),
    Kid.collection.deleteMany({ familyId: fam._id }),
    Family.collection.deleteOne({ _id: fam._id }),
    User.collection.deleteOne({ _id: user._id }),
  ]);
  const left = (await DeedOffer.collection.countDocuments({ familyId: fam._id })) + (await FamilyHelper.collection.countDocuments({ familyId: fam._id })) + (await Kid.collection.countDocuments({ familyId: fam._id })) + (await ActionToken.collection.countDocuments({ _id: { $in: tokenIds } } as never));
  check("cleanup: nothing left behind", left === 0);
  await mongoose.disconnect();
}
process.exitCode = report();
