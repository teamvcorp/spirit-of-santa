// No-database tests for deed helpers H3 (src/requests.ts + the confirm link's lifetime). The real database run is the
// browser E2E scripts/e2e/browser-deed-requests.ts; here we pin what must never regress:
//  1. the form → engine mapping: the result parses with the H1 schema (both ticks required, news optional, the phone
//     made E.164, "Other" text vs a catalog deed, no tip = no field);
//  2. NO ENUMERATION: a hit daily cap answers exactly like a success; fixable errors are still shown;
//  3. the confirm link lives exactly as long as confirmRequestEmail accepts a request (one constant);
//  4. a junk confirm token never reaches the database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

process.env.DEED_QR_KEY = randomBytes(32).toString("base64url");
const { confirmDeedRequest, publicRequestFromForm, visibleOutcome } = await import("../src/requests.ts");
const { publicRequestInputSchema, requestConfirmCutoff } = await import("@repo/lib/deed-offers");
const { DEED_REQUEST_CONFIRM_HOURS } = await import("@repo/lib/limits");
const { TOKEN_TTL_MS } = await import("@repo/auth/tokens");

const form = {
  choice: "other",
  other: "Rake the leaves",
  day: "2026-12-12",
  part: "morning",
  where: "Elm Park playground",
  tip: "",
  name: "Pat Neighbor",
  email: "  Pat@Example.COM ",
  phone: "",
  agree: true,
  adult: true,
  news: true,
  locale: "es",
};

test("form → engine input: parses with the H1 schema; ticks required; news optional; phone to E.164", () => {
  const ok = publicRequestInputSchema.parse(publicRequestFromForm(form));
  assert.deepEqual(ok.deed, { other: "Rake the leaves" });
  assert.equal(ok.requester.email, "pat@example.com");
  assert.equal(ok.requester.phone, undefined, "an empty phone is simply left out");
  assert.equal(ok.suggestedTipCents, undefined, "no tip chosen = no field (tips are never required)");
  assert.equal(ok.news, true);
  assert.equal(ok.locale, "es");
  const withMore = publicRequestInputSchema.parse(publicRequestFromForm({ ...form, choice: "a".repeat(24), phone: "(555) 234-5678", tip: "500", news: false }));
  assert.deepEqual(withMore.deed, { deedTypeId: "a".repeat(24) });
  assert.equal(withMore.requester.phone, "+15552345678");
  assert.equal(withMore.suggestedTipCents, 500);
  assert.equal(withMore.news, false, "unticked news still makes a request");
  assert.equal(publicRequestInputSchema.safeParse(publicRequestFromForm({ ...form, agree: false })).success, false);
  assert.equal(publicRequestInputSchema.safeParse(publicRequestFromForm({ ...form, adult: false })).success, false);
  assert.equal(publicRequestInputSchema.safeParse(publicRequestFromForm({ ...form, tip: "700" })).success, false, "only preset tips");
  assert.equal(publicRequestFromForm({ ...form, locale: "fr" }).locale, "en");
});

test("no enumeration: a hit daily cap looks exactly like success; fixable errors are shown", () => {
  const sent = visibleOutcome({ ok: true, offerId: "x", email: "a@b.c", locale: "en" });
  assert.deepEqual(sent, { ok: true });
  assert.deepEqual(visibleOutcome({ ok: false, error: "dailyLimit" }), sent);
  assert.deepEqual(visibleOutcome({ ok: false, error: "past" }), { ok: false, error: "past" });
  assert.deepEqual(visibleOutcome({ ok: false, error: "invalid" }), { ok: false, error: "invalid" });
});

test("the confirm link lives exactly as long as a request can be confirmed (48 h)", () => {
  assert.equal(TOKEN_TTL_MS.deed_request_confirm, DEED_REQUEST_CONFIRM_HOURS * 3_600_000);
  const now = new Date("2026-12-09T12:00:00Z");
  assert.equal(now.getTime() - requestConfirmCutoff(now).getTime(), TOKEN_TTL_MS.deed_request_confirm);
});

test("a junk confirm token is refused before any database work", async () => {
  for (const junk of [undefined, null, 42, "", "x".repeat(101), { $ne: null }]) assert.deepEqual(await confirmDeedRequest(junk), { ok: false });
});
