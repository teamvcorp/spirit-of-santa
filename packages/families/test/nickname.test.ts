// No-database tests for the family nickname: the stricter text checks (src/schemas.ts `nicknameProblem`), the form
// schema (familyAliasSchema), and what one save checks and writes (src/settings.ts `changedAliasProblem`,
// `aliasUpdate`, `aliasFingerprint`).
// WHY stricter: since owner decision 2026-12-09 ("yes parents approve nicknames too") a nickname goes public on QR
// pages as soon as the parent saves it, with no human check first, so links, emails, phone-like numbers and hidden
// characters are refused on the server. Ordinary family nicknames must still pass.
// Review fixes 2026-12-10: the strict checks apply to a CHANGED text only (the on/off switch always works), and an
// admin's Hide survives "clear, then type the same text again" (aliasHiddenHash).
// The real form is covered by scripts/e2e/browser-family-controls.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { familyAliasSchema, nicknameProblem, NICKNAME_MAX } from "../src/schemas.ts";
import { aliasFingerprint as fp, aliasUpdate, changedAliasProblem } from "../src/settings.ts";

// Hidden/look-alike characters are built from their code points so the test file itself contains no invisible or
// direction-changing characters (a reviewer must be able to read every test input).
const ch = (...codes: number[]) => String.fromCodePoint(...codes);
const ZWSP = ch(0x200b); // zero-width space
const FAMILY_EMOJI = ch(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467); // joined with zero-width joiners (allowed)

test("ordinary nicknames pass", () => {
  for (const ok of ["North Pole Helpers", "St. Nick's Elves", "Los Duendes del Norte", "The 3 Reindeer", "Elves of 2026", `Jingle Crew ${ch(0x1f384)}`, `Familia Navide${ch(0xf1)}a`, `${FAMILY_EMOJI} Snow Crew`, "J. R. Elves", ""]) {
    assert.equal(nicknameProblem(ok), null, ok);
    assert.equal(familyAliasSchema.safeParse({ alias: ok, show: "on" }).success, true, ok);
  }
});

test("web and email addresses are refused (incl. look-alikes and hidden characters)", () => {
  const fullwidthDot = `gift${ch(0xff0e)}com`;
  const ideographicDot = `shop${ch(0x3002)}store`;
  for (const bad of ["visit evil.com", "www.example", "http://x", "mail me@home", fullwidthDot, `evil${ZWSP}.com`, "bit.ly/x", ideographicDot]) {
    assert.equal(nicknameProblem(bad), "aliasLink", JSON.stringify(bad));
  }
});

test("phone-number-like digit runs are refused; a year is fine", () => {
  assert.equal(nicknameProblem("Call 555 123 4567"), "aliasNumber");
  assert.equal(nicknameProblem("5-5-5-1-2-3-4"), "aliasNumber");
  // Fullwidth digits 5551234 (U+FF10 + digit).
  assert.equal(nicknameProblem(ch(...[5, 5, 5, 1, 2, 3, 4].map((d) => 0xff10 + d))), "aliasNumber", "fullwidth digits count too");
  assert.equal(nicknameProblem("Elves 123456"), null, "6 digits is still fine");
  assert.equal(nicknameProblem("Elves 1234567"), "aliasNumber");
});

test("control characters, line breaks and bidi overrides are refused", () => {
  // line feed, tab, right-to-left override, left-to-right isolate, C1 "next line"
  for (const bad of [`Snow${ch(10)}Crew`, `Snow${ch(9)}Crew`, `a${ch(0x202e)}b`, `x${ch(0x2066)}y`, `z${ch(0x85)}`]) {
    assert.equal(nicknameProblem(bad), "aliasChars", JSON.stringify(bad));
  }
});

test("the form schema checks shape and length only (strict checks run in setFamilyAlias on a CHANGED text)", () => {
  // The form re-sends the stored nickname with the on/off switch, so the schema must not refuse an older nickname that
  // today's rules would (it could never be switched off otherwise).
  assert.equal(familyAliasSchema.safeParse({ alias: "Elves 12/24/2025", show: "off" }).success, true);
  const long = familyAliasSchema.safeParse({ alias: "x".repeat(NICKNAME_MAX + 1), show: "on" });
  assert.equal(long.error?.issues[0]?.message, "tooLong");
  // Trimmed before the length check: spaces around a 40-character nickname are fine.
  assert.equal(familyAliasSchema.safeParse({ alias: `  ${"x".repeat(NICKNAME_MAX)}  `, show: "off" }).success, true);
});

test("strict checks apply to a NEW text only: an unchanged older nickname can still be switched off or on", () => {
  const older = { alias: "Elves 12/24/2025", aliasReview: "approved" }; // 8 digits: today's rules refuse it as new text
  assert.equal(changedAliasProblem("Elves 12/24/2025", older), null, "same text re-sent with the switch");
  assert.equal(changedAliasProblem("Mrs.Claus Crew", { alias: "Mrs.Claus Crew" }), null);
  assert.equal(changedAliasProblem("Elves 12/24/2026", older), "aliasNumber", "a changed text is checked");
  assert.equal(changedAliasProblem("see evil.com", null), "aliasLink", "a first nickname is checked");
  assert.equal(changedAliasProblem("", older), null, "clearing is always allowed");
});

test("save: a CHANGED nickname is pending + parent-approved (shown at once)", () => {
  const shown = { $set: { alias: "Snow Crew", showAliasPublicly: true, aliasReview: "pending", aliasParentOk: true } };
  assert.deepEqual(aliasUpdate("Snow Crew", true, { alias: "Old Crew", aliasReview: "approved" }), shown);
  assert.deepEqual(aliasUpdate("Snow Crew", true, null), shown, "first nickname");
});

test("save: the SAME text leaves the review alone (a hidden nickname stays hidden; an older one keeps waiting)", () => {
  // No aliasReview / aliasParentOk in the update: an admin's "rejected" survives a re-save, and a nickname saved before
  // parents could approve stays without the flag (its parent was told our team checks it first).
  assert.deepEqual(aliasUpdate("Snow Crew", false, { alias: "Snow Crew", aliasReview: "rejected" }), { $set: { alias: "Snow Crew", showAliasPublicly: false } });
  assert.deepEqual(aliasUpdate("Snow Crew", true, { alias: "Snow Crew", aliasReview: "pending" }), { $set: { alias: "Snow Crew", showAliasPublicly: true } }, "older pending");
});

test("save: clearing removes the text, the review AND the parent flag, and switches it off", () => {
  assert.deepEqual(aliasUpdate("", true, { alias: "Snow Crew", aliasReview: "pending" }), { $unset: { alias: 1, aliasReview: 1, aliasParentOk: 1 }, $set: { showAliasPublicly: false } });
});

test("save: clearing a HIDDEN nickname remembers its fingerprint (never the text)", () => {
  const u = aliasUpdate("", false, { alias: "Smith Family", aliasReview: "rejected" });
  assert.deepEqual(u, { $unset: { alias: 1, aliasReview: 1, aliasParentOk: 1 }, $set: { showAliasPublicly: false, aliasHiddenHash: fp("Smith Family") } });
  assert.equal(JSON.stringify(u).includes("Smith"), false);
});

test("save: clear, then type the hidden text again → still hidden (Hide can't be undone in two saves)", () => {
  const afterClear = { aliasHiddenHash: fp("Smith Family") };
  const hidden = { $set: { alias: "Smith Family", showAliasPublicly: true, aliasReview: "rejected", aliasHiddenHash: fp("Smith Family") }, $unset: { aliasParentOk: 1 } };
  assert.deepEqual(aliasUpdate("Smith Family", true, afterClear), hidden);
  // Trivial variations count as the same text: capitals, extra spaces, fullwidth look-alikes, invisible characters.
  for (const v of ["smith family", "SMITH   FAMILY", `${ch(0xff33)}mith Family`, `Smith${ZWSP} Family`]) {
    assert.equal(aliasUpdate(v, true, afterClear).$set?.aliasReview, "rejected", JSON.stringify(v));
  }
  // Changing straight from the hidden text to a variation of it (no clear) is caught too.
  assert.equal(aliasUpdate("smith family", true, { alias: "Smith Family", aliasReview: "rejected" }).$set?.aliasReview, "rejected");
});

test("save: a DIFFERENT text after a Hide is shown at once, and the hidden one stays remembered", () => {
  const u = aliasUpdate("Snow Crew", true, { alias: "Smith Family", aliasReview: "rejected" });
  assert.deepEqual(u, { $set: { alias: "Snow Crew", showAliasPublicly: true, aliasReview: "pending", aliasParentOk: true, aliasHiddenHash: fp("Smith Family") } });
  // ...so going back to the hidden text later is still caught.
  assert.equal(aliasUpdate("Smith Family", true, { alias: "Snow Crew", aliasReview: "pending", aliasHiddenHash: fp("Smith Family") }).$set?.aliasReview, "rejected");
});

test("fingerprint: normalised, one-way, 64 hex characters", () => {
  assert.match(fp("Snow Crew"), /^[0-9a-f]{64}$/);
  assert.equal(fp("Snow Crew"), fp("  snow   CREW "));
  assert.notEqual(fp("Snow Crew"), fp("Snow Crews"));
});
