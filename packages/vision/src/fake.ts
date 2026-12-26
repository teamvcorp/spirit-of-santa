/**
 * FAKE vision client for unit tests and the dev E2E (scripts/e2e/browser-snap.ts). No network, no key, no cost.
 * It answers like the real API, choosing the scenario by the photo's PIXEL WIDTH (read from the JPEG header), so a
 * browser test can drive every branch just by uploading images of different sizes:
 *
 *   301 ok (a LEGO set) · 302 person · 303 personal text · 304 blocked (replica weapon) · 305 not a product
 *   306 unclear (blurry) · 307 refusal · 308 cut off (max_tokens) · 309 busy (529 overloaded) · 310 broken JSON
 *   311 barcode only (good number, no name → accepted) · 312 barcode with a wrong check digit (→ unsure)
 *   anything else → ok
 *
 * S5: the same fake also answers "Find it" lookups (a request with the report_candidates tool): see FAKE_FIND below.
 *
 * Used by the server ONLY when fakeVisionAllowed() (not production, not Vercel, SOS_FAKE_VISION=1). See index.ts.
 */
import Anthropic from "@anthropic-ai/sdk";
import { jpegSize } from "./jpeg.ts";
import { BARCODE_SYSTEM } from "./schema.ts";

export const FAKE_VISION_WIDTHS = {
  ok: 301,
  person: 302,
  personalText: 303,
  blocked: 304,
  notProduct: 305,
  unclear: 306,
  refusal: 307,
  maxTokens: 308,
  busy: 309,
  brokenJson: 310,
  barcodeOnly: 311,
  badBarcode: 312,
} as const;

/** A real-shaped UPC-A with a correct check digit (the GS1 example number), and the same with a wrong last digit. */
export const FAKE_UPC = { good: "036000291452", bad: "036000291453" } as const;

type CreateParams = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;
type Message = Anthropic.Beta.Messages.BetaMessage;

const GOOD = {
  verdict: "product",
  contains_person: false,
  contains_personal_text: false,
  screen_photo: false,
  category: "toy",
  blocked_category: "none",
  brand: "LEGO",
  product_name: "City Fire Station",
  visible_identifiers: ["60320"],
  barcode: "",
  age_grade: "6_8",
  confidence: "high",
  problem: "none",
};

/** A response with only the fields our code reads (the real type has many more; cast on purpose: test double). */
function message(stop: "end_turn" | "refusal" | "max_tokens", text: string | null): Message {
  return {
    id: "msg_fake",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    stop_reason: stop,
    stop_sequence: null,
    content: [{ type: "thinking", thinking: "", signature: "fake" }, ...(text === null ? [] : [{ type: "text", text, citations: null }])],
    usage: { input_tokens: 1600, output_tokens: 120 },
  } as unknown as Message;
}

/** Throw what the SDK throws after its retry for a 529 overload (an OverloadedError, i.e. an InternalServerError). */
function overloaded(): never {
  throw new Anthropic.InternalServerError(529, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, "Overloaded", new Headers());
}

export function fakeVisionClient() {
  return {
    beta: {
      messages: {
        async create(body: CreateParams): Promise<Message> {
          // S5: a request carrying our report tool is a "Find it" lookup, not a photo.
          if (body.tools?.some((t) => "name" in t && t.name === "report_candidates")) return fakeFindAnswer(body);
          // S6: the daily price/stock re-check of one product page.
          if (body.tools?.some((t) => "name" in t && t.name === "report_listing")) return fakeRecheckAnswer(body);
          const first = body.messages[0]?.content;
          const img = Array.isArray(first) ? first.find((b) => b.type === "image") : undefined;
          const data = img && img.type === "image" && img.source.type === "base64" ? img.source.data : "";
          const width = jpegSize(Buffer.from(data, "base64"))?.width ?? 0;
          const W = FAKE_VISION_WIDTHS;
          // The barcode button's request asks for one field only, so the fake answers with that field only.
          const barcodeAsk = body.system === BARCODE_SYSTEM;
          const answer = (patch: Record<string, unknown>) => {
            const full = { ...GOOD, ...patch };
            return message("end_turn", JSON.stringify(barcodeAsk ? { barcode: full.barcode, problem: full.barcode ? "none" : "no_barcode" } : full));
          };
          switch (width) {
            case W.person:
              return answer({ contains_person: true });
            case W.personalText:
              return answer({ contains_personal_text: true });
            case W.blocked:
              return answer({ blocked_category: "weapon_or_replica", category: "other" });
            case W.notProduct:
              return answer({ verdict: "not_product", brand: "", product_name: "" });
            case W.unclear:
              return answer({ verdict: "unclear", confidence: "low", problem: "blurry" });
            case W.refusal:
              return message("refusal", null);
            case W.maxTokens:
              return message("max_tokens", '{"verdict":"prod');
            case W.busy:
              return overloaded();
            case W.barcodeOnly: // a close-up of the stripes: a good number, no readable name
              return answer({ verdict: "unclear", brand: "", product_name: "", visible_identifiers: [], confidence: "low", barcode: FAKE_UPC.good });
            case W.badBarcode: // a misread number (wrong check digit) and nothing else to go on
              return answer({ verdict: "unclear", brand: "", product_name: "", visible_identifiers: [], confidence: "low", barcode: FAKE_UPC.bad });
            case W.brokenJson:
              return message("end_turn", "not json");
            default:
              return answer({});
          }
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
 *   "recheck-other" → a different product     "recheck-fail"  → 529 overloaded (a failed fetch)
 *   "recheck-3p"    → sold by a marketplace seller (not the retailer)
 *   "price-<cents>" → that retail price, e.g. ".../price-2750" reads $27.50 (soft prices: any price a test needs)
 *   anything else   → $1.00, in stock, sold by the retailer.
 */
export const FAKE_RECHECK = { overCents: 99_999, okCents: 100 } as const;

export function fakeRecheckAnswer(body: CreateParams): Message {
  const first = body.messages[0]?.content;
  const text = Array.isArray(first) ? first.map((b) => (b.type === "text" ? b.text : "")).join(" ") : String(first ?? "");
  const url = /"url":"([^"]*)"/.exec(text)?.[1] ?? "";
  if (url.includes("recheck-fail")) overloaded();
  const typed = /price-(\d{1,7})(?!\d)/.exec(url)?.[1];
  const listing = {
    is_this_product: !url.includes("recheck-other"),
    price_cents: url.includes("recheck-over") ? FAKE_RECHECK.overCents : typed ? Number(typed) : FAKE_RECHECK.okCents,
    in_stock: !url.includes("recheck-gone"),
    sold_by_retailer: !url.includes("recheck-3p"),
  };
  return findMessage("tool_use", [{ type: "tool_use", id: "toolu_fake_recheck", name: "report_listing", input: listing }]);
}
