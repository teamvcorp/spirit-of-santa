// Snap a Gift S5: "Find it" (Claude web search/fetch on the retailer allowlist) with FAKE clients. No network, no key.
import { test } from "node:test";
import assert from "node:assert/strict";
import Anthropic from "@anthropic-ai/sdk";
import { retailerSearchDomains } from "@repo/lib/photo-gifts";
import {
  buildFindRequest,
  checkCandidates,
  fakeVisionClient,
  FAKE_FIND,
  FIND_MAX_RESUMES,
  findProduct,
  REPORT_TOOL,
  type FindQuery,
  type VisionMessagesClient,
} from "../src/index.ts";

type Params = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;
const Q: FindQuery = { brand: "LEGO", productName: "City Fire Station", visibleIdentifiers: ["60320"], ageGrade: "6_8" };

/** A client that replays `replies` in order and remembers every request + its options. */
function scripted(replies: (Record<string, unknown> | Error)[]) {
  const seen: { body: Params; timeout?: number }[] = [];
  const client: VisionMessagesClient = {
    beta: {
      messages: {
        async create(body, options) {
          seen.push({ body: structuredClone(body), timeout: options?.timeout });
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
const report = (candidates: unknown[]) => ({ stop_reason: "tool_use", content: [{ type: "tool_use", id: "t", name: "report_candidates", input: { candidates } }] });
const paused = (container = "c1") => ({ stop_reason: "pause_turn", container: { id: container, expires_at: "x" }, content: [{ type: "server_tool_use", id: "s", name: "web_search", input: { query: "x" } }] });
const silent = () => {};

test("request: web search + web fetch ONLY on the retailer allowlist, a strict report tool, product words only", () => {
  const body = buildFindRequest(Q);
  assert.equal(body.model, "claude-opus-5-5");
  const tools = body.tools as unknown as Record<string, unknown>[];
  const search = tools.find((t) => t.name === "web_search")!;
  const fetchTool = tools.find((t) => t.name === "web_fetch")!;
  assert.equal(search.type, "web_search_20260318");
  assert.equal(fetchTool.type, "web_fetch_20260318");
  assert.deepEqual(search.allowed_domains, retailerSearchDomains());
  assert.deepEqual(fetchTool.allowed_domains, retailerSearchDomains());
  assert.ok(!("blocked_domains" in search) && !("blocked_domains" in fetchTool), "allowed OR blocked, never both");
  assert.equal(search.max_uses, 5);
  assert.equal(fetchTool.max_uses, 5);
  const rep = tools.find((t) => t.name === "report_candidates")!;
  assert.equal(rep.strict, true);
  assert.deepEqual(rep, REPORT_TOOL);
  // No structured JSON output: it can't be combined with web search's citations (API 400).
  assert.equal((body.output_config as { format?: unknown }).format, undefined);
  const sent = JSON.stringify(body.messages);
  assert.ok(sent.includes("City Fire Station") && sent.includes("60320"));
  assert.equal((body as { metadata?: unknown }).metadata, undefined);
  assert.equal(body.messages.length, 1);
});

test("refuses to send anything but checked product words", async () => {
  const { client, seen } = scripted([report([])]);
  await assert.rejects(findProduct({ ...Q, kidName: "Mia" } as unknown as FindQuery, { client }));
  await assert.rejects(findProduct({ ...Q, productName: "" }, { client }));
  assert.equal(seen.length, 0);
});

test("pause_turn: the paused answer goes back UNCHANGED with the same container; then the report is read", async () => {
  const { client, seen } = scripted([paused("c1"), paused("c2"), report([FAKE_FIND.good[0]])]);
  const r = await findProduct(Q, { client });
  assert.equal(r.kind, "ok");
  assert.equal(r.kind === "ok" && r.candidates.length, 1);
  assert.equal(r.kind === "ok" && r.resumes, 2);
  assert.equal(seen.length, 3);
  assert.equal(seen[0]!.body.messages.length, 1);
  assert.equal(seen[1]!.body.messages.length, 2);
  assert.equal(seen[1]!.body.messages[1]!.role, "assistant");
  assert.deepEqual(seen[1]!.body.messages[1]!.content, paused("c1").content, "sent back unchanged, no 'continue' text");
  assert.equal(seen[1]!.body.container, "c1");
  assert.equal(seen[2]!.body.container, "c2");
  assert.ok(seen.every((s) => typeof s.timeout === "number" && s.timeout <= 90_000));
});

test("pause_turn is resumed at most FIND_MAX_RESUMES times, then nothing is reported (admin types it)", async () => {
  const { client, seen } = scripted(Array.from({ length: 10 }, () => paused()));
  const r = await findProduct(Q, { client });
  assert.deepEqual(r.kind === "ok" && r.candidates, []);
  assert.equal(seen.length, FIND_MAX_RESUMES + 1);
});

test("refusal / errors / no report", async () => {
  assert.equal((await findProduct(Q, { client: scripted([{ stop_reason: "refusal", content: [] }]).client })).kind, "refused");
  const overloaded = new Anthropic.InternalServerError(529, { type: "error" }, "Overloaded", new Headers());
  const orig = console.error;
  console.error = silent;
  try {
    assert.equal((await findProduct(Q, { client: scripted([overloaded]).client })).kind, "busy");
    assert.equal((await findProduct(Q, { client: scripted([new TypeError("boom")]).client })).kind, "busy");
  } finally {
    console.error = orig;
  }
  const none = await findProduct(Q, { client: scripted([{ stop_reason: "end_turn", content: [{ type: "text", text: "I found it at https://evil.example" }] }]).client });
  assert.deepEqual(none.kind === "ok" && none.candidates, [], "free text is never turned into candidates");
  const cut = await findProduct(Q, { client: scripted([{ stop_reason: "max_tokens", content: [] }]).client });
  assert.deepEqual(cut.kind === "ok" && cut.candidates, []);
  const junk = await findProduct(Q, { client: scripted([{ stop_reason: "tool_use", content: [{ type: "tool_use", id: "t", name: "report_candidates", input: { nope: 1 } }] }]).client });
  assert.deepEqual(junk.kind === "ok" && junk.candidates, []);
});

test("checkCandidates: keeps allowlisted product pages, drops look-alikes / http pictures / wrong retailer", () => {
  const { candidates, dropped } = checkCandidates([...FAKE_FIND.good, ...FAKE_FIND.bad]);
  assert.deepEqual(
    candidates.map((c) => c.url),
    FAKE_FIND.good.map((g) => g.url),
  );
  assert.equal(dropped, 3);
  assert.equal(candidates[0]!.imageUrl, FAKE_FIND.good[0].image_url);
  assert.equal(candidates[0]!.priceCents, 9999);
  // A picture on a host outside the retailer's own is blanked (candidate kept); silly prices are ignored.
  const [c] = checkCandidates([{ ...FAKE_FIND.good[0], image_url: "https://images.example-cdn.com/x.png", price_cents: -5 }]).candidates;
  assert.equal(c!.imageUrl, null);
  assert.equal(c!.priceCents, null);
  // Junk rows, unknown retailers, javascript: links, duplicates, more than 5.
  const many = Array.from({ length: 8 }, (_, i) => ({ ...FAKE_FIND.good[0], url: `https://www.lego.com/en-us/product/x-${i}` }));
  const r = checkCandidates([null, { retailer: "ebay", url: "https://www.ebay.com/x" }, { ...FAKE_FIND.good[0], url: "javascript:alert(1)" }, FAKE_FIND.good[0], FAKE_FIND.good[0], ...many]);
  assert.equal(r.candidates.length, 5);
  assert.ok(r.dropped >= 4);
  // Control/format characters (bidi overrides) are stripped from titles.
  assert.equal(checkCandidates([{ ...FAKE_FIND.good[0], title: "Fire‮Station\u0000 " }]).candidates[0]!.title, "Fire Station");
});

test("the dev fake: pauses once, then reports 5 rows of which 2 survive", async () => {
  const r = await findProduct(Q, { client: fakeVisionClient() });
  assert.equal(r.kind, "ok");
  assert.equal(r.kind === "ok" && r.resumes, 1);
  assert.equal(r.kind === "ok" && r.candidates.length, 2);
  assert.equal(r.kind === "ok" && r.dropped, 3);
  assert.deepEqual((await findProduct({ ...Q, productName: "nothing here" }, { client: fakeVisionClient() })).kind === "ok", true);
  assert.equal((await findProduct({ ...Q, productName: "refuse me" }, { client: fakeVisionClient() })).kind, "refused");
});
