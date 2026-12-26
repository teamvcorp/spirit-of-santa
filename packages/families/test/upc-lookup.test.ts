/** Barcode lookup (UPCitemdb): what is sent, and how every kind of answer is handled. No network: fetch is injected. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { lookupUpc, UPC_LOOKUP_URL } from "../src/upc-lookup.ts";

const UPC = "036000291452";
const answering = (status: number, body: string, seen: { url?: string; init?: RequestInit } = {}) => ({
  seen,
  fetchImpl: async (url: string, init: RequestInit) => {
    seen.url = url;
    seen.init = init;
    return new Response(body, { status });
  },
});

test("sends only the checked number to the fixed host; refuses redirects; no key or cookies", async () => {
  const f = answering(200, JSON.stringify({ code: "OK", items: [{ title: "Robot Kit", brand: "Acme", category: "Toys" }] }));
  const r = await lookupUpc("0 36000 29145 2", f);
  assert.deepEqual(r, { kind: "found", title: "Robot Kit", brand: "Acme", category: "Toys" });
  assert.equal(f.seen.url, `${UPC_LOOKUP_URL}?upc=${UPC}`);
  assert.equal(f.seen.init?.redirect, "error");
  assert.deepEqual(f.seen.init?.headers, { Accept: "application/json", "Accept-Encoding": "identity" });
});

test("a number that fails the check digit is never sent", async () => {
  const f = answering(200, "{}");
  assert.deepEqual(await lookupUpc("036000291453", f), { kind: "not_found" });
  assert.equal(f.seen.url, undefined);
});

test("not found, limits, outages and odd answers never throw", async () => {
  assert.deepEqual(await lookupUpc(UPC, answering(404, '{"code":"NOT_FOUND"}')), { kind: "not_found" });
  assert.deepEqual(await lookupUpc(UPC, answering(200, '{"code":"OK","items":[]}')), { kind: "not_found" });
  assert.deepEqual(await lookupUpc(UPC, answering(400, '{"code":"INVALID_UPC"}')), { kind: "not_found" });
  assert.deepEqual(await lookupUpc(UPC, answering(429, '{"code":"EXCEED_LIMIT"}')), { kind: "unavailable" });
  assert.deepEqual(await lookupUpc(UPC, answering(502, "<html>bad gateway</html>")), { kind: "unavailable" });
  assert.deepEqual(await lookupUpc(UPC, answering(200, "not json")), { kind: "unavailable" });
  assert.deepEqual(await lookupUpc(UPC, answering(200, "x".repeat(300_000))), { kind: "unavailable" });
  assert.deepEqual(await lookupUpc(UPC, { fetchImpl: async () => { throw new Error("network"); } }), { kind: "unavailable" });
});

test("third-party text is cleaned and cut; wrong types become empty", async () => {
  const f = answering(200, JSON.stringify({ items: [{ title: `  Robot\u202E Kit\n${"x".repeat(200)}`, brand: 42, category: null }] }));
  const r = await lookupUpc(UPC, f);
  assert.ok(r.kind === "found" && r.title.startsWith("Robot Kit x") && r.title.length <= 80 && r.brand === "" && r.category === "");
});
