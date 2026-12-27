// safeNext = where the parent PIN page may send the parent back to (?next=). An allow-list: a wrong entry either breaks
// a page (the parent lands on /parent instead: the 2026-12-21 regression where a line break inside the pattern dropped
// /parent/delete-account) or opens a redirect to another site. So EVERY allowed path is listed here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { safeNext } from "../lib/safe-next.ts";

const ID = "6b29e09245da2dc7d7506438";
const ID2 = "6b29e09245da2dc7d7506439";

const ALLOWED = [
  "/parent",
  "/parent/kids/new",
  `/parent/kids/${ID}`,
  "/parent/register",
  "/parent/payup",
  "/parent/address",
  "/parent/notifications",
  "/parent/helpers",
  "/parent/reminders",
  "/parent/browser",
  "/parent/delete-account",
  "/parent/our-data",
  "/parent/bonus",
  `/parent/bonus?kid=${ID}`,
  `/kids/${ID}`,
  `/kids/${ID}/deed`,
  `/kids/${ID}/wishlist/${ID2}/remove`,
  `/kids/${ID}/surprise`,
  `/kids/${ID}/surprise/${ID2}`,
];

test("every allowed next path is accepted as-is", () => {
  for (const p of ALLOWED) assert.equal(safeNext(p), p, p);
});

test("a trailing newline, other sites and look-alikes are refused", () => {
  const refused = [
    ...ALLOWED.map((p) => `${p}\n`),
    ...ALLOWED.map((p) => `${p}\r\n`),
    "\n/parent/delete-account",
    "https://evil.example/parent",
    "//evil.example/parent",
    "/\\evil.example",
    "/parent/../admin",
    "/parent/delete-accountX",
    "/parent/remindersx",
    "/parent/kids/NOTANID",
    `/parent/kids/${ID.toUpperCase()}`,
    `/parent/bonus?kid=${ID}&x=1`,
    `/kids/${ID}/deed/extra`,
    "/es/parent",
    "parent",
    "",
    "/" + "a".repeat(130),
  ];
  for (const p of refused) assert.equal(safeNext(p), null, JSON.stringify(p));
  for (const p of [null, undefined, 42, {}, ["/parent"]]) assert.equal(safeNext(p), null);
});
