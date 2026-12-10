/**
 * Phase 8 moderation workflow test (Edge). Owner 2026-12-09: the PARENT's approval counts for "Other" deed texts AND
 * family nicknames, so both are shown at once and /moderation is an optional spot-check ("Looks fine" / "Hide").
 * Covers what browser-qr-page.ts doesn't: nicknames end to end in the admin UI, unsafe markup, stale/double reviews,
 * and who can open the queue.
 *  1. A stranger (no session) is sent to sign-in, never shown the queue.
 *  2. Nicknames and "Other" deed texts appear in /moderation; markup in them is shown as plain text (no HTML/script
 *     runs) and no child or family surname appears. A parent-saved nickname is ALREADY public before any review; an
 *     older one (saved before parents could approve: no aliasParentOk) is NOT, and the queue marks it "Waiting for you".
 *     Review fix 2026-12-10: public nicknames are listed newest first; older ones sit in their own "waiting" list; a
 *     switched-off parent-approved one isn't listed; the search box narrows the nickname lists (any capitals).
 *  3. Nickname "Hide" → off the QR page at once; "Looks fine" → stays; older nickname "Approve" → shown; all audited.
 *  4. Reviewing the same item again (stale page / double click) changes nothing; a decision on a nickname whose text
 *     changed since the admin saw it is refused.
 *  5. "Looks fine" nicknames are listed under "Nicknames checked, still shown" and Hide still takes them down (audit
 *     records from=approved).
 *  6. A not-yet-checked deed text IS on the public page; "Looks fine" keeps it; "Hide" removes it at once.
 *  7. Review fixes: a text marked "Looks fine" is listed under "Checked, still shown" and can STILL be hidden; an older
 *     "pending" text saved before the parent-approval rule (no customParentOk) is NOT public, is marked "not shown yet"
 *     in the queue, and "Approve" shows it.
 *
 *   family + admin dev servers (e.g. family :3010 via `npx next dev --port 3010`, admin `npm run dev` :3002 with
 *   FAMILY_APP_URL=http://localhost:3010), then:
 *   node --conditions=react-server --env-file=apps/admin/.env.local --env-file=apps/family/.env.local \
 *        scripts/e2e/browser-admin-moderation.ts http://localhost:3010 http://localhost:3002
 * Needs the season open or frozen. *_dev database only. Creates and removes all its own data.
 */
import { randomBytes } from "node:crypto";
import { chromium, type Page } from "playwright-core";
import { AuditLog, connectDb, Deed, Family, Kid, trusted, User } from "@repo/db";
import { hashSecret } from "@repo/auth/password";
import { deedToken, hashDeedToken } from "@repo/deeds/qr";
import { reviewAlias } from "@repo/deeds/moderation";
import { getSeasonYear } from "@repo/lib/season";
import { createMfaAdmin, makeChecks } from "./lib.ts";

const [family, adminBase] = process.argv.slice(2);
if (!family || !adminBase) throw new Error("usage: browser-admin-moderation.ts <familyUrl> <adminUrl>");
const { check, report } = makeChecks();
const tag = randomBytes(4).toString("hex");
const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
const year = getSeasonYear();
const XSS = `<img src=x onerror="window.__pwned=1">Elves${tag}`;

/** parentOk = the nickname was saved under the parent-approval rule (aliasParentOk); false = an older one. */
async function mkFamily(n: string, alias: string, parentOk: boolean, show = true) {
  const user = await User.create({ email: `e2e-mod-${n}-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(`mod ${tag}`), role: "parent", status: "active" });
  const fam = await Family.create({ ownerUserId: user._id, familyName: `Surname${n}${tag}`, alias, showAliasPublicly: show, aliasReview: "pending", ...(parentOk ? { aliasParentOk: true } : {}), consent: { version: "test", acceptedAt: new Date() } });
  const kid = await Kid.create({ familyId: fam._id, firstName: `Kidfirst${n}${tag}`, birthYear: 2017, displayName: "K.", registration: { status: "registered", registeredAt: new Date(), method: "card" } });
  const _id = new mongoose.Types.ObjectId();
  const token = deedToken(String(_id));
  await Deed.collection.insertOne({ _id, kidId: kid._id, familyId: fam._id, seasonYear: year, locale: "en", status: "pending", qrTokenHash: hashDeedToken(token), expiresAt: new Date(Date.now() + 7 * 86_400_000), customDescription: `Shoveled snow ${n}${tag}`, customReview: "pending", customParentOk: true, createdAt: new Date(), updatedAt: new Date() });
  return { user, fam, kid, deedId: _id, token };
}
const A = await mkFamily("a", XSS, true); // nickname will be HIDDEN
const B = await mkFamily("b", `Snowmen${tag}`, true); // nickname "Looks fine", then hidden from the checked list
const C = await mkFamily("c", `Oldnick${tag}`, false); // OLDER nickname (no aliasParentOk): waits for an admin's Approve
const D = await mkFamily("d", `Offnick${tag}`, true, false); // parent-approved but switched OFF: nothing to hide, not listed
// An older "Other" text, saved before the parent-approval rule (no customParentOk): keeps the old "team approves first" promise.
const legacyId = new mongoose.Types.ObjectId();
const legacyToken = deedToken(String(legacyId));
await Deed.collection.insertOne({ _id: legacyId, kidId: B.kid._id, familyId: B.fam._id, seasonYear: year, locale: "en", status: "pending", qrTokenHash: hashDeedToken(legacyToken), expiresAt: new Date(Date.now() + 7 * 86_400_000), customDescription: `Old promise ${tag}`, customReview: "pending", createdAt: new Date(), updatedAt: new Date() });
const admin = await createMfaAdmin(`e2e-mod-admin-${tag}@spiritofsanta.test`);
const adminOid = new mongoose.Types.ObjectId(admin.id);

const browser = await chromium.launch({ channel: "msedge", headless: true });
const errors: string[] = [];
const ctx = await browser.newContext();
const page = await ctx.newPage();
page.on("pageerror", (e) => errors.push(e.message));
const hydrated = (p: Page) =>
  p.waitForFunction(() => {
    const b = [...document.querySelectorAll("main button[type=submit]")].filter((x) => x.checkVisibility());
    return b.length > 0 && b.every((x) => !(x as HTMLButtonElement).disabled);
  }, undefined, { timeout: 60_000 });
const waitFor = async (cond: () => Promise<boolean>) => {
  for (let i = 0; i < 40 && !(await cond()); i++) await page.waitForTimeout(300);
};
let publicPwned = false;
const publicDeed = async (token: string) => {
  const p = await ctx.newPage();
  await p.goto(`${family}/d/${token}`);
  // The card streams in on a dev server: wait for the answer itself, not just the page shell.
  await p.waitForFunction(() => (document.querySelector("main")?.textContent ?? "").includes("did a good deed"), undefined, { timeout: 60_000 });
  const text = await p.locator("main").innerText();
  publicPwned ||= Boolean(await p.evaluate(() => (window as unknown as { __pwned?: number }).__pwned));
  await p.close();
  return text;
};
const famReview = async (id: unknown) => (await Family.findById(id).lean())?.aliasReview;
const aliasRow = (list: string, text: string) => page.locator(`[data-testid="${list}"] li`, { hasText: text });

try {
  // 1. No session: never the queue.
  await page.goto(`${adminBase}/moderation`);
  await page.waitForURL((u) => u.pathname.includes("signin"), { timeout: 60_000 });
  check("stranger is sent to sign-in (queue not shown)", !(await page.content()).includes(`Shoveled snow`));

  // Before any review: the parent-saved nickname and the deed text ARE public (parents approve); the older nickname is not.
  const before = await publicDeed(A.token);
  check("parent-saved nickname IS public before any admin review; deed text too", before.includes(`Elves${tag}`) && before.includes(`Shoveled snow a${tag}`));
  check("markup in a public nickname is shown as text and never runs", before.includes("<img src=x") && !publicPwned);
  check("older pending nickname (saved before parents could approve) is NOT public", !(await publicDeed(C.token)).includes(`Oldnick${tag}`));

  // Admin signs in (password + authenticator code).
  await hydrated(page);
  await page.fill('[name="email"]', admin.email);
  await page.fill('[name="password"]', admin.password);
  await page.fill('[name="code"]', await admin.nextCode());
  await page.click("main button[type=submit]");
  await page.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });

  // 2. Queue: both kinds, markup shown as text, no child/surname, older nickname marked.
  // Review fix 2026-12-10: public nicknames are listed NEWEST first (B was created after A), so the newest public
  // nickname is never past the list cap, whatever else is in the database.
  await page.goto(`${adminBase}/moderation`);
  const aliases = page.locator('[data-testid="alias-list"]');
  await aliases.waitFor({ timeout: 60_000 });
  const unfiltered = await aliases.innerText();
  check("unfiltered: newest public nicknames at the top (B above A)", unfiltered.includes(`Snowmen${tag}`) && unfiltered.includes(`Elves${tag}`) && unfiltered.indexOf(`Snowmen${tag}`) < unfiltered.indexOf(`Elves${tag}`));
  // The search box narrows every nickname list to the text (any capitals): how an admin finds ANY public nickname.
  await hydrated(page);
  await page.fill('[data-testid="alias-search"] [name="nick"]', tag.toUpperCase());
  await page.locator('[data-testid="alias-search"] button[type=submit]').click();
  await page.waitForURL((u) => u.searchParams.get("nick") === tag.toUpperCase(), { timeout: 60_000 });
  await aliases.waitFor({ timeout: 60_000 });
  const aliasText = await aliases.innerText();
  const waitingList = page.locator('[data-testid="alias-waiting-list"]');
  const waitingText = await waitingList.innerText();
  const textList = await page.locator('[data-testid="moderation-list"]').innerText();
  check("queue lists the public nicknames and the pending deed texts", aliasText.includes(`Snowmen${tag}`) && aliasText.includes(`Elves${tag}`) && textList.includes(`Shoveled snow a${tag}`) && textList.includes(`Shoveled snow b${tag}`));
  check("search: only matching nicknames are listed", (await aliases.locator("li").allInnerTexts()).every((s) => s.includes(tag)) && (await aliases.locator("li").count()) === 2);
  check("older nickname is in 'Nicknames waiting for you', not in the public list", waitingText.includes(`Oldnick${tag}`) && !aliasText.includes(`Oldnick${tag}`));
  check("a parent-approved nickname that is switched OFF isn't listed (nothing to hide)", !(await page.locator("main").innerText()).includes(`Offnick${tag}`));
  check("markup in a nickname is shown as plain text and never runs", aliasText.includes(`<img src=x`) && !(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)));
  const whole = await page.content();
  check("queue shows no child first name or family surname", !whole.includes(`Kidfirsta${tag}`) && !whole.includes(`Surnamea${tag}`));
  check("nicknames section says they are already shown and checking is optional", (await page.locator("main").innerText()).includes("so these are ALREADY SHOWN"));
  check("parent-saved nickname: 'Looks fine' + 'Hide', not marked waiting",
    (await aliasRow("alias-list", `Snowmen${tag}`).locator("button", { hasText: "Looks fine" }).count()) === 1 &&
      (await aliasRow("alias-list", `Snowmen${tag}`).locator("button", { hasText: "Approve" }).count()) === 0 &&
      (await aliasRow("alias-list", `Snowmen${tag}`).locator('[data-testid="not-shown-yet"]').count()) === 0);
  const oldRow = aliasRow("alias-waiting-list", `Oldnick${tag}`);
  check("older nickname is marked 'Waiting for you' with an Approve button",
    (await oldRow.locator('[data-testid="not-shown-yet"]').innerText()).includes("Waiting for you") && (await oldRow.locator("button", { hasText: "Approve" }).count()) === 1);

  // 3. Hide A's nickname, "Looks fine" on B's, Approve the older C.
  await hydrated(page);
  await aliasRow("alias-list", `Elves${tag}`).locator("button", { hasText: "Hide" }).click();
  await waitFor(async () => (await famReview(A.fam._id)) === "rejected");
  await hydrated(page);
  await aliasRow("alias-list", `Snowmen${tag}`).locator("button", { hasText: "Looks fine" }).click();
  await waitFor(async () => (await famReview(B.fam._id)) === "approved");
  await hydrated(page);
  await aliasRow("alias-waiting-list", `Oldnick${tag}`).locator("button", { hasText: "Approve" }).click();
  await waitFor(async () => (await famReview(C.fam._id)) === "approved");
  check("nickname decisions saved (A hidden, B fine, older C approved)", (await famReview(A.fam._id)) === "rejected" && (await famReview(B.fam._id)) === "approved" && (await famReview(C.fam._id)) === "approved");
  check("three nickname reviews audited, each from 'pending'", (await AuditLog.countDocuments({ actorUserId: adminOid, action: "family.alias_review", "details.from": "pending", targetId: trusted({ $in: [A.fam._id, B.fam._id, C.fam._id] }) })) === 3);
  check("nickname audit rows never hold the nickname text", !/Snowmen|Elves|Oldnick/.test(JSON.stringify(await AuditLog.find({ actorUserId: adminOid, action: "family.alias_review" }).lean())));
  const [pa, pb, pc] = [await publicDeed(A.token), await publicDeed(B.token), await publicDeed(C.token)];
  check("hidden nickname gone from the QR page; 'Looks fine' one stays; approved older one now shown", !pa.includes(`Elves${tag}`) && pb.includes(`Snowmen${tag}`) && pc.includes(`Oldnick${tag}`));

  // 4. Reviewing again (stale page / second admin) changes nothing; a decision on a changed text is refused.
  const again = await reviewAlias(admin.id, String(A.fam._id), "approved", XSS);
  check("a second review of a hidden nickname is refused and changes nothing", !again.ok && (await famReview(A.fam._id)) === "rejected");
  const stale = await reviewAlias(admin.id, String(B.fam._id), "rejected", `Not what the family typed ${tag}`);
  check("a decision on a nickname text the admin didn't see is refused", !stale.ok && (await famReview(B.fam._id)) === "approved");

  // 5. "Looks fine" is not final for nicknames either: B is under "Nicknames checked, still shown" and Hide still works.
  await page.goto(`${adminBase}/moderation`);
  await hydrated(page);
  const checkedAliases = page.locator('[data-testid="alias-checked-list"]');
  check("'Looks fine' nickname is listed under 'Nicknames checked, still shown' (not in the to-check list)",
    // The to-check list may be empty now (then it isn't rendered at all), so count rows instead of reading its text.
    (await checkedAliases.innerText()).includes(`Snowmen${tag}`) && (await aliases.locator("li", { hasText: `Snowmen${tag}` }).count()) === 0);
  check("checked nicknames offer Hide only", (await checkedAliases.locator("li", { hasText: `Snowmen${tag}` }).locator("button").count()) === 1);
  await checkedAliases.locator("li", { hasText: `Snowmen${tag}` }).locator("button", { hasText: "Hide" }).click();
  await waitFor(async () => (await famReview(B.fam._id)) === "rejected");
  check("Hide after 'Looks fine' takes the nickname off the QR page", (await famReview(B.fam._id)) === "rejected" && !(await publicDeed(B.token)).includes(`Snowmen${tag}`));
  check("…audited with where it came from (approved → rejected)", (await AuditLog.countDocuments({ actorUserId: adminOid, action: "family.alias_review", targetId: B.fam._id, "details.decision": "rejected", "details.from": "approved" })) === 1);

  // 6. Deed texts: not checked yet → public; "Looks fine" on B's keeps it; "Hide" on A's takes it off at once.
  check("not-yet-checked deed text is public", (await publicDeed(B.token)).includes(`Shoveled snow b${tag}`));
  await page.goto(`${adminBase}/moderation`);
  await hydrated(page);
  check("deed texts section says they are already shown and checking is optional", (await page.locator("main").innerText()).includes("ALREADY SHOWN on the public thank-you page"));
  await page.locator('[data-testid="moderation-list"] li', { hasText: `Shoveled snow b${tag}` }).locator("button", { hasText: "Looks fine" }).click();
  await waitFor(async () => (await Deed.findById(B.deedId).lean())?.customReview === "approved");
  check("'Looks fine' saves approved and the text stays on the public page", (await Deed.findById(B.deedId).lean())?.customReview === "approved" && (await publicDeed(B.token)).includes(`Shoveled snow b${tag}`));
  await hydrated(page);
  await page.locator('[data-testid="moderation-list"] li', { hasText: `Shoveled snow a${tag}` }).locator("button", { hasText: "Hide" }).click();
  await waitFor(async () => (await Deed.findById(A.deedId).lean())?.customReview === "rejected");
  const hiddenNow = await publicDeed(A.token);
  check("'Hide' removes the deed text from the public page at once ('A good deed')", (await Deed.findById(A.deedId).lean())?.customReview === "rejected" && !hiddenNow.includes("Shoveled snow") && hiddenNow.includes("A good deed"));
  check("both deed-text decisions are audited", (await AuditLog.countDocuments({ actorUserId: adminOid, action: "deed.text_review" })) === 2);

  // 7a. "Looks fine" is not final: B's text is under "Checked, still shown" and Hide still takes it down.
  await page.goto(`${adminBase}/moderation`);
  await hydrated(page);
  const checkedList = page.locator('[data-testid="checked-list"]');
  check("'Looks fine' text is listed under 'Checked, still shown' (not in the to-check list)", (await checkedList.innerText()).includes(`Shoveled snow b${tag}`) && !(await page.locator('[data-testid="moderation-list"]').innerText()).includes(`Shoveled snow b${tag}`));
  check("checked texts offer Hide only", (await checkedList.locator("li", { hasText: `Shoveled snow b${tag}` }).locator("button").count()) === 1);
  await checkedList.locator("li", { hasText: `Shoveled snow b${tag}` }).locator("button", { hasText: "Hide" }).click();
  await waitFor(async () => (await Deed.findById(B.deedId).lean())?.customReview === "rejected");
  const bHidden = await publicDeed(B.token);
  check("Hide after 'Looks fine' removes the text from the public page", (await Deed.findById(B.deedId).lean())?.customReview === "rejected" && !bHidden.includes("Shoveled snow") && bHidden.includes("A good deed"));
  check("…audited with where it came from (approved → rejected)", (await AuditLog.countDocuments({ actorUserId: adminOid, action: "deed.text_review", targetId: B.deedId, "details.decision": "rejected", "details.from": "approved" })) === 1);

  // 7b. Older text (no customParentOk): not public until an admin approves it, and the queue says so.
  const legacyBefore = await publicDeed(legacyToken);
  check("older 'pending' text saved before the parent rule is NOT public ('A good deed')", !legacyBefore.includes(`Old promise ${tag}`) && legacyBefore.includes("A good deed"));
  await page.goto(`${adminBase}/moderation`);
  await hydrated(page);
  const legacyRow = page.locator('[data-testid="moderation-list"] li', { hasText: `Old promise ${tag}` });
  check("queue marks the older text 'Not shown yet' with an Approve button", (await legacyRow.locator('[data-testid="not-shown-yet"]').count()) === 1 && (await legacyRow.locator("button", { hasText: "Approve" }).count()) === 1);
  await legacyRow.locator("button", { hasText: "Approve" }).click();
  await waitFor(async () => (await Deed.findById(legacyId).lean())?.customReview === "approved");
  check("Approve shows the older text on the public page", (await publicDeed(legacyToken)).includes(`Old promise ${tag}`));
  check("all four deed-text decisions are audited", (await AuditLog.countDocuments({ actorUserId: adminOid, action: "deed.text_review" })) === 4);

  check("no browser errors", errors.length === 0, errors.slice(0, 3).join(" | "));
} catch (err) {
  report();
  console.error("CRASHED:", err);
  throw err;
} finally {
  await browser.close();
  const fams = [A.fam._id, B.fam._id, C.fam._id, D.fam._id];
  await Deed.collection.deleteMany({ familyId: { $in: fams } });
  await Kid.collection.deleteMany({ familyId: { $in: fams } });
  await Family.collection.deleteMany({ _id: { $in: fams } });
  await User.collection.deleteMany({ _id: { $in: [A.user._id, B.user._id, C.user._id, D.user._id, adminOid] } });
  await AuditLog.collection.deleteMany({ actorUserId: adminOid });
  await mongoose.disconnect();
}
process.exit(report());
