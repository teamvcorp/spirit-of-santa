// No-database tests for the offer engine's safety rules (src/offers.ts). The real database run is the E2E script
// scripts/e2e/deed-offers.ts; here we pin the two things that must never regress:
//  1. the parent's compare-and-set filter (double decide, another family, wrong status, expired → nothing matches);
//  2. the kid board never carries the place or a stranger's contact details.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decideOfferFilter, KID_BOARD_FIELDS, toKidBoardRow } from "../src/offers.ts";

const OFFER = "a".repeat(24);
const FAMILY = "b".repeat(24);
const OTHER_FAMILY = "c".repeat(24);
const NOW = new Date(Date.UTC(2026, 11, 9, 12));

/**
 * A tiny stand-in for MongoDB's filter matching, enough for decideOfferFilter: equality, or { $gt: Date }.
 * It lets the test "apply" an update twice, as two clicks would.
 */
function matches(filter: Record<string, unknown>, doc: Record<string, unknown>): boolean {
  return Object.entries(filter).every(([k, cond]) => {
    if (cond && typeof cond === "object" && "$gt" in cond) return (doc[k] as Date).getTime() > ((cond as { $gt: Date }).$gt).getTime();
    return doc[k] === cond;
  });
}

const freshOffer = () => ({ _id: OFFER, familyId: FAMILY, status: "pending_parent", expiresAt: new Date(NOW.getTime() + 86_400_000) });

test("parent decide: the first answer wins; a double click finds nothing (compare-and-set)", () => {
  const doc: Record<string, unknown> = freshOffer();
  const filter = decideOfferFilter(OFFER, FAMILY, NOW);
  assert.equal(matches(filter, doc), true);
  doc.status = "approved"; // the first click's $set
  assert.equal(matches(decideOfferFilter(OFFER, FAMILY, NOW), doc), false, "second Yes (or a No after Yes) must not match");
});

test("parent decide: another family's offer, a wrong status, or an expired offer never matches", () => {
  assert.equal(matches(decideOfferFilter(OFFER, OTHER_FAMILY, NOW), freshOffer()), false, "wrong family");
  for (const status of ["unconfirmed", "approved", "declined", "done", "expired", "cancelled"]) {
    assert.equal(matches(decideOfferFilter(OFFER, FAMILY, NOW), { ...freshOffer(), status }), false, status);
  }
  assert.equal(matches(decideOfferFilter(OFFER, FAMILY, NOW), { ...freshOffer(), expiresAt: NOW }), false, "expired at this instant");
  // The filter always names the family and the old status (a future edit dropping either fails here).
  const f = decideOfferFilter(OFFER, FAMILY, NOW);
  assert.equal(f.familyId, FAMILY);
  assert.equal(f.status, "pending_parent");
});

test("kid board: the read never asks for the place or the requester, and a row never carries them", () => {
  const fields = KID_BOARD_FIELDS.split(" ");
  for (const banned of ["where", "+where", "requester", "+requester", "requester.email"]) assert.equal(fields.includes(banned), false, banned);
  // Even when handed a FULL document (as if select:false were removed one day), only allowed fields come out.
  const full = {
    _id: OFFER,
    source: "public" as const,
    customText: "Rake leaves",
    when: { day: "2026-12-12", part: "afternoon" as const },
    where: "12 Elm Street, back gate",
    requester: { name: "Pat Stranger", email: "pat@example.com", phoneE164: "+15552345678" },
    familyId: FAMILY,
  };
  const row = toKidBoardRow(full, new Map(), new Map());
  assert.deepEqual(Object.keys(row).sort(), ["deed", "from", "id", "when"]);
  assert.deepEqual(row.from, { kind: "neighbor" }, "a public requester is 'a neighbor', never their name");
  const text = JSON.stringify(row);
  for (const secret of ["Elm Street", "Pat", "pat@example.com", "5552345678"]) assert.equal(text.includes(secret), false, secret);
});

test("kid board: a helper shows by the name the parent typed; a catalog deed by its title", () => {
  const helperId = "d".repeat(24);
  const typeId = "e".repeat(24);
  const row = toKidBoardRow(
    { _id: OFFER, source: "helper", helperId, deedTypeId: typeId, when: { day: "2026-12-12", part: "any" } },
    new Map([[typeId, "Walk the dog"]]),
    new Map([[helperId, "Grandma Rose"]]),
  );
  assert.deepEqual(row, { id: OFFER, deed: "Walk the dog", from: { kind: "helper", name: "Grandma Rose" }, when: { day: "2026-12-12", part: "any" } });
  // A helper the family no longer has (erased) falls back to "a neighbor", never an id.
  const gone = toKidBoardRow({ _id: OFFER, source: "helper", helperId, customText: "Sweep", when: { day: "2026-12-12", part: "any" } }, new Map(), new Map());
  assert.deepEqual(gone.from, { kind: "neighbor" });
});
