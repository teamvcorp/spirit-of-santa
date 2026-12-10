// No-database tests for the family nickname: the stricter text checks (src/schemas.ts `nicknameProblem` +
// familyAliasSchema) and what one save writes (src/settings.ts `aliasUpdate`).
// WHY stricter: since owner decision 2026-12-09 ("yes parents approve nicknames too") a nickname goes public on QR
// pages as soon as the parent saves it, with no human check first, so links, emails, phone-like numbers and hidden
// characters are refused on the server. Ordinary family nicknames must still pass.
// The real form is covered by scripts/e2e/browser-family-controls.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { familyAliasSchema, nicknameProblem, NICKNAME_MAX } from "../src/schemas.ts";
import { aliasUpdate } from "../src/settings.ts";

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

test("the schema reports the problem as the field's error code (shown as a friendly message)", () => {
  const r = familyAliasSchema.safeParse({ alias: "see evil.com", show: "on" });
  assert.equal(r.success, false);
  assert.equal(r.error?.issues[0]?.message, "aliasLink");
  const long = familyAliasSchema.safeParse({ alias: "x".repeat(NICKNAME_MAX + 1), show: "on" });
  assert.equal(long.error?.issues[0]?.message, "tooLong");
  // Trimmed before the length check: spaces around a 40-character nickname are fine.
  assert.equal(familyAliasSchema.safeParse({ alias: `  ${"x".repeat(NICKNAME_MAX)}  `, show: "off" }).success, true);
});

test("save: a CHANGED nickname is pending + parent-approved (shown at once)", () => {
  assert.deepEqual(aliasUpdate("Snow Crew", true, true), { $set: { alias: "Snow Crew", showAliasPublicly: true, aliasReview: "pending", aliasParentOk: true } });
});

test("save: the SAME text leaves the review alone (a hidden nickname stays hidden; an older one keeps waiting)", () => {
  // No aliasReview / aliasParentOk in the update: an admin's "rejected" survives a re-save, and a nickname saved before
  // parents could approve stays without the flag (its parent was told our team checks it first).
  assert.deepEqual(aliasUpdate("Snow Crew", false, false), { $set: { alias: "Snow Crew", showAliasPublicly: false } });
});

test("save: clearing the nickname removes the text, the review AND the parent flag, and switches it off", () => {
  assert.deepEqual(aliasUpdate("", true, true), { $unset: { alias: 1, aliasReview: 1, aliasParentOk: 1 }, $set: { showAliasPublicly: false } });
});
