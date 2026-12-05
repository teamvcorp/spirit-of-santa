// Snap a Gift S1: partnerStoreFilter() is the ONE "not the house store" rule. No database needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { partnerStoreFilter } from "../src/house-store.ts";

/** What the database receives (JSON drops trusted()'s hidden Symbol marker, exactly like the BSON encoder). */
const wire = (v: unknown) => JSON.parse(JSON.stringify(v)) as unknown;

test("partnerStoreFilter: 'kind is NOT platform' (so old stores without a kind still count as partners)", () => {
  assert.deepEqual(wire(partnerStoreFilter()), { kind: { $ne: "platform" } });
});

test("partnerStoreFilter survives sanitizeFilter (trusted), so the $ne is really applied, not compared literally", () => {
  // Without trusted(), Mongoose's global sanitizeFilter would turn { $ne: "platform" } into { $eq: { $ne: ... } }
  // and the filter would match NOTHING: every partner query would silently go empty.
  const filter = mongoose.sanitizeFilter({ status: "approved", ...partnerStoreFilter() }) as Record<string, unknown>;
  assert.deepEqual(wire(filter.kind), { $ne: "platform" });
  // An UNtrusted operator object is wrapped: proves the check above means something.
  const untrusted = mongoose.sanitizeFilter({ kind: { $ne: "platform" } }) as Record<string, unknown>;
  assert.deepEqual(untrusted.kind, { $eq: { $ne: "platform" } });
});

test("partnerStoreFilter returns a fresh object each call (callers may add to it)", () => {
  const a = partnerStoreFilter();
  const b = partnerStoreFilter();
  assert.notEqual(a, b);
  assert.notEqual(a.kind, b.kind);
});
