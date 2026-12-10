// No-database test for which review states an admin decision may change (src/moderation.ts `reviewableFrom`, used as
// the compare-and-set filter in reviewDeedText AND reviewAlias: one rule for deed texts and family nicknames).
// Review fix 2026-12-09: the item is public both while "pending" and after "Looks fine" (approved), and Hide is the only
// safety control left, so Hide must still work after a "Looks fine". Hidden stays hidden; nothing re-approves it.
// The real admin page is covered by scripts/e2e/browser-admin-moderation.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewableFrom } from "../src/moderation.ts";

test("Hide works on a not-yet-checked item AND on one already marked 'Looks fine'", () => {
  assert.deepEqual(reviewableFrom("rejected"), ["pending", "approved"]);
});

test("'Looks fine' / Approve only from 'pending': a stale page can't re-approve a hidden item", () => {
  assert.deepEqual(reviewableFrom("approved"), ["pending"]);
  assert.equal(reviewableFrom("approved").includes("rejected" as never), false);
  assert.equal(reviewableFrom("rejected").includes("rejected" as never), false);
});
