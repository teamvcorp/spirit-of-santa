/**
 * Phase 8 moderation workflow test (Edge). Family NICKNAMES go through the admin queue first; "Other" deed texts are
 * shown at once (owner 2026-12-09: the parent's approval counts) and the queue is an optional spot-check for them. Covers what browser-qr-page.ts doesn't: family NICKNAMES end to end in the admin UI, unsafe markup,
 * stale/double reviews, and who can open the queue.
 *  1. A stranger (no session) is sent to sign-in, never shown the queue.
 *  2. A pending nickname and a pending "Other" deed text both appear in /moderation; markup in them is shown as
 *     plain text (no HTML/script runs) and no child or family surname appears.
 *  3. Nickname "Hide" → never public on the QR page; another nickname "Approve" → shown; both audited.
 *  4. Reviewing the same item again (stale page / double click) changes nothing.
 *  5. A not-yet-checked deed text IS on the public page; "Looks fine" keeps it; "Hide" removes it at once.
 *  6. Review fixes: a text marked "Looks fine" is listed under "Checked, still shown" and can STILL be hidden; an older
 *     "pending" text saved before the parent-approval rule (no customParentOk) is NOT public, is marked "not shown yet"
 *     in the queue, and "Approve" shows it.
 *
 *   family :3000 + admin :3002 dev servers, then:
 *   node --conditions=react-server --env-file=apps/admin/.env.local --env-file=apps/family/.env.local \
 *        scripts/e2e/browser-admin-moderation.ts http://localhost:3000 http://localhost:3002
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

async function mkFamily(n: string, alias: string) {
  const user = await User.create({ email: `e2e-mod-${n}-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(`mod ${tag}`), role: "parent", status: "active" });
  const fam = await Family.create({ ownerUserId: user._id, familyName: `Surname${n}${tag}`, alias, showAliasPublicly: true, aliasReview: "pending", consent: { version: "test", acceptedAt: new Date() } });
  const kid = await Kid.create({ familyId: fam._id, firstName: `Kidfirst${n}${tag}`, birthYear: 2017, displayName: "K.", registration: { status: "registered", registeredAt: new Date(), method: "card" } });
  const _id = new mongoose.Types.ObjectId();
  const token = deedToken(String(_id));
  await Deed.collection.insertOne({ _id, kidId: kid._id, familyId: fam._id, seasonYear: year, locale: "en", status: "pending", qrTokenHash: hashDeedToken(token), expiresAt: new Date(Date.now() + 7 * 86_400_000), customDescription: `Shoveled snow ${n}${tag}`, customReview: "pending", customParentOk: true, createdAt: new Date(), updatedAt: new Date() });
  return { user, fam, kid, deedId: _id, token };
}
const A = await mkFamily("a", XSS); // will be HIDDEN
const B = await mkFamily("b", `Snowmen${tag}`); // will be APPROVED
// An older "Other" text, saved before the parent-approval rule (no customParentOk): keeps the old "team approves first" promise.
const legacyId = new mongoose.Types.ObjectId();
const legacyToken = deedToken(String(legacyId));
await Deed.collection.insertOne({ _id: legacyId, kidId: B.kid._id, familyId: B.fam._id, seasonYear: year, locale: "en", status: "pending", qrTokenHash: hashDeedToken(legacyToken), expiresAt: new Date(Date.now() + 7 * 86_400_000), customDescription: `Old promise ${tag}`, customReview: "pending", createdAt: new Date(), updatedAt: new Date() });
const admin = await createMfaAdmin(`e2e-mod-admin-${tag}@spiritofsanta.test`);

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
const publicDeed = async (token: string) => {
  const p = await ctx.newPage();
  await p.goto(`${family}/d/${token}`);
  await p.locator("main h1").first().waitFor({ timeout: 60_000 });
  const text = await p.locator("main").innerText();
  await p.close();
  return text;
};

try {
  // 1. No session: never the queue.
  await page.goto(`${adminBase}/moderation`);
  await page.waitForURL((u) => u.pathname.includes("signin"), { timeout: 60_000 });
  check("stranger is sent to sign-in (queue not shown)", !(await page.content()).includes(`Shoveled snow`));

  // Before any review: the nickname is NOT public (admins still gate nicknames), the deed text IS (parent approved).
  const before = await publicDeed(A.token);
  check("pending nickname NOT public yet; pending deed text IS public (no admin wait)", !before.includes(`Elves${tag}`) && before.includes(`Shoveled snow a${tag}`));

  // Admin signs in (password + authenticator code).
  await hydrated(page);
  await page.fill('[name="email"]', admin.email);
  await page.fill('[name="password"]', admin.password);
  await page.fill('[name="code"]', await admin.nextCode());
  await page.click("main button[type=submit]");
  await page.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });

  // 2. Queue: both kinds, markup shown as text, no child/surname.
  await page.goto(`${adminBase}/moderation`);
  const aliases = page.locator('[data-testid="alias-list"]');
  await aliases.waitFor({ timeout: 60_000 });
  const aliasText = await aliases.innerText();
  const textList = await page.locator('[data-testid="moderation-list"]').innerText();
  check("queue lists both pending nicknames and both pending deed texts", aliasText.includes(`Snowmen${tag}`) && aliasText.includes(`Elves${tag}`) && textList.includes(`Shoveled snow a${tag}`) && textList.includes(`Shoveled snow b${tag}`));
  check("markup in a nickname is shown as plain text and never runs", aliasText.includes(`<img src=x`) && !(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)));
  const whole = await page.content();
  check("queue shows no child first name or family surname", !whole.includes(`Kidfirsta${tag}`) && !whole.includes(`Surnamea${tag}`));

  // 3. Hide A's nickname, approve B's.
  await hydrated(page);
  await page.locator('[data-testid="alias-list"] li', { hasText: `Elves${tag}` }).locator("button", { hasText: "Hide" }).click();
  await waitFor(async () => (await Family.findById(A.fam._id).lean())?.aliasReview === "rejected");
  await hydrated(page);
  await page.locator('[data-testid="alias-list"] li', { hasText: `Snowmen${tag}` }).locator("button", { hasText: "Approve" }).click();
  await waitFor(async () => (await Family.findById(B.fam._id).lean())?.aliasReview === "approved");
  const fa = await Family.findById(A.fam._id).lean();
  const fb = await Family.findById(B.fam._id).lean();
  check("nickname decisions saved (A hidden, B approved)", fa?.aliasReview === "rejected" && fb?.aliasReview === "approved");
  check("both nickname reviews are audited", (await AuditLog.countDocuments({ actorUserId: new mongoose.Types.ObjectId(admin.id), targetId: trusted({ $in: [A.fam._id, B.fam._id] }) })) >= 2);
  const pa = await publicDeed(A.token);
  const pb = await publicDeed(B.token);
  check("hidden nickname never appears publicly; approved one does", !pa.includes(`Elves${tag}`) && pb.includes(`Snowmen${tag}`));

  // 4. Reviewing again (stale page / second admin) changes nothing.
  const again = await reviewAlias(admin.id, String(A.fam._id), "approved");
  check("a second review of an already-reviewed nickname is refused and changes nothing", !again.ok && (await Family.findById(A.fam._id).lean())?.aliasReview === "rejected");

  // 5. Deed texts: not checked yet → public; "Looks fine" on B's keeps it; "Hide" on A's takes it off at once.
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
  check("both deed-text decisions are audited", (await AuditLog.countDocuments({ actorUserId: new mongoose.Types.ObjectId(admin.id), action: "deed.text_review" })) === 2);

  // 6a. "Looks fine" is not final: B's text is under "Checked, still shown" and Hide still takes it down.
  await page.goto(`${adminBase}/moderation`);
  await hydrated(page);
  const checkedList = page.locator('[data-testid="checked-list"]');
  check("'Looks fine' text is listed under 'Checked, still shown' (not in the to-check list)", (await checkedList.innerText()).includes(`Shoveled snow b${tag}`) && !(await page.locator('[data-testid="moderation-list"]').innerText()).includes(`Shoveled snow b${tag}`));
  check("checked texts offer Hide only", (await checkedList.locator("li", { hasText: `Shoveled snow b${tag}` }).locator("button").count()) === 1);
  await checkedList.locator("li", { hasText: `Shoveled snow b${tag}` }).locator("button", { hasText: "Hide" }).click();
  await waitFor(async () => (await Deed.findById(B.deedId).lean())?.customReview === "rejected");
  const bHidden = await publicDeed(B.token);
  check("Hide after 'Looks fine' removes the text from the public page", (await Deed.findById(B.deedId).lean())?.customReview === "rejected" && !bHidden.includes("Shoveled snow") && bHidden.includes("A good deed"));
  check("…audited with where it came from (approved → rejected)", (await AuditLog.countDocuments({ actorUserId: new mongoose.Types.ObjectId(admin.id), action: "deed.text_review", targetId: B.deedId, "details.decision": "rejected", "details.from": "approved" })) === 1);

  // 6b. Older text (no customParentOk): not public until an admin approves it, and the queue says so.
  const legacyBefore = await publicDeed(legacyToken);
  check("older 'pending' text saved before the parent rule is NOT public ('A good deed')", !legacyBefore.includes(`Old promise ${tag}`) && legacyBefore.includes("A good deed"));
  await page.goto(`${adminBase}/moderation`);
  await hydrated(page);
  const legacyRow = page.locator('[data-testid="moderation-list"] li', { hasText: `Old promise ${tag}` });
  check("queue marks the older text 'Not shown yet' with an Approve button", (await legacyRow.locator('[data-testid="not-shown-yet"]').count()) === 1 && (await legacyRow.locator("button", { hasText: "Approve" }).count()) === 1);
  await legacyRow.locator("button", { hasText: "Approve" }).click();
  await waitFor(async () => (await Deed.findById(legacyId).lean())?.customReview === "approved");
  check("Approve shows the older text on the public page", (await publicDeed(legacyToken)).includes(`Old promise ${tag}`));
  check("all four deed-text decisions are audited", (await AuditLog.countDocuments({ actorUserId: new mongoose.Types.ObjectId(admin.id), action: "deed.text_review" })) === 4);

  check("no browser errors", errors.length === 0, errors.slice(0, 3).join(" | "));
} catch (err) {
  report();
  console.error("CRASHED:", err);
  throw err;
} finally {
  await browser.close();
  const fams = [A.fam._id, B.fam._id];
  await Deed.collection.deleteMany({ familyId: { $in: fams } });
  await Kid.collection.deleteMany({ familyId: { $in: fams } });
  await Family.collection.deleteMany({ _id: { $in: fams } });
  await User.collection.deleteMany({ _id: { $in: [A.user._id, B.user._id, new mongoose.Types.ObjectId(admin.id)] } });
  await AuditLog.collection.deleteMany({ actorUserId: new mongoose.Types.ObjectId(admin.id) });
  await mongoose.disconnect();
}
process.exit(report());

