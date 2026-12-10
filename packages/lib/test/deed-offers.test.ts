// No-database tests for the good-deed offer rules (src/deed-offers.ts): the state machine, dates, and input checks.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addDaysIso,
  canMoveOffer,
  DEED_OFFER_STATUSES,
  helperOfferInputSchema,
  isOpenOfferStatus,
  OFFER_MOVES,
  offerExpiresAt,
  offerPurgeAt,
  OPEN_OFFER_STATUSES,
  publicAsksOn,
  publicRequestInputSchema,
  requestConfirmCutoff,
  suggestedPreset,
  whenProblem,
} from "../src/deed-offers.ts";
import { DEED_OFFER_PURGE_DAYS, TIP_PRESETS_CENTS } from "../src/limits.ts";
import { startOfDayInZone } from "../src/season.ts";

const KID = "a".repeat(24);
const DAY = 86_400_000;

test("state machine: only the planned moves; closed statuses never move again", () => {
  assert.ok(canMoveOffer("unconfirmed", "pending_parent"));
  assert.ok(canMoveOffer("pending_parent", "approved"));
  assert.ok(canMoveOffer("pending_parent", "declined"));
  assert.ok(canMoveOffer("approved", "done"));
  // A request whose email was never confirmed can't skip the confirm step, and nobody can approve twice.
  assert.equal(canMoveOffer("unconfirmed", "approved"), false);
  assert.equal(canMoveOffer("approved", "approved"), false);
  assert.equal(canMoveOffer("declined", "approved"), false); // double decide: No then Yes
  assert.equal(canMoveOffer("pending_parent", "done"), false); // must be approved before a deed is linked
  for (const s of ["declined", "done", "expired", "cancelled"] as const) assert.deepEqual(OFFER_MOVES[s], [], s);
  // Every open status can expire; the open list matches the statuses that have moves.
  for (const s of OPEN_OFFER_STATUSES) assert.ok(canMoveOffer(s, "expired"), s);
  assert.deepEqual(DEED_OFFER_STATUSES.filter((s) => OFFER_MOVES[s].length > 0), [...OPEN_OFFER_STATUSES]);
  assert.ok(isOpenOfferStatus("approved"));
  assert.equal(isOpenOfferStatus("done"), false);
});

test("dates: allowed days, expiry 30 days after the day (capped at the season close), purge 90 days after closing", () => {
  assert.equal(addDaysIso("2026-12-30", 3), "2027-01-02");
  assert.equal(addDaysIso("2026-02-30", 1), null);
  assert.equal(whenProblem("2026-12-08", "2026-12-09", "2026-12-26"), "past");
  assert.equal(whenProblem("2026-12-26", "2026-12-09", "2026-12-26"), "afterClose");
  assert.equal(whenProblem("2026-12-09", "2026-12-09", "2026-12-26"), null); // today is fine
  assert.equal(whenProblem("2027-04-01", "2027-01-05", "2027-12-26"), "tooFar"); // > 60 days ahead
  // Early in the year: 30 days after the END of the proposed day.
  assert.equal(offerExpiresAt("2027-03-01", "2027-12-26").getTime(), startOfDayInZone("2027-04-01").getTime());
  // In December the season close comes first.
  assert.equal(offerExpiresAt("2026-12-20", "2026-12-26").getTime(), startOfDayInZone("2026-12-26").getTime());
  const closed = new Date(Date.UTC(2026, 11, 9, 12));
  assert.equal(offerPurgeAt(closed).getTime() - closed.getTime(), DEED_OFFER_PURGE_DAYS * DAY);
  assert.equal(closed.getTime() - requestConfirmCutoff(closed).getTime(), 48 * 3_600_000);
});

const details = { deed: { other: "Help carry groceries" }, when: { day: "2026-12-12", part: "morning" }, where: "Front porch of the community center" };

test("helper input: kids required + de-duplicated, tips only from the presets, unknown fields refused", () => {
  const ok = helperOfferInputSchema.parse({ ...details, kidIds: [KID, KID], suggestedTipCents: 500 });
  assert.deepEqual(ok.kidIds, [KID]);
  assert.equal(helperOfferInputSchema.safeParse({ ...details, kidIds: [] }).success, false);
  assert.equal(helperOfferInputSchema.safeParse({ ...details, kidIds: [KID], suggestedTipCents: 777 }).success, false);
  assert.equal(helperOfferInputSchema.safeParse({ ...details, kidIds: [KID], status: "approved" }).success, false); // strict
  assert.equal(helperOfferInputSchema.safeParse({ ...details, kidIds: [KID], where: "line one\nline two" }).success, false);
  assert.equal(helperOfferInputSchema.safeParse({ ...details, kidIds: [KID], where: "x".repeat(121) }).success, false);
  assert.equal(helperOfferInputSchema.safeParse({ ...details, kidIds: [KID], when: { day: "2026-02-30", part: "morning" } }).success, false);
  assert.equal(helperOfferInputSchema.safeParse({ ...details, kidIds: [KID], deed: { deedTypeId: KID, other: "both" } }).success, false);
});

test("public input: name + email required (email lower-cased), phone optional US only, the tick is required", () => {
  const base = { ...details, requester: { name: "Pat Neighbor", email: "Pat@Example.COM" }, agree: true, adult: true };
  const ok = publicRequestInputSchema.parse(base);
  assert.equal(ok.requester.email, "pat@example.com");
  assert.equal(ok.requester.phone, undefined);
  assert.equal(publicRequestInputSchema.parse({ ...base, requester: { ...base.requester, phone: "(555) 234-5678" } }).requester.phone, "+15552345678");
  assert.equal(publicRequestInputSchema.safeParse({ ...base, requester: { ...base.requester, phone: "12345" } }).success, false);
  assert.equal(publicRequestInputSchema.safeParse({ ...base, agree: false }).success, false);
  // H3: the "I'm 18 or older" tick is required; the news box is optional and never a condition.
  assert.equal(publicRequestInputSchema.safeParse({ ...base, adult: undefined }).success, false);
  assert.equal(publicRequestInputSchema.parse({ ...base, news: false }).news, false);
  assert.equal(publicRequestInputSchema.parse(base).news, undefined);
  assert.equal(publicRequestInputSchema.safeParse({ ...base, requester: { name: "Pat" } }).success, false);
  // The child comes from the link, never from the form.
  assert.equal(publicRequestInputSchema.safeParse({ ...base, kidIds: [KID] }).success, false);
});

test("text fields refuse invisible / direction-flipping characters but keep accents and emoji (review H1)", () => {
  const withWhere = (where: string) => helperOfferInputSchema.safeParse({ ...details, kidIds: [KID], where }).success;
  // Bidi override (U+202E), isolate (U+2066), C1 control (U+0085 = "next line"), DEL.
  for (const bad of ["Elm St ‮evil", "Park ⁦x⁩", "a\u0085b", "a\u007Fb"]) assert.equal(withWhere(bad), false, JSON.stringify(bad));
  for (const good of ["Parque Señora Núñez", "Library 📚 front steps", "Café on 5th"]) assert.equal(withWhere(good), true, good);
  const name = (n: string) => publicRequestInputSchema.safeParse({ ...details, requester: { name: n, email: "p@example.com" }, agree: true, adult: true }).success;
  assert.equal(name("Pat‮"), false);
  assert.equal(name("José"), true);
});

test("H4 sharing: publicAsks is ON unless the parent explicitly switched it off (old kids without the field = on)", () => {
  assert.equal(publicAsksOn({ publicAsks: true }), true);
  assert.equal(publicAsksOn({}), true, "a child saved before the field existed");
  assert.equal(publicAsksOn({ publicAsks: null }), true);
  assert.equal(publicAsksOn({ publicAsks: false }), false);
  assert.equal(publicAsksOn(null), false, "no child = nothing to ask");
});

test("H4 suggested tip: only a current preset is pre-selected; anything else = no suggestion", () => {
  for (const p of TIP_PRESETS_CENTS) assert.equal(suggestedPreset(p), p);
  for (const bad of [undefined, null, 0, 1, 123, -500, "500", Number.NaN]) assert.equal(suggestedPreset(bad), undefined, String(bad));
});
