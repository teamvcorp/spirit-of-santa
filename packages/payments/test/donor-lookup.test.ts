// Donor email lookups for tax receipts (owner 2026-12-15). When the Stripe read for the donor's email failed (or Stripe
// had none), the receipt row used to be stuck for good: the donor never got their tax receipt. Now the row is marked
// (lookupNeeded) and the family daily job asks Stripe again (refillDonorDetails), capped at MAX_LOOKUP_ATTEMPTS.
//
// No database, no Stripe, no Resend: the lookup is a fake, and the "collection" is an in-memory array that runs the
// REAL filter/update objects receipts.ts builds (legacyLookupFilter, lookupClaim, lookupFill, receiptRetryPlan...)
// through a tiny MongoDB-like matcher. So these tests check the query shapes themselves, not a hand-written copy.
// The real database path is covered by the E2E (scripts/e2e/browser-community-donate.ts, section 7b).
import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_LOOKUP_ATTEMPTS } from "@repo/lib/limits";
import {
  donorFieldsForNewReceipt,
  legacyLookupFilter,
  lookupCandidateFilter,
  lookupClaim,
  lookupFill,
  lookupStoppedFilter,
  LOOKUP_FAILED,
  NO_EMAIL_FROM_STRIPE,
  receiptEmail,
  receiptRetryPlan,
  refillDonorDetails,
  type DonorDetails,
  type DonorLookup,
  type LookupRow,
  type RefillStore,
} from "../src/receipts.ts";

// ── A tiny in-memory "collection" ──────────────────────────────────────────────────────────────────────────────────

type Row = {
  id: string;
  stripePaymentIntentId: string;
  receiptNo: string;
  seasonYear: number;
  amountCents: number;
  donatedAt: Date;
  createdAt: Date;
  link?: string;
  status: "pending" | "sent" | "failed";
  attempts: number;
  email?: string | null;
  donorName?: string;
  locale: "en" | "es";
  lastError?: string;
  lookupNeeded?: boolean;
  lookupAttempts?: number;
};

type Filter = Record<string, unknown>;

/** The subset of MongoDB matching receipts.ts uses (equality, $in/$nin with null = missing, $lt/$gte, $exists). */
function matches(doc: Row, filter: Filter): boolean {
  return Object.entries(filter).every(([key, cond]) => {
    const v = (doc as Record<string, unknown>)[key === "_id" ? "id" : key];
    if (cond !== null && typeof cond === "object" && !(cond instanceof Date)) {
      return Object.entries(cond).every(([op, arg]) => {
        const has = (list: unknown[]) => list.some((a) => (a === null ? v === null || v === undefined : v === a));
        switch (op) {
          case "$in":
            return has(arg as unknown[]);
          case "$nin":
            return !has(arg as unknown[]);
          case "$lt":
            return typeof v === "number" && v < (arg as number);
          case "$gte":
            return typeof v === "number" && v >= (arg as number);
          case "$exists":
            return (v !== undefined) === arg;
          default:
            throw new Error(`operator not supported by the fake: ${op}`);
        }
      });
    }
    return v === cond;
  });
}

function apply(doc: Row, update: { $set?: object; $unset?: object; $inc?: Record<string, number> }) {
  const d = doc as Record<string, unknown>;
  Object.assign(d, update.$set ?? {});
  for (const k of Object.keys(update.$unset ?? {})) delete d[k];
  for (const [k, n] of Object.entries(update.$inc ?? {})) d[k] = ((d[k] as number | undefined) ?? 0) + n;
}

let seq = 0;
function row(p: Partial<Row> = {}): Row {
  seq++;
  return {
    id: `r${seq}`,
    stripePaymentIntentId: `pi_test${seq}`,
    receiptNo: `SOS-2026-TEST${String(seq).padStart(4, "0")}`,
    seasonYear: 2026,
    amountCents: 2500,
    donatedAt: new Date("2026-12-10T18:00:00Z"),
    createdAt: new Date(Date.UTC(2026, 11, 10, 0, seq)),
    link: "https://family.example/donate",
    status: "failed",
    attempts: 0,
    locale: "en",
    ...p,
  };
}

/** The made-row shape ensureDonationReceipt writes after a failed lookup (spread of donorFieldsForNewReceipt). */
async function madeAfterFailedLookup(p: Partial<Row> = {}): Promise<Row> {
  const warn = console.warn;
  console.warn = () => undefined; // the expected "lookup failed" warning, once per made row: keep the output readable
  const fields = await donorFieldsForNewReceipt("pi_x", async () => {
    throw new Error("Stripe down");
  }).finally(() => (console.warn = warn));
  return row({ ...fields, ...p } as Partial<Row>);
}

/** RefillStore over the array, using receipts.ts's OWN filters and updates. */
function memoryStore(rows: Row[]) {
  const calls = { claim: 0 };
  const scoped = (ids?: string[]) => (ids ? rows.filter((r) => ids.includes(r.stripePaymentIntentId)) : rows);
  const store: RefillStore = {
    async markLegacy(ids) {
      const hit = scoped(ids).filter((r) => matches(r, legacyLookupFilter()));
      hit.forEach((r) => apply(r, { $set: { lookupNeeded: true, lookupAttempts: 0 } }));
      return hit.length;
    },
    async candidates(limit, ids) {
      return scoped(ids)
        .filter((r) => matches(r, lookupCandidateFilter()))
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .slice(0, limit)
        .map((r) => ({ id: r.id, piId: r.stripePaymentIntentId, lookupAttempts: r.lookupAttempts ?? 0 }));
    },
    async claim(r: LookupRow) {
      calls.claim++;
      const c = lookupClaim(r);
      const doc = rows.find((d) => matches(d, c.filter));
      if (!doc) return false;
      apply(doc, c.update);
      return true;
    },
    async fill(r, d) {
      const f = lookupFill(r, d);
      const doc = rows.find((x) => matches(x, f.filter));
      if (!doc) return false;
      apply(doc, f.update);
      return true;
    },
    async note(r, lastError) {
      const doc = rows.find((x) => matches(x, { _id: r.id, status: "failed", lookupNeeded: true }));
      if (doc) apply(doc, { $set: { lastError } });
    },
    async countStopped(ids) {
      return scoped(ids).filter((r) => matches(r, lookupStoppedFilter())).length;
    },
  };
  return { store, calls };
}

/** "Retry failed receipts" = receiptRetryPlan's two updateMany calls (the real function adds only the audit row). */
function retry(rows: Row[]) {
  const plan = receiptRetryPlan();
  const send = rows.filter((r) => matches(r, plan.send.filter));
  send.forEach((r) => apply(r, plan.send.update));
  const lookup = rows.filter((r) => matches(r, plan.lookup.filter));
  lookup.forEach((r) => apply(r, plan.lookup.update));
  return { requeued: send.length, lookups: lookup.length };
}

/** A lookup that answers per PaymentIntent id: an email, "none" (Stripe has none) or an Error (Stripe failed). */
function fakeLookup(answers: Record<string, string | "none" | Error>) {
  const asked: string[] = [];
  const lookup: DonorLookup = async (piId) => {
    asked.push(piId);
    const a = answers[piId];
    if (a instanceof Error) throw a;
    if (a === undefined || a === "none") return { locale: "en" };
    return { email: a, donorName: "Pat Donor", locale: "es" } satisfies DonorDetails;
  };
  return { lookup, asked };
}

// ── New rows ───────────────────────────────────────────────────────────────────────────────────────────────────────

test("new row: the lookup THROWS → failed + lookupNeeded, lastError says the lookup failed", async () => {
  const f = await donorFieldsForNewReceipt("pi_1", async () => {
    throw new TypeError("fetch failed");
  });
  assert.deepEqual(f, { locale: "en", status: "failed", lookupNeeded: true, lookupAttempts: 0, lastError: LOOKUP_FAILED });
  assert.equal(LOOKUP_FAILED, "donor email lookup failed");
});

test("new row: Stripe answers WITHOUT an email → also marked for lookup, but with its own lastError", async () => {
  const f = await donorFieldsForNewReceipt("pi_1", async () => ({ locale: "es", donorName: "Ana" }));
  assert.deepEqual(f, { locale: "es", donorName: "Ana", status: "failed", lookupNeeded: true, lookupAttempts: 0, lastError: NO_EMAIL_FROM_STRIPE });
  assert.equal(NO_EMAIL_FROM_STRIPE, "no donor email from Stripe");
});

test("new row: Stripe gives the email → an ordinary row (no status: the schema default is pending), no lookup flag", async () => {
  const f = await donorFieldsForNewReceipt("pi_1", async () => ({ email: "a@b.example", locale: "en" }));
  assert.deepEqual(f, { email: "a@b.example", locale: "en" });
});

// ── Filters (as data) ──────────────────────────────────────────────────────────────────────────────────────────────

test("filters: every operator object is trusted() (sanitizeFilter); 'no email' = missing, null or empty", () => {
  const marked = (o: unknown) => typeof o === "object" && o !== null && Object.getOwnPropertySymbols(o).length > 0;
  const legacy = legacyLookupFilter();
  assert.ok(marked(legacy.email) && marked(legacy.lookupNeeded));
  assert.deepEqual(JSON.parse(JSON.stringify(legacy.email)), { $in: [null, ""] });
  assert.ok(marked(lookupCandidateFilter().lookupAttempts) && marked(lookupStoppedFilter().lookupAttempts));
  assert.deepEqual(JSON.parse(JSON.stringify(lookupCandidateFilter().lookupAttempts)), { $lt: MAX_LOOKUP_ATTEMPTS });
  const plan = receiptRetryPlan();
  assert.ok(marked(plan.send.filter.email) && marked(plan.lookup.filter.email));
  // Status "failed" in every lookup filter: lets MongoDB use the existing { status, createdAt } index.
  for (const f of [legacy, lookupCandidateFilter(), lookupStoppedFilter(), plan.lookup.filter]) assert.equal(f.status, "failed");
  // The cap is a real cap: 10 daily tries (limits.ts explains why).
  assert.equal(MAX_LOOKUP_ATTEMPTS, 10);
});

// ── The daily refill ───────────────────────────────────────────────────────────────────────────────────────────────

test("refill: Stripe answers now → email/name/locale filled, row back to pending, flags + lastError gone", async () => {
  const r = await madeAfterFailedLookup();
  const { store } = memoryStore([r]);
  const { lookup, asked } = fakeLookup({ [r.stripePaymentIntentId]: "donor@example.org" });
  const res = await refillDonorDetails({}, { store, lookup });
  assert.deepEqual(res, { fixed: 1, stillMissing: 0, gaveUp: 0, stopped: 0, marked: 0, skipped: 0, failed: 0, incomplete: false });
  assert.deepEqual(asked, [r.stripePaymentIntentId]);
  assert.equal(r.status, "pending");
  assert.equal(r.email, "donor@example.org");
  assert.equal(r.donorName, "Pat Donor");
  assert.equal(r.locale, "es");
  assert.equal(r.attempts, 0);
  for (const k of ["lastError", "lookupNeeded", "lookupAttempts"] as const) assert.equal(r[k], undefined, k);
});

test("refill: still no email → left waiting with the try counted and the right lastError", async () => {
  const down = await madeAfterFailedLookup();
  const none = await madeAfterFailedLookup();
  const { store } = memoryStore([down, none]);
  const { lookup } = fakeLookup({ [down.stripePaymentIntentId]: new Error("Stripe down"), [none.stripePaymentIntentId]: "none" });
  const res = await refillDonorDetails({}, { store, lookup });
  assert.equal(res.stillMissing, 2);
  assert.equal(res.fixed, 0);
  assert.equal(down.lookupAttempts, 1);
  assert.equal(down.lastError, LOOKUP_FAILED);
  assert.equal(none.lastError, NO_EMAIL_FROM_STRIPE);
  assert.ok(down.status === "failed" && down.lookupNeeded === true && !down.email);
});

test("refill: the attempt cap: the last try is reported (gaveUp), then the row is never asked about again", async () => {
  const r = await madeAfterFailedLookup({ lookupAttempts: MAX_LOOKUP_ATTEMPTS - 1 });
  const { store } = memoryStore([r]);
  const first = fakeLookup({});
  const res = await refillDonorDetails({}, { store, lookup: first.lookup });
  assert.equal(res.gaveUp, 1);
  assert.equal(res.stopped, 1);
  assert.equal(r.lookupAttempts, MAX_LOOKUP_ATTEMPTS);
  const second = fakeLookup({});
  const res2 = await refillDonorDetails({}, { store, lookup: second.lookup });
  assert.deepEqual(second.asked, [], "a row at the cap is not looked up");
  // Still reported every day (stopped), but not "gave up" again: loud once, then visible on the admin page.
  assert.equal(res2.gaveUp, 0);
  assert.equal(res2.stopped, 1);
});

test("refill: compare-and-set claim: a stale read loses, two runs at once never ask Stripe twice for a row", async () => {
  const a = await madeAfterFailedLookup();
  const rows = [a];
  const { store, calls } = memoryStore(rows);
  // Direct: both readers saw lookupAttempts 0; only the first claim wins.
  const [seen] = await store.candidates(10);
  assert.equal(await store.claim(seen!), true);
  assert.equal(await store.claim(seen!), false);
  assert.equal(a.lookupAttempts, 1);

  // Two whole runs at once: both read the candidates BEFORE either claims (a gate holds the first reader).
  const b = await madeAfterFailedLookup();
  rows.push(b);
  let release!: () => void;
  const bothRead = new Promise<void>((res) => (release = res));
  let readers = 0;
  const gated: RefillStore = {
    ...store,
    async candidates(limit, ids) {
      const list = await store.candidates(limit, ids);
      if (++readers === 2) release();
      await bothRead;
      return list;
    },
  };
  const { lookup, asked } = fakeLookup({ [a.stripePaymentIntentId]: "a@example.org", [b.stripePaymentIntentId]: "b@example.org" });
  const [r1, r2] = await Promise.all([refillDonorDetails({}, { store: gated, lookup }), refillDonorDetails({}, { store: gated, lookup })]);
  assert.equal(r1.fixed + r2.fixed, 2, "each row fixed once");
  assert.equal(r1.skipped + r2.skipped, 2, "the other run skipped both");
  assert.equal(asked.length, 2, "Stripe asked once per row");
  assert.ok(calls.claim >= 4);
});

test("refill: OLD stuck rows (before this fix: no flag) are picked up, once (idempotent migration)", async () => {
  // Exactly what the old code wrote: failed, no email, lastError, NO lookupNeeded/lookupAttempts.
  const old = row({ status: "failed", lastError: NO_EMAIL_FROM_STRIPE });
  const oldSend = row({ status: "failed", lastError: "no donor email", email: "" }); // the old send step's dead end
  const sendFailure = row({ status: "failed", lastError: "ResendError", email: "has@example.org", attempts: 5 });
  const sent = row({ status: "sent", email: "ok@example.org" });
  const rows = [old, oldSend, sendFailure, sent];
  const { store } = memoryStore(rows);
  const { lookup, asked } = fakeLookup({ [old.stripePaymentIntentId]: "old@example.org" });
  const res = await refillDonorDetails({}, { store, lookup });
  assert.equal(res.marked, 2, "only the two rows without an email");
  assert.deepEqual(asked, [old.stripePaymentIntentId, oldSend.stripePaymentIntentId]);
  assert.equal(old.status, "pending");
  assert.equal(old.email, "old@example.org");
  assert.equal(oldSend.lookupNeeded, true);
  assert.equal(oldSend.lookupAttempts, 1);
  assert.equal(sendFailure.lookupNeeded, undefined, "a row WITH an email is never looked up");
  const again = await refillDonorDetails({}, { store, lookup });
  assert.equal(again.marked, 0, "second run: nothing new to flag");
});

test("refill: stops at the time budget (incomplete, not failed); bounded per run (default 20), oldest first", async () => {
  let t = 0;
  const rows = await Promise.all([1, 2, 3].map(() => madeAfterFailedLookup()));
  const { store } = memoryStore(rows);
  const res = await refillDonorDetails({ budgetMs: 1000 }, { store, lookup: fakeLookup({}).lookup, clock: () => (t += 400) });
  assert.equal(res.incomplete, true);
  assert.equal(res.failed, 0);
  assert.ok(res.stillMissing >= 1 && res.stillMissing < 3);

  const many = await Promise.all(Array.from({ length: 25 }, () => madeAfterFailedLookup()));
  const m = memoryStore(many);
  const { lookup, asked } = fakeLookup({});
  await refillDonorDetails({}, { store: m.store, lookup });
  assert.equal(asked.length, 20);
  assert.deepEqual(asked, many.slice(0, 20).map((r) => r.stripePaymentIntentId), "oldest first");
});

test("refill: a database error on one row doesn't stop the others; no email or donor name is ever logged", async () => {
  const a = await madeAfterFailedLookup();
  const b = await madeAfterFailedLookup();
  const { store } = memoryStore([a, b]);
  const broken: RefillStore = {
    ...store,
    async fill(r, d) {
      if (r.id === a.id) throw new Error("db down");
      return store.fill(r, d);
    },
  };
  const logged: string[] = [];
  const keep = { warn: console.warn, error: console.error };
  console.warn = (...x: unknown[]) => void logged.push(x.join(" "));
  console.error = (...x: unknown[]) => void logged.push(x.join(" "));
  try {
    const { lookup } = fakeLookup({ [a.stripePaymentIntentId]: "secret-a@example.org", [b.stripePaymentIntentId]: new Error("Stripe down") });
    const res = await refillDonorDetails({}, { store: broken, lookup });
    assert.equal(res.failed, 1);
    assert.equal(res.stillMissing, 1);
  } finally {
    Object.assign(console, keep);
  }
  assert.ok(logged.length > 0);
  assert.ok(logged.every((l) => !l.includes("@") && !l.includes("Pat Donor")), logged.join(" | "));
});

// ── Admin retry + the send step ────────────────────────────────────────────────────────────────────────────────────

test("retry: rows with an email are re-queued; rows without one get a fresh set of tries (also old unflagged ones)", async () => {
  const capped = await madeAfterFailedLookup({ lookupAttempts: MAX_LOOKUP_ATTEMPTS });
  const old = row({ status: "failed", lastError: NO_EMAIL_FROM_STRIPE });
  const sendFailed = row({ status: "failed", email: "x@example.org", attempts: 5 });
  const pending = row({ status: "pending", email: "y@example.org", attempts: 2 });
  const rows = [capped, old, sendFailed, pending];
  const r = retry(rows);
  assert.deepEqual(r, { requeued: 1, lookups: 2 });
  assert.equal(capped.lookupAttempts, 0, "attempts reset: the next daily job tries Stripe again");
  assert.equal(capped.status, "failed", "still not sendable until the email is found");
  assert.ok(old.lookupNeeded === true && old.lookupAttempts === 0);
  assert.ok(sendFailed.status === "pending" && sendFailed.attempts === 0);
  assert.equal(pending.attempts, 2, "pending rows untouched");
  // And the next daily job does look both up again (oldest first).
  const { store } = memoryStore(rows);
  const next = fakeLookup({});
  await refillDonorDetails({}, { store, lookup: next.lookup });
  assert.deepEqual(next.asked, [capped.stripePaymentIntentId, old.stripePaymentIntentId]);
});

test("end to end (in memory): failed lookup → daily refill → the send step emails the fixed row", async () => {
  const r = await madeAfterFailedLookup({ seasonYear: 2026, donatedAt: new Date("2026-11-20T18:00:00Z") });
  const rows = [r];
  const { store } = memoryStore(rows);
  await refillDonorDetails({}, { store, lookup: fakeLookup({ [r.stripePaymentIntentId]: "donor@example.org" }).lookup });

  // The send step picks status "pending" rows with an address (sendPendingReceipts) and sends receiptEmail(row).
  const sent: { to: string; template: string; key?: string; receiptNo: string; donorName: string }[] = [];
  const fakeSend = async (m: ReturnType<typeof receiptEmail>) => void sent.push({ to: m.to, template: m.template, key: m.idempotencyKey, receiptNo: m.values.receiptNo, donorName: m.values.donorName });
  const issuer = { legalName: "Test Charity", ein: "12-3456789", address: "" };
  for (const x of rows.filter((d) => d.status === "pending" && d.email)) await fakeSend(receiptEmail({ ...x, email: x.email! }, issuer));
  assert.deepEqual(sent, [{ to: "donor@example.org", template: "donationReceipt", key: `receipt/${r.receiptNo}`, receiptNo: r.receiptNo, donorName: "Pat Donor" }]);
  const msg = receiptEmail({ ...r, email: r.email! }, issuer);
  assert.equal(msg.locale, "es", "the donor's language from Stripe");
  assert.equal(msg.values.orgAddress, "-");
  assert.equal(msg.values.christmas, "none");
});
