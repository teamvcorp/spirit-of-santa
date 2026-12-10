// No-database tests for THE family nickname rules (src/other-text.ts `aliasShown` + `publicFamilyAlias`).
// Owner decision 2026-12-09 ("yes parents approve nicknames too"): the parent's save is the approval, so a nickname is
// shown at once unless an admin HID it; the admin list is an optional spot-check. Nicknames saved BEFORE that rule
// (no aliasParentOk) were promised "Waiting for a quick check by our team", so they stay hidden until an admin approves.
// The real pages are covered by scripts/e2e/browser-family-controls.ts and browser-admin-moderation.ts; here we pin the
// rule so it can't drift back to "admin first", publish an old nickname early, or show one on unknown data.
import { test } from "node:test";
import assert from "node:assert/strict";
import { aliasShown, publicFamilyAlias, PUBLIC_ALIAS_FIELDS } from "../src/other-text.ts";
// The public module must re-export the SAME functions (existing imports use @repo/deeds/public).
import { aliasShown as aliasShownPublic, publicFamilyAlias as publicFamilyAliasPublic } from "../src/public.ts";

test("nickname: shown once the parent saves it, unless an admin hid it; unknown values fail closed", () => {
  assert.equal(aliasShown("pending", true), true, "parent saved it under the new rule: shown at once");
  assert.equal(aliasShown("approved", true), true, "an admin said 'Looks fine': still shown");
  assert.equal(aliasShown("approved", undefined), true, "an admin approved an older nickname: shown");
  assert.equal(aliasShown("rejected", true), false, "an admin hid it: never shown, whatever the flag says");
  assert.equal(aliasShown("rejected", undefined), false);
  for (const bad of [undefined, null, "", "Approved", "hidden", "PENDING"]) assert.equal(aliasShown(bad, true), false, `review ${String(bad)}`);
});

test("nickname saved BEFORE parents could approve keeps the 'our team checks first' promise", () => {
  assert.equal(aliasShown("pending", undefined), false);
  assert.equal(aliasShown("pending", null), false);
  assert.equal(aliasShown("pending", false), false);
});

test("publicFamilyAlias: needs the switch ON, a non-empty nickname AND the review rule", () => {
  const ok = { alias: "North Pole Helpers", showAliasPublicly: true, aliasReview: "pending", aliasParentOk: true };
  assert.equal(publicFamilyAlias(ok), "North Pole Helpers");
  assert.equal(publicFamilyAlias({ ...ok, showAliasPublicly: false }), undefined, "switched off");
  assert.equal(publicFamilyAlias({ ...ok, showAliasPublicly: null }), undefined, "switch missing = off");
  assert.equal(publicFamilyAlias({ ...ok, alias: "" }), undefined, "empty nickname");
  assert.equal(publicFamilyAlias({ ...ok, aliasReview: "rejected" }), undefined, "hidden by an admin");
  assert.equal(publicFamilyAlias({ ...ok, aliasParentOk: undefined }), undefined, "older nickname still waiting for our team");
  assert.equal(publicFamilyAlias({ ...ok, aliasParentOk: undefined, aliasReview: "approved" }), "North Pole Helpers");
  assert.equal(publicFamilyAlias(null), undefined);
  assert.equal(publicFamilyAlias(undefined), undefined);
});

test("every public read selects the fields the rule needs; public.ts re-exports the same functions", () => {
  assert.deepEqual(PUBLIC_ALIAS_FIELDS.split(" ").sort(), ["alias", "aliasParentOk", "aliasReview", "showAliasPublicly"]);
  assert.equal(aliasShownPublic, aliasShown);
  assert.equal(publicFamilyAliasPublic, publicFamilyAlias);
});
