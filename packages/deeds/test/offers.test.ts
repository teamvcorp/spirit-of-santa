// No-database tests for the offer engine's safety rules (src/offers.ts). The real database run is the E2E script
// scripts/e2e/deed-offers.ts; here we pin the two things that must never regress:
//  1. the parent's compare-and-set filter (double decide, another family, wrong status, expired → nothing matches);
//  2. the kid board never carries the place or a stranger's contact details.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decideOfferFilter, KID_BOARD_FIELDS, linkOfferFilter, toKidBoardRow } from "../src/offers.ts";
import { deedFieldsFromOffer } from "../src/deeds.ts";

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

// ── H4: finishing a deed from an offer ──────────────────────────────────────────────────────────────────────────────
const KID = "d".repeat(24);
const OTHER_KID = "e".repeat(24);
const approvedOffer = () => ({ _id: OFFER, familyId: FAMILY, kidIds: KID, status: "approved", expiresAt: new Date(NOW.getTime() + 86_400_000) });

test("H4 link offer → deed: one deed at most (the second attempt finds nothing), own family + this child + not expired", () => {
  const doc: Record<string, unknown> = approvedOffer();
  assert.equal(matches(linkOfferFilter(OFFER, FAMILY, KID, NOW), doc), true);
  doc.status = "done"; // the first record's $set
  assert.equal(matches(linkOfferFilter(OFFER, FAMILY, KID, NOW), doc), false, "a second tab / double click must not link it again");
  assert.equal(matches(linkOfferFilter(OFFER, OTHER_FAMILY, KID, NOW), approvedOffer()), false, "another family");
  assert.equal(matches(linkOfferFilter(OFFER, FAMILY, OTHER_KID, NOW), approvedOffer()), false, "a child the offer doesn't name");
  for (const status of ["unconfirmed", "pending_parent", "declined", "expired", "cancelled"]) {
    assert.equal(matches(linkOfferFilter(OFFER, FAMILY, KID, NOW), { ...approvedOffer(), status }), false, status);
  }
  assert.equal(matches(linkOfferFilter(OFFER, FAMILY, KID, NOW), { ...approvedOffer(), expiresAt: NOW }), false, "expired at this instant");
});

test("H4 deed fields from an offer: catalog type or 'Other' text (shown, admin spot-check optional), preset tip only, never the place or contacts", () => {
  const TYPE = "f".repeat(24);
  assert.deepEqual(deedFieldsFromOffer({ _id: OFFER, deedTypeId: TYPE, suggestedTipCents: 500 }), { offerId: OFFER, suggestedTipCents: 500, deedTypeId: TYPE });
  // "Other" text was typed by a helper or a stranger and the parent said Yes to it: "pending" like a parent's own
  // "Other" text = shown publicly at once (otherTextShown), still listed for the optional admin spot-check.
  // customParentOk marks it as saved under that rule (older rows without it keep the old "admin first" promise).
  assert.deepEqual(deedFieldsFromOffer({ _id: OFFER, customText: "  Rake leaves  " }), { offerId: OFFER, customDescription: "Rake leaves", customReview: "pending", customParentOk: true });
  assert.equal(deedFieldsFromOffer({ _id: OFFER, suggestedTipCents: 123, deedTypeId: TYPE })?.suggestedTipCents, undefined, "not a preset any more → no suggestion");
  assert.equal(deedFieldsFromOffer({ _id: OFFER, customText: "   " }), null, "an offer that describes nothing is refused");
  const withExtras = { _id: OFFER, deedTypeId: TYPE, where: "SECRET PLACE", requester: { name: "Pat", email: "p@example.com" } } as Parameters<typeof deedFieldsFromOffer>[0];
  const out = JSON.stringify(deedFieldsFromOffer(withExtras));
  assert.ok(!out.includes("SECRET") && !out.includes("Pat") && !out.includes("example.com"), out);
});

// H5 privacy: which helpers the daily job may delete. Only switched-off ones, and only FAMILY_HELPER_PURGE_DAYS after
// the switch-off (a helper switched back on has no offAt, so it can never match).
test("helper purge filter: status off + switched off at least FAMILY_HELPER_PURGE_DAYS ago", async () => {
  const { offHelperPurgeFilter } = await import("../src/offers.ts");
  const { FAMILY_HELPER_PURGE_DAYS } = await import("@repo/lib/limits");
  const f = offHelperPurgeFilter(NOW) as unknown as { status: string; offAt: { $lte: Date } };
  assert.equal(f.status, "off");
  assert.equal(f.offAt.$lte.getTime(), NOW.getTime() - FAMILY_HELPER_PURGE_DAYS * 24 * 60 * 60 * 1000);
  assert.equal(FAMILY_HELPER_PURGE_DAYS, 90, "the Privacy Policy shows this number (ICU value): change both together");
});
