import assert from "node:assert/strict";
import { test } from "node:test";
import { orderCheckSince, orderPeriod } from "../src/order-reminder.ts";

const at = (iso: string, freeze = "2027-12-01") => orderPeriod(new Date(iso), { freeze })?.key ?? null;

test("the order list is due on the first days of a month, for the month before (Central time)", () => {
  assert.equal(at("2027-03-01T08:00:00Z"), "2027-02");
  assert.equal(at("2027-03-01T05:00:00Z"), null, "still Feb 28 in Chicago");
  assert.equal(at("2027-03-07T08:00:00Z"), "2027-02", "catch-up");
  assert.equal(at("2027-03-08T08:00:00Z"), null);
  assert.equal(at("2028-01-01T08:00:00Z", "2028-12-01"), "2027-12", "over the new year");
});

test("prices are checked from the 21st, and again in the pay-up days before the last order", () => {
  const since = (iso: string) => orderCheckSince(new Date(iso), { freeze: "2027-12-01" })?.toISOString() ?? null;
  assert.equal(since("2027-03-21T04:00:00Z"), null, "still March 20 in Chicago");
  assert.equal(since("2027-03-21T08:00:00Z"), "2027-03-21T05:00:00.000Z");
  assert.equal(since("2027-03-31T08:00:00Z"), "2027-03-21T05:00:00.000Z");
  assert.equal(since("2027-04-01T08:00:00Z"), null);
  assert.equal(since("2027-12-03T08:00:00Z"), "2027-12-01T06:00:00.000Z");
  assert.equal(since("2027-12-04T08:00:00Z"), null);
  assert.equal(since("2027-12-22T08:00:00Z"), null, "the final order bought everything");
});

test("December: November's list on the 1st, then the final list once pay-up is over", () => {
  assert.equal(at("2027-12-01T08:00:00Z"), "2027-11");
  assert.equal(at("2027-12-03T08:00:00Z"), "2027-11");
  assert.equal(at("2027-12-04T08:00:00Z"), "2027-final");
  assert.equal(at("2027-12-10T08:00:00Z"), "2027-final");
  assert.equal(at("2027-12-12T08:00:00Z"), null);
});
