/**
 * Real-browser E2E (Edge) for Phase 4 slice 5: parent controls (Naughty/Nice vote, wish-list item
 * limit, family nickname on QR pages). Nickname (owner 2026-12-09): the parent's save is the approval (shown at once),
 * links/emails/phone-like numbers refused by the server, admin Hide, same hidden text stays hidden, older pending
 * nickname (no aliasParentOk) keeps waiting for the team, switch off, clear. Review fixes 2026-12-10: an older
 * nickname that fails today's rules can still be switched off/on; a hidden nickname stays hidden after "clear, then
 * type it again" (fingerprint only, never the text).
 *
 *   (from apps/family) NEXTAUTH_URL=http://localhost:3016 node ../../node_modules/next/dist/bin/next start -p 3016
 *   node --conditions=react-server --env-file=apps/family/.env.local scripts/e2e/browser-family-controls.ts http://localhost:3016
 * A dev server works too: (apps/family) NEXTAUTH_URL=http://localhost:3010 AUTH_URL=http://localhost:3010 npx next dev --port 3010
 *
 * Creates and removes its own parents, kids, votes and deeds in the *_dev DB.
 */
import { randomBytes } from "node:crypto";
import { chromium, type Page } from "playwright-core";
import { AuditLog, connectDb, Deed, Family, Kid, KidVote, User } from "@repo/db";
import { hashSecret } from "@repo/auth/password";
import { deedToken, hashDeedToken } from "@repo/deeds/qr";
import { castVote } from "@repo/families/votes";
import { calendarDateIn, getSeasonYear, isoDay, santaListStart, santaListYear } from "@repo/lib/season";
import { reviewAlias } from "@repo/deeds/moderation";
import { makeChecks } from "./lib.ts";

const [base] = process.argv.slice(2);
if (!base) throw new Error("usage: browser-family-controls.ts <familyUrl>");
const { check, report } = makeChecks();
const tag = randomBytes(4).toString("hex");
const PW = `controls pass ${tag}`;
const PIN = "7391";

const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
async function family(n: string) {
  const u = await User.create({ email: `e2e-ctl-${n}-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(PW), role: "parent", status: "active" });
  const f = await Family.create({ ownerUserId: u._id, familyName: `Realname${tag}`, parentPinHash: await hashSecret(PIN), consent: { version: "test", acceptedAt: new Date() } });
  await User.updateOne({ _id: u._id }, { $set: { familyId: f._id } });
  return { user: u, family: f };
}
const A = await family("a");
const B = await family("b");
const reg = { status: "registered", registeredAt: new Date(), method: "card" };
const maya = await Kid.create({ familyId: A.family._id, firstName: "Maya", birthYear: 2017, displayName: "M.", registration: reg });
// Registered two days ago (same time of day): today + 2 earlier days = 3 days counted, unless the
// current list (Dec 26 → Dec 25) started less than 3 days ago.
const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
await Kid.collection.updateOne({ _id: maya._id }, { $set: { createdAt: twoDaysAgo, "registration.registeredAt": twoDaysAgo } });
const year = getSeasonYear();
const todayIso = isoDay(calendarDateIn(new Date()));
const listYear = santaListYear(todayIso);
const sinceListStart = Math.round((Date.parse(todayIso) - Date.parse(santaListStart(listYear))) / 86_400_000) + 1;
const expectDays = Math.min(3, sinceListStart);
// A naughty vote from LAST season must not count this year.
// Raw insert: the model refuses years before the first season (2026), but we need a past one.
await KidVote.collection.insertOne({ kidId: maya._id, familyId: A.family._id, seasonYear: listYear - 1, day: `${listYear - 2}-12-30`, vote: "naughty", createdAt: new Date(), updatedAt: new Date() });

const browser = await chromium.launch({ channel: "msedge", headless: true });
const errors: string[] = [];
const page = await (await browser.newContext()).newPage();
page.on("pageerror", (e) => errors.push(e.message));
const hydrated = (p: Page) =>
  p.waitForFunction(() => {
    const b = [...document.querySelectorAll("main button[type=submit]")];
    return b.length > 0 && b.every((x) => !(x as HTMLButtonElement).disabled);
  });
const tally = () => page.locator(`[data-testid="tally-${maya._id}"]`).innerText();
async function vote(v: "Nice" | "Naughty") {
  await hydrated(page);
  await page.locator(`[role="group"][aria-label*="Maya"] button`, { hasText: new RegExp(`^${v}$`) }).click();
  await page.waitForFunction((label) => [...document.querySelectorAll('[role="group"] button')].some((b) => b.textContent === label && b.getAttribute("aria-pressed") === "true"), v);
}

try {
  await page.goto(`${base}/signin`);
  await hydrated(page);
  await page.fill('[name="email"]', A.user.email);
  await page.fill('[name="password"]', PW);
  await page.click("main button[type=submit]");
  await page.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 15_000 });
  await page.goto(`${base}/parent/pin`);
  await hydrated(page);
  await page.fill('[name="pin"]', PIN);
  await page.click("main button[type=submit]");
  await page.waitForURL((u) => u.pathname.endsWith("/parent"), { timeout: 15_000 });

  // 1. No votes yet: every day counts as Nice (last season's vote ignored).
  await page.locator(`[data-testid="tally-${maya._id}"]`).waitFor({ timeout: 15_000 });
  check(`tally names the Christmas it counts toward (${listYear})`, (await tally()).includes(`Christmas ${listYear}`), await tally());
  check(`missed days count as Nice: ${expectDays} nice, 0 naughty (last list ignored)`, (await tally()).includes(`${expectDays} nice`) && (await tally()).includes("0 naughty"), await tally());

  // 2. Vote Naughty → tally changes; change to Nice the same day → still ONE vote.
  await vote("Naughty");
  check("Naughty today: one fewer nice day, 1 naughty", (await tally()).includes(`${expectDays - 1} nice`) && (await tally()).includes("1 naughty"), await tally());
  await vote("Nice");
  const todays = await KidVote.find({ kidId: maya._id, seasonYear: listYear }).lean();
  check("changing today's vote updates it (one vote per day)", todays.length === 1 && todays[0]!.vote === "nice" && (await tally()).includes("0 naughty"));

  // 3. The kid's own page shows the tally too.
  await page.goto(`${base}/kids/${maya._id}`);
  check("kid page shows this year's tally", (await page.locator('[data-testid="kid-tally"]').innerText()).includes(`${expectDays} nice`));

  // 4. Another family can't vote for this kid (service check).
  const foreign = await castVote({ id: String(B.user._id), familyId: String(B.family._id) }, String(maya._id), "naughty");
  check("another family's vote is refused", !foreign.ok && (await KidVote.countDocuments({ kidId: maya._id, seasonYear: listYear })) === 1);

  // 5. Item limit: 12 saved, 51 refused.
  await page.goto(`${base}/parent/kids/${maya._id}`);
  await hydrated(page);
  await page.fill('[name="itemCap"]', "12");
  // The kid page has more than one form (H4 added the "strangers may ask" switch): click the item-limit form's own Save.
  await page.locator("main form", { has: page.locator('[name="itemCap"]') }).locator("button[type=submit]").click();
  await page.waitForURL((u) => u.pathname.endsWith("/parent"), { timeout: 15_000 });
  check("item limit saved", (await Kid.findById(maya._id).lean())?.itemCap === 12);
  await page.goto(`${base}/parent/kids/${maya._id}`);
  await hydrated(page);
  await page.evaluate(() => document.querySelector('main [name="itemCap"]')?.removeAttribute("max"));
  await page.fill('[name="itemCap"]', "51");
  await page.locator("main form", { has: page.locator('[name="itemCap"]') }).locator("button[type=submit]").click();
  await page.locator("main").getByText("from 0 to 50").waitFor({ timeout: 15_000 });
  check("item limit over 50 refused by the server", (await Kid.findById(maya._id).lean())?.itemCap === 12);

  // 6. Family nickname (owner 2026-12-09, "yes parents approve nicknames too"): the parent's save IS the approval, so
  //    it shows on the QR page at once while switched on; an admin may Hide it later; real name never shown.
  const _id = new mongoose.Types.ObjectId();
  const token = deedToken(String(_id));
  await Deed.collection.insertOne({ _id, kidId: maya._id, familyId: A.family._id, seasonYear: year, locale: "en", status: "pending", customDescription: "x", customReview: "pending", qrTokenHash: hashDeedToken(token), expiresAt: new Date(Date.now() + 86_400_000), createdAt: new Date(), updatedAt: new Date() });
  const famA = () => Family.findById(A.family._id).lean();
  const aliasForm = () => page.locator("main form", { has: page.locator('[name="alias"]') });
  // Save through the real form, then wait until the save's audit row exists (written in the same transaction as the
  // change). The "Saved." note may still be on screen from the previous save, so it can't be the signal.
  const aliasAuditCount = () => AuditLog.countDocuments({ actorUserId: A.user._id, action: "family.alias" });
  async function saveAlias(text: string, show: boolean) {
    await page.goto(`${base}/parent`);
    await hydrated(page);
    await page.fill('[name="alias"]', text);
    if (show) await page.check('[name="show"]');
    else await page.uncheck('[name="show"]');
    const n = await aliasAuditCount();
    await aliasForm().locator("button[type=submit]").click();
    for (let i = 0; i < 50 && (await aliasAuditCount()) === n; i++) await page.waitForTimeout(300);
    await page.goto(`${base}/parent`);
    await page.locator('[name="alias"]').waitFor({ timeout: 15_000 });
  }
  const note = async () => ((await page.locator('[data-testid="alias-note"]').count()) ? await page.locator('[data-testid="alias-note"]').innerText() : "");
  const stranger = await (await browser.newContext()).newPage();
  // The card streams in on a dev server: wait for the answer itself, not just the page shell.
  const publicText = async () => {
    await stranger.goto(`${base}/d/${token}`);
    await stranger.waitForFunction(() => (document.querySelector("main")?.textContent ?? "").includes("did a good deed"), undefined, { timeout: 30_000 });
    return stranger.locator("main").innerText();
  };
  const auditsBefore = await aliasAuditCount();

  // 6a. A new nickname is public at once; the parent is told it's shown and may be hidden.
  await saveAlias("North Pole Helpers", true);
  const fa1 = await famA();
  check("a new nickname is saved as parent-approved (pending + aliasParentOk)", fa1?.aliasReview === "pending" && fa1?.aliasParentOk === true);
  const shown = await publicText();
  check("parent saved + switched on → QR page says 'From the North Pole Helpers family' at once, never the real name",
    shown.includes("North Pole Helpers") && !(await stranger.content()).includes(`Realname${tag}`));
  check("parent is told it's shown now and our team may hide it", (await note()).includes("Shown on QR pages now"), await note());

  // 6b. Stricter checks: links, emails and phone-like numbers are refused on the SERVER
  //     with a friendly message, and nothing is saved.
  for (const [bad, words] of [["visit northpole.shop", "web or email address"], ["elves@north.pole", "web or email address"], ["Call 555 123 4567", "phone number"]] as const) {
    await page.goto(`${base}/parent`);
    await hydrated(page);
    await page.fill('[name="alias"]', bad);
    await aliasForm().locator("button[type=submit]").click();
    const refused = await page.locator("main").getByText(words).first().waitFor({ timeout: 15_000 }).then(() => true, () => false);
    check(`nickname "${bad}" refused with a friendly message, nothing saved`, refused && (await famA())?.alias === "North Pole Helpers");
  }

  // 6c. An admin hides it: gone from the QR page; the parent is asked to choose another.
  const fakeAdmin = String(new mongoose.Types.ObjectId());
  const hid = await reviewAlias(fakeAdmin, String(A.family._id), "rejected", "North Pole Helpers");
  check("admin Hide works on a parent-approved nickname", hid.ok && (await famA())?.aliasReview === "rejected");
  check("hidden nickname is gone from the QR page", !(await publicText()).includes("North Pole Helpers"));
  await page.goto(`${base}/parent`);
  await page.locator('[name="alias"]').waitFor({ timeout: 15_000 });
  check("parent sees 'Our team hid this nickname'", (await note()).includes("Our team hid this nickname"), await note());

  // 6d. Re-saving the SAME hidden text keeps it hidden (the review only resets when the text changes).
  await saveAlias("North Pole Helpers", true);
  const fa2 = await famA();
  check("re-saving the same hidden nickname keeps it hidden", fa2?.aliasReview === "rejected" && !(await publicText()).includes("North Pole Helpers"));

  // 6e. A DIFFERENT nickname is the parent's new approval: shown at once.
  await saveAlias("Snow Elves", true);
  const fa3 = await famA();
  check("a changed nickname is pending + parent-approved again and shown at once", fa3?.aliasReview === "pending" && fa3?.aliasParentOk === true && (await publicText()).includes("Snow Elves"));

  // 6f. Transition: a nickname saved BEFORE parents could approve (pending, no aliasParentOk) keeps the old promise:
  //     hidden until an admin approves, and the parent still reads "Waiting for a quick check by our team".
  await Family.collection.updateOne({ _id: A.family._id }, { $set: { alias: "Old Elves", aliasReview: "pending", showAliasPublicly: true }, $unset: { aliasParentOk: "" } });
  check("older pending nickname (no parent flag) is NOT on the QR page", !(await publicText()).includes("Old Elves"));
  await page.goto(`${base}/parent`);
  await page.locator('[name="alias"]').waitFor({ timeout: 15_000 });
  check("parent of an older nickname still reads 'Waiting for a quick check'", (await note()).includes("Waiting for a quick check"), await note());
  const approvedOld = await reviewAlias(fakeAdmin, String(A.family._id), "approved", "Old Elves");
  check("admin Approve shows the older nickname", approvedOld.ok && (await publicText()).includes("Old Elves"));
  await AuditLog.collection.deleteMany({ actorUserId: new mongoose.Types.ObjectId(fakeAdmin) });

  // 6g. Switched off → not shown (review untouched: same text).
  await saveAlias("Old Elves", false);
  check("nickname switched off → not shown", !(await publicText()).includes("Old Elves") && (await famA())?.aliasReview === "approved");

  // 6g2. Review fix 2026-12-10: an older nickname that today's stricter rules would refuse ("Mrs.Claus" looks like a
  //      web address) can still be switched off and on WITHOUT retyping it: the checks apply to a changed text only.
  await Family.collection.updateOne({ _id: A.family._id }, { $set: { alias: "Mrs.Claus Crew", aliasReview: "approved", showAliasPublicly: true } });
  await saveAlias("Mrs.Claus Crew", false);
  check("older nickname that fails today's rules can still be switched OFF", (await famA())?.showAliasPublicly === false && !(await publicText()).includes("Mrs.Claus"));
  await saveAlias("Mrs.Claus Crew", true);
  check("…and back on", (await famA())?.showAliasPublicly === true && (await publicText()).includes("Mrs.Claus Crew"));

  // 6h. Clearing it removes the text, the review and the parent flag.
  await saveAlias("", false);
  const fa4 = await famA();
  check("clearing the nickname removes alias, review and parent flag", !fa4?.alias && fa4?.aliasReview === undefined && fa4?.aliasParentOk === undefined);

  // 6i. Review fix: the nickname hidden in 6c is remembered (a fingerprint, not the text), so typing it again later
  //     (any capitals) stays hidden instead of going public at once.
  await saveAlias("north pole helpers", true);
  check("re-typing an earlier hidden nickname keeps it hidden", (await famA())?.aliasReview === "rejected" && !(await publicText()).toLowerCase().includes("north pole helpers"));
  check("…and the parent is asked to choose another", (await note()).includes("Our team hid this nickname"), await note());

  // 6j. Review fix: Hide can't be undone in two saves (clear, then type the same text again).
  await saveAlias("Frost Crew", true);
  check("a new nickname is shown at once", (await publicText()).includes("Frost Crew"));
  check("admin Hide", (await reviewAlias(fakeAdmin, String(A.family._id), "rejected", "Frost Crew")).ok && !(await publicText()).includes("Frost Crew"));
  await saveAlias("", false);
  const cleared = await famA();
  check("clearing a hidden nickname keeps only a fingerprint, never the text", !cleared?.alias && /^[0-9a-f]{64}$/.test(cleared?.aliasHiddenHash ?? "") && !JSON.stringify(cleared).includes("Frost"));
  await saveAlias("Frost Crew", true);
  check("clear + re-type the hidden text → still hidden, not on the QR page", (await famA())?.aliasReview === "rejected" && !(await publicText()).includes("Frost Crew"));
  await AuditLog.collection.deleteMany({ actorUserId: new mongoose.Types.ObjectId(fakeAdmin) });

  const aliasAudits = await AuditLog.find({ actorUserId: A.user._id, action: "family.alias" }).lean();
  // 11 real saves (6a, 6d, 6e, 6g, 6g2 x2, 6h, 6i, 6j x3); the 3 refused ones wrote nothing.
  check("nickname saves audited, refused ones not, and no text in the log",
    aliasAudits.length - auditsBefore === 11 && !/North Pole|Snow Elves|Old Elves|northpole|Claus|Frost|north pole/i.test(JSON.stringify(aliasAudits)), String(aliasAudits.length - auditsBefore));

  // 7. Deleting the kid deletes their votes too.
  await page.goto(`${base}/parent`);
  await hydrated(page);
  const row = page.locator("main li", { hasText: "Maya" });
  await row.locator('input[name="confirm"]').check();
  await row.locator("button", { hasText: "Delete child" }).click();
  for (let i = 0; i < 30 && (await Kid.exists({ _id: maya._id })); i++) await page.waitForTimeout(300);
  check("deleting a child deletes their votes", !(await Kid.exists({ _id: maya._id })) && (await KidVote.countDocuments({ kidId: maya._id })) === 0);

  // 8. Spanish.
  await page.goto(`${base}/es/parent`);
  await page.locator("main").getByText("Apodo familiar").waitFor({ timeout: 15_000 });
  check("Spanish parent controls", true);
  check("no browser errors", errors.length === 0, errors.slice(0, 3).join(" || "));
} catch (err) {
  report();
  console.error("CRASHED:", err);
  throw err;
} finally {
  await browser.close();
  const fams = [A.family._id, B.family._id];
  const users = [A.user._id, B.user._id];
  await KidVote.collection.deleteMany({ familyId: { $in: fams } });
  await Deed.collection.deleteMany({ familyId: { $in: fams } });
  await Kid.collection.deleteMany({ familyId: { $in: fams } });
  await AuditLog.collection.deleteMany({ actorUserId: { $in: users } });
  await Family.collection.deleteMany({ _id: { $in: fams } });
  await User.collection.deleteMany({ _id: { $in: users } });
  await mongoose.disconnect();
}
process.exit(report());
