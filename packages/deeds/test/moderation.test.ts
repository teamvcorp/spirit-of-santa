// No-database test for which review states an admin decision may change (src/moderation.ts `reviewableFrom`, used as
// the compare-and-set filter in reviewDeedText AND reviewAlias: one rule for deed texts and family nicknames).
// Review fix 2026-12-09: the item is public both while "pending" and after "Looks fine" (approved), and Hide is the only
// safety control left, so Hide must still work after a "Looks fine". Hidden stays hidden; nothing re-approves it.
// The real admin page is covered by scripts/e2e/browser-admin-moderation.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { trusted } from "@repo/db";
import { ALIAS_SEARCH_MAX, aliasListFilter, reviewableFrom } from "../src/moderation.ts";

test("Hide works on a not-yet-checked item AND on one already marked 'Looks fine'", () => {
  assert.deepEqual(reviewableFrom("rejected"), ["pending", "approved"]);
});

test("'Looks fine' / Approve only from 'pending': a stale page can't re-approve a hidden item", () => {
  assert.deepEqual(reviewableFrom("approved"), ["pending"]);
  assert.equal(reviewableFrom("approved").includes("rejected" as never), false);
  assert.equal(reviewableFrom("rejected").includes("rejected" as never), false);
});

// Review fix 2026-12-10: nickname lists. A nickname is public as soon as the parent saves it and never expires, so one
// oldest-first "pending" list would push the NEWEST public nickname past the list cap, out of Hide's reach.
test("nickname lists: 'public' = not checked, parent-approved AND switched on (nothing switched off or older)", () => {
  assert.deepEqual(aliasListFilter("public"), { aliasReview: "pending", aliasParentOk: true, showAliasPublicly: true, alias: trusted({ $exists: true }) });
});

test("nickname lists: 'waiting' = older pending ones without the parent flag (on or off), never the parent-approved", () => {
  assert.deepEqual(aliasListFilter("waiting"), { aliasReview: "pending", aliasParentOk: trusted({ $ne: true }), alias: trusted({ $exists: true }) });
});

test("nickname lists: 'checked' = marked Looks fine and switched on (Hide still reachable)", () => {
  assert.deepEqual(aliasListFilter("checked"), { aliasReview: "approved", showAliasPublicly: true, alias: trusted({ $exists: true }) });
});

test("nickname search: contains, any capitals, typed text escaped (never a pattern), capped", () => {
  const f = aliasListFilter("public", "  a.*(b  ");
  assert.deepEqual(f.alias, trusted({ $regex: "a\\.\\*\\(b", $options: "i" }));
  assert.equal(new RegExp((f.alias as { $regex: string }).$regex, "i").test("xxA.*(Bxx"), true);
  assert.equal(new RegExp((f.alias as { $regex: string }).$regex, "i").test("aaaab"), false, "not a wildcard");
  const long = aliasListFilter("checked", "x".repeat(500)).alias as { $regex: string };
  assert.equal(long.$regex.length, ALIAS_SEARCH_MAX);
  assert.deepEqual(aliasListFilter("waiting", "   ").alias, trusted({ $exists: true }), "blank search = everything");
});
