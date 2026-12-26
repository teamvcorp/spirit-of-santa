/**
 * @repo/vision: Snap a Gift's AI calls. SERVER-ONLY. S4: "what product is in this photo?" (identifyProduct).
 * S5: the admin's "Find it" product lookup with Claude web search/fetch on the retailer allowlist (findProduct, find.ts).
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
import { barcodeOnlyName, checkedBarcode, type PhotoAiFields, type SnapHint, type SnapMode, type SnapRejectReason } from "@repo/lib/photo-gifts";
import { isJpeg } from "./jpeg.ts";
import { BARCODE_INSTRUCTION, BARCODE_SCHEMA, BARCODE_SYSTEM, barcodeAnswerSchema, IDENTIFY_INSTRUCTION, IDENTIFY_SCHEMA, IDENTIFY_SYSTEM, identifyAnswerSchema, type IdentifyAnswer } from "./schema.ts";
import { fakeVisionClient } from "./fake.ts";
import { runFind, type FindQuery, type FindResult } from "./find.ts";
import { runRecheck, type RecheckQuery } from "./recheck.ts";
import type { RecheckReading } from "@repo/lib/photo-gifts";

export { IDENTIFY_SCHEMA, IDENTIFY_SYSTEM, IDENTIFY_INSTRUCTION, identifyAnswerSchema } from "./schema.ts";
export { isJpeg, jpegSize } from "./jpeg.ts";
export { fakeVisionClient, FAKE_VISION_WIDTHS, FAKE_FIND, FAKE_RECHECK, FAKE_UPC } from "./fake.ts";
export { buildRecheckRequest, RECHECK_SYSTEM, RECHECK_TOOL, RECHECK_TOOL_NAME, type RecheckQuery } from "./recheck.ts";
export { buildFindRequest, checkCandidates, FIND_MAX_RESUMES, FIND_SYSTEM, REPORT_TOOL, REPORT_TOOL_NAME, type FindQuery, type FindResult } from "./find.ts";

/** The default Claude model (docs/vendor/anthropic.md). Thinking is always on for it; effort is the depth control. */
export const VISION_MODEL = "claude-opus-5-5";
/**
 * A ceiling, not a cost: only tokens really used are billed. Thinking counts toward it, and a cut-off answer reads as
 * "unsure" to the child, so it leaves room to read 12-13 small digits (raised from 600 on 2026-12-26).
 */
export const VISION_MAX_TOKENS = 2000;
/** Server-side refusal fallback (plan "AI backup" 1): a safety decline is retried on a fallback model in the SAME call. */
export const VISION_FALLBACK_BETA = "server-side-fallback-2026-07-01";
/** Milliseconds (TypeScript SDK unit). One attempt only (VISION_CLIENT_OPTIONS.maxRetries 0), so at most 30 s. */
export const VISION_TIMEOUT_MS = 30_000;
/** The ONLY host a child's photo may go to (plan: no gateway or proxy). Pinned in code, never from the environment. */
export const VISION_BASE_URL = "https://api.anthropic.com";

/**
 * Every SDK client option that could otherwise come from an ENVIRONMENT variable, pinned in code (S4 review). Checked
 * against SDK 1.17.0 (docs/vendor/anthropic.md "Pinned client options"):
 *  - baseURL: ANTHROPIC_BASE_URL (or a credentials profile's base_url) could reroute the photo to a proxy/gateway.
 *  - logLevel "warn": ANTHROPIC_LOG=debug logs the full request options INCLUDING the body (the base64 photo). No
 *    warn/error message in the SDK contains a request body; our own logFailure() reports errors (class + status only).
 *  - openTelemetry: traces OFF and no trace headers. ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE=content would put
 *    message content (the photo) into spans. A GIVEN option is complete: the SDK then ignores those variables.
 *  - maxRetries 0: the parent's notice says the picture is "sent once". The SDK would otherwise resend the whole photo
 *    on a timeout / 408 / 429 / 5xx, and the owner's rule already handles an outage ("elves are busy", try later,
 *    the child's snaps are given back), so a hidden retry adds little.
 * The API key is passed explicitly too, so the SDK never falls back to its credential chain / profiles (see visionClient).
 */
export const VISION_CLIENT_OPTIONS = Object.freeze({
  baseURL: VISION_BASE_URL,
  timeout: VISION_TIMEOUT_MS,
  maxRetries: 0,
  logLevel: "warn",
  openTelemetry: Object.freeze({ propagation: false, traces: false }),
} as const);

type CreateParams = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;
type Message = Anthropic.Beta.Messages.BetaMessage;

/**
 * The slice of the SDK client we use: INJECTABLE, so unit tests and the E2E run a fake with no network and no key.
 * A real `new Anthropic()` satisfies it as is.
 */
export interface VisionMessagesClient {
  /** `options.timeout` (ms): only "Find it" sets it (a web-search turn is slower than the 30 s photo call). */
  beta: { messages: { create(body: CreateParams, options?: { timeout?: number }): Promise<Message> } };
}

export type IdentifyResult =
  | { kind: "ok"; fields: PhotoAiFields & { model: string } }
  | { kind: "reject"; reason: SnapRejectReason; /** what to fix in the next picture, when we know */ hint?: SnapHint }
  | { kind: "busy" };

/**
 * The exact request body (exported so tests can prove nothing personal is in it). `mode` = the camera button:
 * "barcode" asks for the number and nothing else; "product" asks what the present is.
 */
export function buildIdentifyRequest(jpegBase64: string, mode: SnapMode = "product"): CreateParams {
  const barcode = mode === "barcode";
  return {
    model: VISION_MODEL,
    max_tokens: VISION_MAX_TOKENS,
    betas: [VISION_FALLBACK_BETA],
    fallbacks: "default",
    system: barcode ? BARCODE_SYSTEM : IDENTIFY_SYSTEM,
    output_config: { format: { type: "json_schema", schema: (barcode ? BARCODE_SCHEMA : IDENTIFY_SCHEMA) as unknown as Record<string, unknown> }, effort: "low" },
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: "image/jpeg", data: jpegBase64 } },
          { type: "text", text: barcode ? BARCODE_INSTRUCTION : IDENTIFY_INSTRUCTION },
        ],
      },
    ],
  };
}

const unusable = (reason: SnapRejectReason, problem: SnapHint | "none"): IdentifyResult => ({ kind: "reject", reason, ...(problem === "none" ? {} : { hint: problem }) });

/** Only a plain model id is kept (the model field is validated the same way). */
const plainModel = (model: string) => (/^[a-z0-9.-]{1,60}$/.test(model) ? model : VISION_MODEL);

/**
 * The barcode button's ONE rule (owner 2026-12-26): a number whose check digit is right is kept; anything else means
 * "try again". The other fields are fixed neutral words: we know nothing else about the picture. The admin finds out
 * what the number is ("Find it" asks the barcode database) and decides.
 */
export function decideBarcode(raw: string, model: string, problem: SnapHint | "none" = "none"): IdentifyResult {
  const upc = checkedBarcode(raw);
  // Digits were read but the check digit is wrong: a misread, so the picture was not sharp or close enough.
  if (!upc) return unusable("unsure", problem === "none" && raw ? "blurry" : problem);
  return {
    kind: "ok",
    fields: { category: "other", screenPhoto: false, brand: "", productName: barcodeOnlyName(upc), visibleIdentifiers: [], upc, ageGrade: "unknown", confidence: "high", model: plainModel(model) },
  };
}

/**
 * PURE decision from a checked answer (the "take a picture of the present" button). Privacy first, whatever else the model said: a person or personal text in the
 * photo is ALWAYS a reject (the photo is then simply dropped by the caller; parents were promised this).
 * Whether a product may be a PRESENT is the admin's decision, never the AI's (owner 2026-12-26: a PC was refused as
 * "can't be a present"). blocked_category is only passed on as `flag`: a warning on the admin's queue row. The admin
 * must still tick "not a blocked category" to approve, so nothing on that list gets through on its own.
 */
export function decide(a: IdentifyAnswer, model: string): IdentifyResult {
  if (a.contains_person) return { kind: "reject", reason: "person" };
  if (a.contains_personal_text) return { kind: "reject", reason: "personal_text" };
  // Barcode first (owner 2026-12-25): a barcode number whose check digit is right names ONE exact product, so the
  // picture is usable even when no name could be read (a close-up of the stripes). A number that fails the check is
  // dropped and the picture is judged by the old rule, as if no barcode had been seen.
  const upc = checkedBarcode(a.barcode);
  if (!upc && a.verdict === "not_product") return unusable("not_product", a.problem === "none" ? "no_product" : a.problem);
  if (a.verdict === "multiple_products") return unusable("unsure", "many_products");
  if (!upc && (a.verdict !== "product" || a.confidence === "low" || a.product_name === "")) return unusable("unsure", a.problem);
  return {
    kind: "ok",
    fields: {
      category: a.category,
      screenPhoto: a.screen_photo,
      brand: a.brand,
      productName: a.product_name || barcodeOnlyName(upc!),
      visibleIdentifiers: a.visible_identifiers,
      ...(upc ? { upc } : {}),
      ...(a.blocked_category !== "none" ? { flag: a.blocked_category } : {}),
      ageGrade: a.age_grade,
      confidence: a.confidence,
      model: plainModel(model),
    },
  };
}

/**
 * Our outage cases (plan "AI backup" 2): connection problems and timeouts, 408, 429, 5xx and 529 overloaded (ONE
 * attempt, no SDK retry: the photo is sent once). The child sees "the elves are busy" and it doesn't count against
 * their daily limit.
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
 * created lazily on first use with VISION_CLIENT_OPTIONS + the key from ANTHROPIC_API_KEY. null = no key set: the
 * caller answers "busy" and the SDK is never built, so its credential chain (profiles that may bring their own
 * base_url) is never consulted. (Locally: put the key in apps/<app>/.env.local; `ant auth login` is NOT used.)
 */
export function visionClient(env: Record<string, string | undefined> = process.env): VisionMessagesClient | null {
  if (fakeVisionAllowed(env)) {
    console.warn("[vision] SOS_FAKE_VISION=1: using the FAKE vision client (development only)");
    return fakeVisionClient();
  }
  const apiKey = env.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) return null;
  realClient ??= new Anthropic({ ...VISION_CLIENT_OPTIONS, openTelemetry: { ...VISION_CLIENT_OPTIONS.openTelemetry }, apiKey });
  return realClient;
}

/** Log line with no content: the error class and HTTP status only (never the photo, the prompt or the answer). */
function logFailure(what: string, e?: unknown) {
  const name = e instanceof Error ? e.constructor.name : typeof e;
  const status = e instanceof Anthropic.APIError ? ` ${String(e.status ?? "")}` : "";
  console.error(e === undefined ? `[vision] ${what}` : `[vision] ${what}: ${name}${status}`);
}

/**
 * Identify the product in a JPEG the SERVER re-encoded (callers must not pass the upload itself). One API call.
 * Never throws for API trouble: outages → busy; misconfiguration (bad key, 400) → busy as well (logged), because the
 * child can't fix it either and nothing must be stored.
 */
export async function identifyProduct(jpeg: Uint8Array, { client, mode = "product" }: { client?: VisionMessagesClient; mode?: SnapMode } = {}): Promise<IdentifyResult> {
  if (!isJpeg(jpeg)) throw new TypeError("identifyProduct needs a server-re-encoded JPEG");
  let msg: Message;
  try {
    const c = client ?? visionClient();
    if (!c) {
      logFailure("ANTHROPIC_API_KEY is not set");
      return { kind: "busy" };
    }
    msg = await c.beta.messages.create(buildIdentifyRequest(Buffer.from(jpeg).toString("base64"), mode));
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
  const model = typeof msg.model === "string" ? msg.model : VISION_MODEL;
  if (mode === "barcode") {
    const read = barcodeAnswerSchema.safeParse(raw);
    return read.success ? decideBarcode(read.data.barcode, model, read.data.problem) : { kind: "reject", reason: "unsure" };
  }
  const parsed = identifyAnswerSchema.safeParse(raw);
  if (!parsed.success) return { kind: "reject", reason: "unsure" };
  return decide(parsed.data, model);
}

/**
 * S5 "Find it" (admin product lookup with Claude web search/fetch on the retailer allowlist only): see find.ts.
 * `client` = injected (tests) or, by default, the same pinned real client as the photo call (VISION_CLIENT_OPTIONS:
 * fixed base URL, no debug logging, no tracing, no SDK retries), or the dev-only fake under SOS_FAKE_VISION=1.
 * Sends ONLY product words (never child or family data). Never throws for API trouble (busy / refused instead).
 */
export function findProduct(query: FindQuery, { client }: { client?: VisionMessagesClient } = {}): Promise<FindResult> {
  let c: VisionMessagesClient | null;
  try {
    c = client ?? visionClient();
  } catch (e) {
    logFailure("client setup failed", e);
    c = null;
  }
  return runFind(query, { client: c, log: (line) => console.error(line) });
}

/**
 * S6 daily re-check of ONE public Kids' favorite (web FETCH of its own product page only, on the retailer allowlist):
 * see recheck.ts. Same client choice as findProduct (injected / pinned real client / dev-only fake). Sends only the
 * stored product link + the admin-typed product name. Never throws for API trouble: { kind: "failed" } instead.
 */
export function recheckListing(query: RecheckQuery, { client, totalTimeoutMs }: { client?: VisionMessagesClient; totalTimeoutMs?: number } = {}): Promise<RecheckReading> {
  let c: VisionMessagesClient | null;
  try {
    c = client ?? visionClient();
  } catch (e) {
    logFailure("client setup failed", e);
    c = null;
  }
  return runRecheck(query, { client: c, log: (line) => console.error(line), ...(totalTimeoutMs !== undefined ? { totalTimeoutMs } : {}) });
}
