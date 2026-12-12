// Owner 2026-12-12: "whole program" = general (unrestricted), "near me" = ZIP pool; store gifts + legacy stay all-kids.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkDesignation, designationFor } from "../src/donations.ts";

test("designationFor: the server decides from the ZIP choice and store mode", () => {
  assert.equal(designationFor(null, false), "general"); // public "whole program"
  assert.equal(designationFor("50588", false), "zip"); // public "kids near me"
  assert.equal(designationFor(null, true), "allKids"); // a store's gift: to kids, as before (never general)
  assert.equal(designationFor("50588", true), "zip");
});

test("checkDesignation: legacy gifts (before 2026-12-12) keep their all-kids / ZIP promise", () => {
  assert.deepEqual(checkDesignation({ storeGift: false, hasPoolLabel: false }), { designation: "allKids", problem: null });
  assert.deepEqual(checkDesignation({ zip: "50588", storeGift: false, hasPoolLabel: false }), { designation: "zip", problem: null });
});

test("checkDesignation: a label that disagrees with the gift is flagged, never trusted", () => {
  assert.deepEqual(checkDesignation({ designation: "general", storeGift: false, hasPoolLabel: true }), { designation: "general", problem: null });
  assert.equal(checkDesignation({ designation: "general", storeGift: true, hasPoolLabel: true }).problem, "designation_mismatch"); // store gift turned general
  assert.equal(checkDesignation({ designation: "general", zip: "50588", storeGift: false, hasPoolLabel: true }).problem, "designation_mismatch");
  assert.equal(checkDesignation({ designation: "allKids", storeGift: false, hasPoolLabel: true }).problem, "designation_mismatch"); // public gift claiming the split
  assert.equal(checkDesignation({ designation: "zip", storeGift: false, hasPoolLabel: true }).problem, "designation_mismatch"); // zip label, no zip
  assert.equal(checkDesignation({ storeGift: false, hasPoolLabel: true }).problem, "designation_missing");
});
