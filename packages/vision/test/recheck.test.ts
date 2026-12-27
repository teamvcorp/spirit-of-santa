// Snap a Gift S6: the daily price/stock re-check (web FETCH only, retailer allowlist) with FAKE clients. No network.
import { test } from "node:test";
import { APIConnectionError, APIConnectionTimeoutError } from "@anthropic-ai/sdk";
import assert from "node:assert/strict";
import Anthropic from "@anthropic-ai/sdk";
import { retailerSearchDomains } from "@repo/lib/photo-gifts";
import { buildRecheckRequest, fakeVisionClient, FAKE_RECHECK, recheckListing, RECHECK_TOOL, type VisionMessagesClient } from "../src/index.ts";

type Params = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;
const URL_OK = "https://www.lego.com/en-us/product/fire-station-60320";
const Q = { retailer: "lego" as const, url: URL_OK, title: "LEGO City Fire Station" };

function scripted(replies: (Record<string, unknown> | Error)[]) {
  const seen: Params[] = [];
  const client: VisionMessagesClient = {
    beta: {
      messages: {
        async create(body) {
          seen.push(structuredClone(body));
          const r = replies.shift();
          if (!r) throw new Error("no more replies");
          if (r instanceof Error) throw r;
          return { id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 }, ...r } as never;
        },
      },
    },
  };
  return { client, seen };
}
const report = (input: unknown) => ({ stop_reason: "tool_use", content: [{ type: "tool_use", id: "t", name: "report_listing", input }] });
const silent = () => undefined;

test("request: fetch ONLY (no web search), allowlisted domains, strict report tool, nothing personal", () => {
  const b = buildRecheckRequest(Q);
  const tools = b.tools as unknown as { type?: string; name: string; allowed_domains?: string[]; strict?: boolean }[];
  assert.equal(tools.some((t) => t.type?.startsWith("web_search")), false);
  const fetch = tools.find((t) => t.type?.startsWith("web_fetch"));
  assert.deepEqual(fetch?.allowed_domains, retailerSearchDomains());
  assert.equal(tools.find((t) => t.name === "report_listing")?.strict, true);
  assert.equal(RECHECK_TOOL.input_schema.additionalProperties, false);
  const text = JSON.stringify(b.messages);
  assert.ok(text.includes(URL_OK) && text.includes("LEGO City Fire Station"));
  assert.equal(Object.keys(b).includes("metadata"), false);
});

test("a link off the allowlist (or of another retailer) is never sent", async () => {
  const { client, seen } = scripted([report({ is_this_product: true, price_cents: 1, in_stock: true, sold_by_retailer: true })]);
  assert.deepEqual(await recheckListing({ ...Q, url: "https://www.lego.com.evil.example/p" }, { client }), { kind: "failed" });
  assert.deepEqual(await recheckListing({ ...Q, retailer: "target" }, { client }), { kind: "failed" });
  assert.equal(seen.length, 0);
});

test("a clean report becomes a reading; odd prices become 'not read'", async () => {
  const ok = scripted([report({ is_this_product: true, price_cents: 9999, in_stock: true, sold_by_retailer: true })]);
  assert.deepEqual(await recheckListing(Q, { client: ok.client }), { kind: "read", samePage: true, priceCents: 9999, inStock: true, firstParty: true });
  const odd = scripted([report({ is_this_product: true, price_cents: 12.5, in_stock: null, sold_by_retailer: null })]);
  assert.deepEqual(await recheckListing(Q, { client: odd.client }), { kind: "read", samePage: true, priceCents: null, inStock: null, firstParty: null });
});

test("refusal, a thrown error, no report or a bad report = failed (never a price)", async () => {
  const origError = console.error;
  console.error = silent;
  try {
    for (const reply of [{ stop_reason: "refusal", content: [] }, new Error("boom"), { stop_reason: "end_turn", content: [{ type: "text", text: "$5" }] }, report({ price_cents: 5 })]) {
      const { client } = scripted([reply]);
      assert.deepEqual(await recheckListing(Q, { client }), { kind: "failed" });
    }
  } finally {
    console.error = origError;
  }
});

test("a page that did not load never becomes a verdict, whatever the report says", async () => {
  const guess = report({ is_this_product: false, price_cents: null, in_stock: null, sold_by_retailer: null });
  const error = (error_code: string) => ({ type: "web_fetch_tool_result", tool_use_id: "s", content: { type: "web_fetch_tool_result_error", error_code } });
  const page = { type: "web_fetch_tool_result", tool_use_id: "s", content: { type: "web_fetch_result", url: URL_OK } };
  const run = async (...blocks: object[]) => recheckListing(Q, { client: scripted([{ ...guess, content: [...blocks, ...guess.content] }]).client });
  assert.deepEqual(await run(error("url_not_accessible")), { kind: "failed" });
  assert.deepEqual(await run(error("too_many_requests")), { kind: "failed", busy: true });
  assert.equal((await run(error("url_not_accessible"), page)).kind, "read", "the second try loaded");
});

test("no connection to the AI service = busy; a timeout = a failed page", async () => {
  const origError = console.error;
  console.error = silent;
  try {
    assert.deepEqual(await recheckListing(Q, { client: scripted([new APIConnectionError({ message: "reset" })]).client }), { kind: "failed", busy: true });
    assert.deepEqual(await recheckListing(Q, { client: scripted([new APIConnectionTimeoutError()]).client }), { kind: "failed" });
  } finally {
    console.error = origError;
  }
});

test("pause_turn is resumed with the paused content unchanged, at most twice", async () => {
  const paused = { stop_reason: "pause_turn", container: { id: "c9", expires_at: "x" }, content: [{ type: "server_tool_use", id: "s", name: "web_fetch", input: { url: URL_OK } }] };
  const { client, seen } = scripted([paused, report({ is_this_product: true, price_cents: 100, in_stock: true, sold_by_retailer: true })]);
  assert.equal((await recheckListing(Q, { client })).kind, "read");
  assert.equal(seen.length, 2);
  assert.equal((seen[1] as unknown as { container?: string }).container, "c9");
  const loop = scripted([paused, paused, paused, paused]);
  assert.deepEqual(await recheckListing(Q, { client: loop.client }), { kind: "failed" });
  assert.equal(loop.seen.length, 3);
});

test("dev fake: outcome by a marker in the link", async () => {
  const c = fakeVisionClient();
  const origError = console.error;
  console.error = silent;
  try {
    assert.deepEqual(await recheckListing(Q, { client: c }), { kind: "read", samePage: true, priceCents: FAKE_RECHECK.okCents, inStock: true, firstParty: true });
    assert.equal(((await recheckListing({ ...Q, url: `${URL_OK}-recheck-over` }, { client: c })) as { priceCents: number }).priceCents, FAKE_RECHECK.overCents);
    assert.equal(((await recheckListing({ ...Q, url: `${URL_OK}-recheck-gone` }, { client: c })) as { inStock: boolean }).inStock, false);
    assert.equal(((await recheckListing({ ...Q, url: `${URL_OK}-recheck-other` }, { client: c })) as { samePage: boolean }).samePage, false);
    assert.deepEqual(await recheckListing({ ...Q, url: `${URL_OK}-recheck-fail` }, { client: c }), { kind: "failed" });
    assert.deepEqual(await recheckListing({ ...Q, url: `${URL_OK}-recheck-busy` }, { client: c }), { kind: "failed", busy: true }, "AI trouble is not the page's fault");
    // Soft prices: a marketplace seller, and any price a test asks for (per OFFER link).
    assert.equal(((await recheckListing({ ...Q, url: `${URL_OK}-recheck-3p` }, { client: c })) as { firstParty: boolean }).firstParty, false);
    assert.equal(((await recheckListing({ ...Q, url: `${URL_OK}-price-2750` }, { client: c })) as { priceCents: number }).priceCents, 2750);
  } finally {
    console.error = origError;
  }
});
