// Deed helpers H5: no-database tests for the parent's data export of good-deed offers (src/data-export.ts). The real
// database run is scripts/e2e/browser-deed-privacy.ts; here we pin the privacy rule that must never regress:
// a public request whose email was NEVER confirmed never reached the parent, so the export must not hand its contents
// or the stranger's details to the parent either (it is only counted). Confirmed requests DO carry the contact details
// (the parent already sees them to decide and to reach out), and the place is the parent's to see.
import { test } from "node:test";
import assert from "node:assert/strict";
import { offerForExport, offerReachedParent, type OfferDoc } from "../src/data-export.ts";

const KID = "a".repeat(24);
const HELPER = "b".repeat(24);
const TYPE = "c".repeat(24);
const names = { kid: new Map([[KID, "Ava"]]), helper: new Map([[HELPER, "Grandma Rose"]]), deed: new Map([[TYPE, "Rake leaves"]]) };
const base: OfferDoc = { kidIds: [KID], source: "public", when: { day: "2026-12-20", part: "morning" }, where: "12 Elm St", status: "pending_parent", createdAt: new Date("2026-12-09T12:00:00Z") };
const requester = { name: "Pat", email: "pat@example.test", phoneE164: "+15552345678" };

test("an unconfirmed public request never reached the parent; helper offers always did", () => {
  assert.equal(offerReachedParent({ source: "public" }), false);
  assert.equal(offerReachedParent({ source: "public", emailConfirmedAt: null }), false);
  assert.equal(offerReachedParent({ source: "public", emailConfirmedAt: new Date() }), true);
  assert.equal(offerReachedParent({ source: "helper" }), true);
});

test("a confirmed public request carries who asked (name, email, phone), the place and the child", () => {
  const row = offerForExport({ ...base, requester, emailConfirmedAt: new Date(), deedTypeId: TYPE, suggestedTipCents: 500 }, names);
  assert.deepEqual(row.requester, { name: "Pat", email: "pat@example.test", phone: "+15552345678" });
  assert.equal(row.where, "12 Elm St");
  assert.deepEqual(row.children, ["Ava"]);
  assert.equal(row.deed, "Rake leaves");
  assert.equal(row.suggestedTipCents, 500);
  assert.equal(row.helperName, null);
});

test("belt and braces: even if an unconfirmed request is passed in, its requester is not copied", () => {
  const row = offerForExport({ ...base, requester, emailConfirmedAt: null }, names);
  assert.equal(row.requester, null);
});

test("a helper offer names the helper; a deleted helper shows no name (never a stale one)", () => {
  assert.equal(offerForExport({ ...base, source: "helper", helperId: HELPER }, names).helperName, "Grandma Rose");
  assert.equal(offerForExport({ ...base, source: "helper", helperId: "d".repeat(24) }, names).helperName, null);
  assert.equal(offerForExport({ ...base, source: "helper", helperId: HELPER, requester }, names).requester, null, "a helper offer never shows requester fields");
});

test("only the listed fields come out (no ids, no tokens)", () => {
  const row = offerForExport({ ...base, requester, emailConfirmedAt: new Date(), deedId: "e".repeat(24) }, names);
  assert.deepEqual(Object.keys(row).sort(), ["children", "closedAt", "day", "decidedAt", "deed", "deleteOn", "emailConfirmedAt", "from", "helperName", "ownWords", "partOfDay", "recordedAsDeed", "requester", "sentAt", "status", "suggestedTipCents", "where"]);
  assert.equal(row.recordedAsDeed, true);
  assert.ok(!JSON.stringify(row).includes("e".repeat(24)), "the deed id itself is not exported");
});
