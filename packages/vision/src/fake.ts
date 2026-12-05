/**
 * FAKE vision client for unit tests and the dev E2E (scripts/e2e/browser-snap.ts). No network, no key, no cost.
 * It answers like the real API, choosing the scenario by the photo's PIXEL WIDTH (read from the JPEG header), so a
 * browser test can drive every branch just by uploading images of different sizes:
 *
 *   301 ok (a LEGO set) · 302 person · 303 personal text · 304 blocked (replica weapon) · 305 not a product
 *   306 unclear (blurry) · 307 refusal · 308 cut off (max_tokens) · 309 busy (529 overloaded) · 310 broken JSON
 *   anything else → ok
 *
 * Used by the server ONLY when fakeVisionAllowed() (not production, not Vercel, SOS_FAKE_VISION=1). See index.ts.
 */
import Anthropic from "@anthropic-ai/sdk";
import { jpegSize } from "./jpeg.ts";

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
} as const;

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
  age_grade: "6_8",
  confidence: "high",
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
          const first = body.messages[0]?.content;
          const img = Array.isArray(first) ? first.find((b) => b.type === "image") : undefined;
          const data = img && img.type === "image" && img.source.type === "base64" ? img.source.data : "";
          const width = jpegSize(Buffer.from(data, "base64"))?.width ?? 0;
          const W = FAKE_VISION_WIDTHS;
          const answer = (patch: Record<string, unknown>) => message("end_turn", JSON.stringify({ ...GOOD, ...patch }));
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
              return answer({ verdict: "unclear", confidence: "low" });
            case W.refusal:
              return message("refusal", null);
            case W.maxTokens:
              return message("max_tokens", '{"verdict":"prod');
            case W.busy:
              return overloaded();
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
