/**
 * @repo/vision: Snap a Gift's ONE AI call (S4): "what product is in this photo?". SERVER-ONLY.
 * The ONLY importer of `@anthropic-ai/sdk` in the repo (owner rule 2026-12-05: Anthropic's official SDK is the only new
 * outside dependency, pinned to an exact version in this package.json). Notes: docs/vendor/anthropic.md.
 *
 *   const r = await identifyProduct(jpeg);            // real client from ANTHROPIC_API_KEY (lazy)
 *   const r = await identifyProduct(jpeg, { client }); // tests / E2E: a fake with the same shape
 *   r.kind: "ok" (checked fields) | "reject" (reason) | "busy" (outage / overload / timeout: try later)
 *
 * What goes out: ONLY the server-re-encoded JPEG (≤1568 px, EXIF/GPS gone) + a fixed prompt. Never a name, age, id,
 * family, price, IP or `metadata.user_id`. What comes back is re-checked by our own Zod mirror (schema.ts) and turned
 * into a decision here; the caller stores only `fields`. The photo buffer is never logged, kept or returned.
 */
import "server-only";
import Anthropic from "@anthropic-ai/sdk";
import type { PhotoAiFields, SnapRejectReason } from "@repo/lib/photo-gifts";
import { isJpeg } from "./jpeg.ts";
import { IDENTIFY_INSTRUCTION, IDENTIFY_SCHEMA, IDENTIFY_SYSTEM, identifyAnswerSchema, type IdentifyAnswer } from "./schema.ts";
import { fakeVisionClient } from "./fake.ts";

export { IDENTIFY_SCHEMA, IDENTIFY_SYSTEM, IDENTIFY_INSTRUCTION, identifyAnswerSchema } from "./schema.ts";
export { isJpeg, jpegSize } from "./jpeg.ts";
export { fakeVisionClient, FAKE_VISION_WIDTHS } from "./fake.ts";

/** The default Claude model (docs/vendor/anthropic.md). Thinking is always on for it; effort is the depth control. */
export const VISION_MODEL = "claude-opus-5-5";
/** Owner/plan figure. Thinking counts toward it; "low" effort keeps thinking short. A cut-off answer = "unsure". */
export const VISION_MAX_TOKENS = 600;
/** Server-side refusal fallback (plan "AI backup" 1): a safety decline is retried on a fallback model in the SAME call. */
export const VISION_FALLBACK_BETA = "server-side-fallback-2026-07-01";
/** Milliseconds (TypeScript SDK unit). With maxRetries 1 the worst case is about 2 × 30 s. */
export const VISION_TIMEOUT_MS = 30_000;

type CreateParams = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;
type Message = Anthropic.Beta.Messages.BetaMessage;

/**
 * The slice of the SDK client we use: INJECTABLE, so unit tests and the E2E run a fake with no network and no key.
 * A real `new Anthropic()` satisfies it as is.
 */
export interface VisionMessagesClient {
  beta: { messages: { create(body: CreateParams): Promise<Message> } };
}

export type IdentifyResult =
  | { kind: "ok"; fields: PhotoAiFields & { model: string } }
  | { kind: "reject"; reason: SnapRejectReason }
  | { kind: "busy" };

/** The exact request body (exported so tests can prove nothing personal is in it). */
export function buildIdentifyRequest(jpegBase64: string): CreateParams {
  return {
    model: VISION_MODEL,
    max_tokens: VISION_MAX_TOKENS,
    betas: [VISION_FALLBACK_BETA],
    fallbacks: "default",
    system: IDENTIFY_SYSTEM,
    output_config: { format: { type: "json_schema", schema: IDENTIFY_SCHEMA as unknown as Record<string, unknown> }, effort: "low" },
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: "image/jpeg", data: jpegBase64 } },
          { type: "text", text: IDENTIFY_INSTRUCTION },
        ],
      },
    ],
  };
}

/**
 * PURE decision from a checked answer. Safety reasons first, whatever else the model said: a person or personal text
 * in the photo, or a blocked product, is ALWAYS a reject (the photo is then simply dropped by the caller).
 */
export function decide(a: IdentifyAnswer, model: string): IdentifyResult {
  if (a.contains_person) return { kind: "reject", reason: "person" };
  if (a.contains_personal_text) return { kind: "reject", reason: "personal_text" };
  if (a.blocked_category !== "none") return { kind: "reject", reason: "blocked" };
  if (a.verdict === "not_product") return { kind: "reject", reason: "not_product" };
  if (a.verdict !== "product" || a.confidence === "low" || a.product_name === "") return { kind: "reject", reason: "unsure" };
  return {
    kind: "ok",
    fields: {
      category: a.category,
      screenPhoto: a.screen_photo,
      brand: a.brand,
      productName: a.product_name,
      visibleIdentifiers: a.visible_identifiers,
      ageGrade: a.age_grade,
      confidence: a.confidence,
      // Only a plain model id is kept (the model field is validated the same way).
      model: /^[a-z0-9.-]{1,60}$/.test(model) ? model : VISION_MODEL,
    },
  };
}

/**
 * Our outage cases (plan "AI backup" 2): connection problems and timeouts, 408, 429, 5xx and 529 overloaded, AFTER the
 * SDK's own single retry. The child sees "the elves are busy" and it doesn't count against their daily limit.
 */
export function isBusyError(e: unknown): boolean {
  return (
    e instanceof Anthropic.APIConnectionError || // includes APIConnectionTimeoutError
    e instanceof Anthropic.RateLimitError ||
    e instanceof Anthropic.RequestTimeoutError ||
    e instanceof Anthropic.InternalServerError || // 5xx incl. 529 OverloadedError
    (e instanceof Anthropic.APIError && typeof e.status === "number" && (e.status === 529 || e.status >= 500))
  );
}

/**
 * May the dev-only fake answer instead of the real API? Only when NOT production, NOT on Vercel, AND the explicit flag
 * SOS_FAKE_VISION=1 is set. Next replaces process.env.NODE_ENV with "production" in every build, so this is false in
 * any deployed bundle (Preview included) even if someone set the flag there.
 */
export function fakeVisionAllowed(env: Record<string, string | undefined> = process.env): boolean {
  return env.NODE_ENV !== "production" && !env.VERCEL && env.SOS_FAKE_VISION === "1";
}

let realClient: Anthropic | null = null;
/**
 * The client a server action should use: the fake (dev E2E only, see fakeVisionAllowed) or the real SDK client,
 * created lazily on first use. The zero-arg constructor reads ANTHROPIC_API_KEY (locally, `ant auth login` works too).
 */
export function visionClient(): VisionMessagesClient {
  if (fakeVisionAllowed()) {
    console.warn("[vision] SOS_FAKE_VISION=1: using the FAKE vision client (development only)");
    return fakeVisionClient();
  }
  realClient ??= new Anthropic({ timeout: VISION_TIMEOUT_MS, maxRetries: 1 });
  return realClient;
}

/** Log line with no content: the error class and HTTP status only (never the photo, the prompt or the answer). */
function logFailure(what: string, e?: unknown) {
  const name = e instanceof Error ? e.constructor.name : typeof e;
  const status = e instanceof Anthropic.APIError ? ` ${String(e.status ?? "")}` : "";
  console.error(`[vision] ${what}: ${name}${status}`);
}

/**
 * Identify the product in a JPEG the SERVER re-encoded (callers must not pass the upload itself). One API call.
 * Never throws for API trouble: outages → busy; misconfiguration (bad key, 400) → busy as well (logged), because the
 * child can't fix it either and nothing must be stored.
 */
export async function identifyProduct(jpeg: Uint8Array, { client }: { client?: VisionMessagesClient } = {}): Promise<IdentifyResult> {
  if (!isJpeg(jpeg)) throw new TypeError("identifyProduct needs a server-re-encoded JPEG");
  let msg: Message;
  try {
    const c = client ?? visionClient();
    msg = await c.beta.messages.create(buildIdentifyRequest(Buffer.from(jpeg).toString("base64")));
  } catch (e) {
    logFailure(isBusyError(e) ? "API busy or unreachable" : "API call failed (check ANTHROPIC_API_KEY / request)", e);
    return { kind: "busy" };
  }
  // ALWAYS check why it stopped BEFORE reading the content (docs/vendor/anthropic.md).
  if (msg.stop_reason === "refusal") return { kind: "reject", reason: "refusal" }; // the whole fallback chain declined
  if (msg.stop_reason !== "end_turn") return { kind: "reject", reason: "unsure" }; // max_tokens (cut off) or anything odd
  const text = msg.content.find((b) => b.type === "text");
  if (!text || text.type !== "text") return { kind: "reject", reason: "unsure" };
  let raw: unknown;
  try {
    raw = JSON.parse(text.text);
  } catch {
    return { kind: "reject", reason: "unsure" };
  }
  const parsed = identifyAnswerSchema.safeParse(raw);
  if (!parsed.success) return { kind: "reject", reason: "unsure" };
  return decide(parsed.data, typeof msg.model === "string" ? msg.model : VISION_MODEL);
}
