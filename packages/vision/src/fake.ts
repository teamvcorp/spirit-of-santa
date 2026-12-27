/**
 * FAKE client for unit tests and the dev E2E. No network, no key, no cost. It answers the two requests we make: the store
 * search (FAKE_FIND) and the price re-check (FAKE_RECHECK).
 *
 * Used by the server ONLY when fakeVisionAllowed() (not production, not Vercel, SOS_FAKE_VISION=1). See index.ts.
 */
import Anthropic from "@anthropic-ai/sdk";

/** A real-shaped UPC-A with a correct check digit (the GS1 example number), and the same with a wrong last digit. */
export const FAKE_UPC = { good: "036000291452", bad: "036000291453" } as const;

type CreateParams = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;
type Message = Anthropic.Beta.Messages.BetaMessage;

/** Throw what the SDK throws after its retry for a 529 overload (an OverloadedError, i.e. an InternalServerError). */
function overloaded(): never {
  throw new Anthropic.InternalServerError(529, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, "Overloaded", new Headers());
}

export function fakeVisionClient() {
  return {
    beta: {
      messages: {
        async create(body: CreateParams): Promise<Message> {
          if (body.tools?.some((t) => "name" in t && t.name === "report_candidates")) return fakeFindAnswer(body);
          if (body.tools?.some((t) => "name" in t && t.name === "report_listing")) return fakeRecheckAnswer(body);
          throw new Error("fake client: unknown request");
        },
      },
    },
  };
}

// ── S5: fake "Find it" (web search) answers ───────────────────────────────────────────────────────────────────────

/**
 * What the fake lookup reports (5 raw rows). checkCandidates must KEEP the first two and DROP the other three:
 * a look-alike host, a non-https picture, and a link that belongs to a different retailer than claimed.
 * The scenario is picked by the product name in the request: contains "nothing" → no candidates, "busy" → 529,
 * "refuse" → refusal; anything else → one pause_turn first (the resume path), then the report.
 */
export const FAKE_FIND = {
  good: [
    { retailer: "lego", url: "https://www.lego.com/en-us/product/fire-station-60320", title: "LEGO City Fire Station 60320", price_cents: 9999, image_url: "https://www.lego.com/cdn/cs/set/assets/fake/60320.png", in_stock: true },
    { retailer: "amazon", url: "https://www.amazon.com/dp/B0FAKE60320", title: "LEGO City Fire Station (60320)", price_cents: 10499, image_url: null, in_stock: null },
  ],
  bad: [
    { retailer: "lego", url: "https://www.lego.com.evil.example/p/60320", title: "Fire Station (look-alike site)", price_cents: 100, image_url: null, in_stock: true },
    { retailer: "target", url: "https://www.target.com/p/fire-station/-/A-1", title: "Fire Station (http picture)", price_cents: 9800, image_url: "http://target.scene7.com/x.jpg", in_stock: true },
    { retailer: "walmart", url: "https://www.target.com/p/fire-station/-/A-2", title: "Fire Station (wrong retailer)", price_cents: 9700, image_url: null, in_stock: true },
  ],
} as const;

function findMessage(stop: "pause_turn" | "tool_use" | "end_turn" | "refusal", content: unknown[]): Message {
  return {
    id: "msg_fake_find",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    stop_reason: stop,
    stop_sequence: null,
    container: { id: "container_fake", expires_at: new Date(Date.now() + 3600_000).toISOString() },
    content,
    usage: { input_tokens: 3000, output_tokens: 400, server_tool_use: { web_search_requests: 1 } },
  } as unknown as Message;
}

/** The fake's answer to a "Find it" request (no network; see FAKE_FIND). */
export function fakeFindAnswer(body: CreateParams): Message {
  const first = body.messages[0]?.content;
  const text = Array.isArray(first) ? first.map((b) => (b.type === "text" ? b.text : "")).join(" ") : String(first ?? "");
  const name = /"product_name":"([^"]*)"/.exec(text)?.[1]?.toLowerCase() ?? "";
  if (name.includes("busy")) overloaded();
  if (name.includes("refuse")) return findMessage("refusal", []);
  const report = (candidates: readonly unknown[]) =>
    findMessage("tool_use", [{ type: "tool_use", id: "toolu_fake", name: "report_candidates", input: { candidates } }]);
  if (name.includes("nothing")) return report([]);
  if (body.messages.length === 1) {
    // First call: the search "paused" (server-side loop limit) → the caller must send this back unchanged.
    return findMessage("pause_turn", [
      { type: "server_tool_use", id: "srvtoolu_fake", name: "web_search", input: { query: name } },
      { type: "web_search_tool_result", tool_use_id: "srvtoolu_fake", content: [] },
    ]);
  }
  return report([...FAKE_FIND.good, ...FAKE_FIND.bad]);
}

// ── S6 + soft prices: fake page-check answers ────────────────────────────────────────────────────────────────────

/**
 * What the fake page check reads, picked by markers in the product LINK (so an E2E chooses the outcome per OFFER; an
 * item with three offers gets three different readings just by using three links):
 *   "recheck-over"  → retail $999.99          "recheck-gone"  → out of stock
 *   "recheck-other" → a different product     "recheck-fail"  → no usable answer (a failed fetch)
 *   "recheck-busy"  → 529 overloaded (the AI service, not the page)
 *   "recheck-3p"    → sold by a marketplace seller (not the retailer)
 *   "price-<cents>" → that retail price, e.g. ".../price-2750" reads $27.50 (soft prices: any price a test needs)
 *   anything else   → $1.00, in stock, sold by the retailer.
 */
export const FAKE_RECHECK = { overCents: 99_999, okCents: 100 } as const;

export function fakeRecheckAnswer(body: CreateParams): Message {
  const first = body.messages[0]?.content;
  const text = Array.isArray(first) ? first.map((b) => (b.type === "text" ? b.text : "")).join(" ") : String(first ?? "");
  const url = /"url":"([^"]*)"/.exec(text)?.[1] ?? "";
  if (url.includes("recheck-fail")) return findMessage("end_turn", []);
  if (url.includes("recheck-busy")) overloaded();
  const typed = /price-(\d{1,7})(?!\d)/.exec(url)?.[1];
  const listing = {
    is_this_product: !url.includes("recheck-other"),
    price_cents: url.includes("recheck-over") ? FAKE_RECHECK.overCents : typed ? Number(typed) : FAKE_RECHECK.okCents,
    in_stock: !url.includes("recheck-gone"),
    sold_by_retailer: !url.includes("recheck-3p"),
  };
  return findMessage("tool_use", [{ type: "tool_use", id: "toolu_fake_recheck", name: "report_listing", input: listing }]);
}
