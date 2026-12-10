// No-database test for THE public "Other" deed text rule (src/public.ts `otherTextShown`).
// Owner decision 2026-12-09: the parent's approval counts, so the text is shown unless an admin HID it; the admin
// queue is an optional spot-check. The real page is covered by scripts/e2e/browser-qr-page.ts and
// browser-admin-moderation.ts; here we pin the rule itself so it can't quietly drift back to "admin first" or start
// showing text on data with a missing/unknown review value, or text saved under the OLD "admin first" promise.
import { test } from "node:test";
import assert from "node:assert/strict";
import { otherTextShown } from "../src/public.ts";

test("'Other' deed text: shown unless an admin hid it; unknown values fail closed", () => {
  // Parent approved it (typed it, or said Yes to the offer that carried it): shown at once, no admin wait.
  assert.equal(otherTextShown("pending", true), true);
  // An admin spot-checked it and it's fine: still shown (with or without the flag).
  assert.equal(otherTextShown("approved", true), true);
  assert.equal(otherTextShown("approved", undefined), true);
  // An admin hid it: never shown again ("A good deed" instead), whatever the flag says.
  assert.equal(otherTextShown("rejected", true), false);
  assert.equal(otherTextShown("rejected", undefined), false);
  // Hand-made or old data with no review value, or a typo: never published by accident.
  assert.equal(otherTextShown(undefined, true), false);
  assert.equal(otherTextShown(null, true), false);
  assert.equal(otherTextShown("", true), false);
  assert.equal(otherTextShown("Approved", true), false);
  assert.equal(otherTextShown("hidden", true), false);
});

test("'Other' deed text saved BEFORE the parent-approval rule keeps its 'our team approves first' promise", () => {
  // Older rows have no customParentOk: the form then said "people see this text once our team approves it".
  assert.equal(otherTextShown("pending", undefined), false);
  assert.equal(otherTextShown("pending", null), false);
  assert.equal(otherTextShown("pending", false), false);
  // Once an admin approves such a text it shows like any other.
  assert.equal(otherTextShown("approved", null), true);
});
