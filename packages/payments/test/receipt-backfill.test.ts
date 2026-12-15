// Released gifts get their tax receipt via the FAMILY daily cron (owner 2026-12-15): admin has no Stripe key, so a
// release only sets Payment.receiptWanted and backfillWantedReceipts makes the row. No database, no Stripe: the
// database/Stripe parts are injected fakes; the filter is checked as data.
import { test } from "node:test";
import assert from "node:assert/strict";
import { backfillWantedReceipts, clearsReceiptWanted, receiptBackfillFilter } from "../src/donation-review.ts";
import { RECEIPT_FULFILMENTS, type ReceiptOutcome } from "../src/receipts.ts";

const LINK = "https://family.example/donate";

/** A fake world: outcome per PaymentIntent id, plus what was asked and cleared. */
function fakes(outcomes: Record<string, ReceiptOutcome | Error>, opts: { clock?: () => number } = {}) {
  const asked: string[] = [];
  const cleared: string[] = [];
  let limitSeen = -1;
  return {
    asked,
    cleared,
    limit: () => limitSeen,
    deps: {
      candidates: async (limit: number) => {
        limitSeen = limit;
        return Object.keys(outcomes).slice(0, limit);
      },
      ensure: async (piId: string, link: string) => {
        assert.equal(link, LINK);
        asked.push(piId);
        const o = outcomes[piId];
        if (o instanceof Error) throw o;
        return o as ReceiptOutcome;
      },
      clear: async (piId: string) => {
        cleared.push(piId);
      },
      link: () => LINK,
      ...(opts.clock ? { clock: opts.clock } : {}),
    },
  };
}

test("filter: only released, paid community gifts in a pool/general fund, not held again; operators wrapped", () => {
  const f = receiptBackfillFilter();
  assert.equal(f.receiptWanted, true);
  assert.equal(f.purpose, "donation");
  assert.equal(f.status, "succeeded");
  // Same values as written (JSON drops the symbol key: trusted() only marks the object for sanitizeFilter).
  assert.deepEqual(JSON.parse(JSON.stringify(f.needsReview)), { $ne: true });
  assert.deepEqual(JSON.parse(JSON.stringify(f.fulfilment)), { $in: [...RECEIPT_FULFILMENTS] });
  const marked = (o: object) => Object.getOwnPropertySymbols(o).length > 0;
  assert.ok(marked(f.needsReview) && marked(f.fulfilment), "every operator object is trusted()");
  // "review" (held for a check) and "kept"-style fulfilments never get a receipt.
  assert.ok(!(RECEIPT_FULFILMENTS as readonly string[]).includes("review"));
});

test("clearsReceiptWanted: done once a row exists (or can never exist); notEligible waits", () => {
  assert.equal(clearsReceiptWanted("created"), true);
  assert.equal(clearsReceiptWanted("exists"), true);
  assert.equal(clearsReceiptWanted("noAck"), true);
  assert.equal(clearsReceiptWanted("notEligible"), false);
});

test("backfill: makes the rows, clears the flag, counts each outcome; one failure doesn't stop the rest", async () => {
  const w = fakes({ pi_a: "created", pi_b: "exists", pi_c: new Error("db down"), pi_d: "noAck", pi_e: "notEligible", pi_f: "created" });
  const r = await backfillWantedReceipts({}, w.deps);
  assert.deepEqual(r, { created: 2, existed: 1, noAck: 1, waiting: 1, failed: 1, incomplete: false });
  assert.deepEqual(w.asked, ["pi_a", "pi_b", "pi_c", "pi_d", "pi_e", "pi_f"]);
  // pi_c (failed) and pi_e (not eligible any more) keep their flag: tried again tomorrow / after the next release.
  assert.deepEqual(w.cleared, ["pi_a", "pi_b", "pi_d", "pi_f"]);
});

test("backfill: bounded per run (default 20) and idempotent on a second run", async () => {
  const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`pi_${i}`, "created" as const]));
  const w = fakes(many);
  const r = await backfillWantedReceipts({}, w.deps);
  assert.equal(w.limit(), 20);
  assert.equal(r.created, 20);
  // Second run, same rows already have a receipt: ensure says "exists", nothing new is made, the flags are cleared.
  const again = fakes(Object.fromEntries(Object.keys(many).slice(0, 20).map((k) => [k, "exists" as const])));
  const r2 = await backfillWantedReceipts({}, again.deps);
  assert.equal(r2.created, 0);
  assert.equal(r2.existed, 20);
});

test("backfill: stops at the time budget (incomplete, not failed); nothing to do = no link lookup", async () => {
  let t = 0;
  const w = fakes({ pi_a: "created", pi_b: "created", pi_c: "created" }, { clock: () => (t += 400) });
  const r = await backfillWantedReceipts({ budgetMs: 1000 }, w.deps);
  assert.equal(r.incomplete, true);
  assert.equal(r.failed, 0);
  assert.ok(r.created >= 1 && r.created < 3);

  const empty = await backfillWantedReceipts({}, {
    candidates: async () => [],
    link: () => {
      throw new Error("must not be called");
    },
  });
  assert.deepEqual(empty, { created: 0, existed: 0, noAck: 0, waiting: 0, failed: 0, incomplete: false });
});
