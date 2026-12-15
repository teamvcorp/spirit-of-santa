// Address key check (owner 2026-12-15): admin Settings compares its own one-way key code with the one the family
// daily job stored. The comparison is a pure function, tested here without a database; the database write/read is a
// single updateOne/findOne in settings.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { compareAddressKeyCodes } from "../src/settings.ts";

const at = new Date("2026-12-15T08:00:00Z");

test("same code → match; different → mismatch (both codes kept for the page)", () => {
  assert.deepEqual(compareAddressKeyCodes("a1b2c3d4", { family: "a1b2c3d4", at }), { state: "match", admin: "a1b2c3d4", family: "a1b2c3d4", at });
  assert.deepEqual(compareAddressKeyCodes("a1b2c3d4", { family: "ffff0000", at }), { state: "mismatch", admin: "a1b2c3d4", family: "ffff0000", at });
});

test("no family code yet → notChecked (never a false 'match')", () => {
  assert.deepEqual(compareAddressKeyCodes("a1b2c3d4", null), { state: "notChecked", admin: "a1b2c3d4" });
  assert.deepEqual(compareAddressKeyCodes("a1b2c3d4", {}), { state: "notChecked", admin: "a1b2c3d4" });
  assert.deepEqual(compareAddressKeyCodes("a1b2c3d4", { family: "a1b2c3d4", at: null }), { state: "notChecked", admin: "a1b2c3d4" });
});

test("admin's own key broken → adminKeyBroken, whatever the family stored", () => {
  assert.deepEqual(compareAddressKeyCodes(null, { family: "a1b2c3d4", at }), { state: "adminKeyBroken" });
  assert.deepEqual(compareAddressKeyCodes(null, null), { state: "adminKeyBroken" });
});
