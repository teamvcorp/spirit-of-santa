// No-database test for which review states an admin decision on an "Other" deed text may change
// (src/moderation.ts `deedTextReviewableFrom`, used as the compare-and-set filter in reviewDeedText).
// Review fix 2026-12-09: the text is public both while "pending" and after "Looks fine" (approved), and Hide is the only
// safety control left, so Hide must still work after a "Looks fine". Hidden stays hidden; nothing re-approves it.
// The real admin page is covered by scripts/e2e/browser-admin-moderation.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { deedTextReviewableFrom } from "../src/moderation.ts";

test("Hide works on a not-yet-checked text AND on one already marked 'Looks fine'", () => {
  assert.deepEqual(deedTextReviewableFrom("rejected"), ["pending", "approved"]);
});

test("'Looks fine' / Approve only from 'pending': a stale page can't re-approve a hidden text", () => {
  assert.deepEqual(deedTextReviewableFrom("approved"), ["pending"]);
  assert.equal(deedTextReviewableFrom("approved").includes("rejected" as never), false);
  assert.equal(deedTextReviewableFrom("rejected").includes("rejected" as never), false);
});
