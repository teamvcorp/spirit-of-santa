// No-database tests for deed helpers H2 (src/helpers.ts + the link token in src/qr.ts). The real database run is the
// browser E2E scripts/e2e/browser-deed-helpers.ts; here we pin what must never regress:
//  1. the personal link token: stable, changes with the link version (switch off kills old links), never equal to a
//     donation-link token for the same id, URL-safe, keyed by DEED_QR_KEY;
//  2. the switch-off compare-and-set filter (double click, another family, already off → nothing matches);
//  3. which offers a switch-off cancels (only moves the state machine allows);
//  4. a junk link never reaches the database;
//  5. (review) an emailed invite and a text invite never mix: only a text invite's link goes back to the parent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

process.env.DEED_QR_KEY = randomBytes(32).toString("base64url");
const { donationToken, helperToken, isDeedToken } = await import("../src/qr.ts");
const { CANCELLABLE_ON_OFF, COUNTED_HELPER_STATUSES, helperOffFilter, isEmailedInvite, resolveHelperLink } = await import("../src/helpers.ts");
const { canMoveOffer, helperInviteInputSchema, helperEmailSchema } = await import("@repo/lib/deed-offers");

const HELPER = "a".repeat(24);
const FAMILY = "b".repeat(24);

test("helper link token: stable per (id, version), new version = new token, URL-safe", () => {
  const v1 = helperToken(HELPER, 1);
  assert.equal(v1, helperToken(HELPER, 1), "the server can rebuild the same link");
  assert.notEqual(v1, helperToken(HELPER, 2), "switch off bumps the version: the old link no longer matches");
  assert.notEqual(v1, helperToken("c".repeat(24), 1));
  assert.ok(isDeedToken(v1), "43 URL-safe characters, like every other public token");
});

test("helper link token never equals the kid donation token for the same id and version (own HMAC label)", () => {
  assert.notEqual(helperToken(HELPER, 1), donationToken(HELPER, 1));
});

test("helper link token depends on DEED_QR_KEY (a database reader can't forge one)", () => {
  const before = helperToken(HELPER, 3);
  process.env.DEED_QR_KEY = randomBytes(32).toString("base64url");
  assert.notEqual(helperToken(HELPER, 3), before);
});

/** Tiny stand-in for MongoDB matching: equality, or { $in: [...] } (what helperOffFilter uses). */
function matches(filter: Record<string, unknown>, doc: Record<string, unknown>): boolean {
  return Object.entries(filter).every(([k, cond]) => {
    if (cond && typeof cond === "object" && "$in" in cond) return (cond as { $in: unknown[] }).$in.includes(doc[k]);
    return doc[k] === cond;
  });
}

test("switch off: invited or active helper of THIS family matches; a second click (already off) or another family doesn't", () => {
  for (const status of ["invited", "active"]) assert.equal(matches(helperOffFilter(HELPER, FAMILY), { _id: HELPER, familyId: FAMILY, status }), true, status);
  assert.equal(matches(helperOffFilter(HELPER, FAMILY), { _id: HELPER, familyId: FAMILY, status: "off" }), false, "double click");
  assert.equal(matches(helperOffFilter(HELPER, "c".repeat(24)), { _id: HELPER, familyId: FAMILY, status: "active" }), false, "other family");
  assert.deepEqual([...COUNTED_HELPER_STATUSES].sort(), ["active", "invited"], "an 'off' helper never counts toward the limit");
});

test("switch off cancels only offers the state machine lets move to cancelled, and never a closed one", () => {
  assert.deepEqual([...CANCELLABLE_ON_OFF].sort(), ["approved", "pending_parent"]);
  for (const s of CANCELLABLE_ON_OFF) assert.ok(canMoveOffer(s, "cancelled"), s);
});

test("a junk helper link is refused before any database lookup", async () => {
  for (const v of ["", "short", "x".repeat(44), null, 42, "../../etc"]) assert.equal(await resolveHelperLink(v), null, String(v));
});

test("invite form: email optional (invite by text), lower-cased when given, name plain text, at least one child", () => {
  const kid = "d".repeat(24);
  const byText = helperInviteInputSchema.safeParse({ displayName: "Grandma Rose", email: "", kidIds: [kid, kid] });
  assert.ok(byText.success && byText.data.email === undefined && byText.data.kidIds.length === 1, "empty email = text invite; duplicates removed");
  const byEmail = helperInviteInputSchema.safeParse({ displayName: "Coach Sam", email: "Sam@Example.COM", kidIds: [kid] });
  assert.ok(byEmail.success && byEmail.data.email === "sam@example.com");
  assert.equal(helperInviteInputSchema.safeParse({ displayName: "Rose\nBcc: x@y.z", kidIds: [kid] }).success, false, "no line breaks in a name that goes into an email");
  assert.equal(helperInviteInputSchema.safeParse({ displayName: "Rose", kidIds: [] }).success, false, "at least one child");
  assert.equal(helperInviteInputSchema.safeParse({ displayName: "Rose", kidIds: [kid], familyId: FAMILY }).success, false, "strict: no extra fields");
  assert.equal(helperEmailSchema.safeParse("not an email").success, false);
});

test("review: only an EMAILED invite counts as proof of the address, and only a TEXT invite's link goes to the parent", () => {
  // Emailed: the token carries the address and the link is mailed, never returned (the parent can't accept for them).
  assert.equal(isEmailedInvite({ email: "rose@example.com", invitedBy: "email" }), true);
  assert.equal(isEmailedInvite({ email: "rose@example.com" }), true, "rows from before invitedBy existed were emailed");
  // Text: the parent gets the link; no address on the token, so the helper's typed address needs the news confirm email.
  assert.equal(isEmailedInvite({ invitedBy: "text" }), false);
  assert.equal(isEmailedInvite({ email: null, invitedBy: "email" }), false, "no address = nothing to email");
  assert.equal(isEmailedInvite({ email: "sam@example.com", invitedBy: "text" }), false, "a text invite never becomes 'proven'");
});
