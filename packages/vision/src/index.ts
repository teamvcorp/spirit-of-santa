/**
 * @repo/vision: the two AI calls that are left. SERVER-ONLY. Both work for ADMINS and only with product words:
 *  - findProduct (find.ts): "Search the stores": Claude web search on the retailer allowlist.
 *  - recheckListing (recheck.ts): the price re-check of one product page.
 * Children's pictures and the AI that read them are gone (owner 2026-12-26, docs/plans/snap-simple.md); the package name
 * stayed so nothing else had to move.
 * The ONLY importer of `@anthropic-ai/sdk` in the repo (owner rule 2026-12-05: Anthropic's official SDK is the only new
 * outside dependency, pinned to an exact version in this package.json). Notes: docs/vendor/anthropic.md.
 *
 * What goes out: product words, a barcode number, a product link. Never a name, age, id, family or `metadata.user_id`.
 */
import "server-only";
import Anthropic from "@anthropic-ai/sdk";
import { fakeVisionClient } from "./fake.ts";
import { runFind, type FindQuery, type FindResult } from "./find.ts";
import { runRecheck, type RecheckQuery } from "./recheck.ts";
import type { RecheckReading } from "@repo/lib/photo-gifts";

export { fakeVisionClient, FAKE_FIND, FAKE_RECHECK, FAKE_UPC } from "./fake.ts";
export { buildRecheckRequest, RECHECK_SYSTEM, RECHECK_TOOL, RECHECK_TOOL_NAME, type RecheckQuery } from "./recheck.ts";
export { buildFindRequest, checkCandidates, FIND_MAX_RESUMES, FIND_SYSTEM, REPORT_TOOL, REPORT_TOOL_NAME, type FindQuery, type FindResult } from "./find.ts";

/** The default Claude model (docs/vendor/anthropic.md). Thinking is always on for it; effort is the depth control. */
export const VISION_MODEL = "claude-opus-5-5";
/** Server-side refusal fallback (plan "AI backup" 1): a safety decline is retried on a fallback model in the SAME call. */
export const VISION_FALLBACK_BETA = "server-side-fallback-2026-07-01";
/** Milliseconds (TypeScript SDK unit): the default. The store search sets its own, longer one per call. */
export const VISION_TIMEOUT_MS = 30_000;
/** The ONLY host our requests may go to (no gateway or proxy). Pinned in code, never from the environment. */
export const VISION_BASE_URL = "https://api.anthropic.com";

/**
 * Every SDK client option that could otherwise come from an ENVIRONMENT variable, pinned in code (S4 review). Checked
 * against SDK 1.17.0 (docs/vendor/anthropic.md "Pinned client options"):
 *  - baseURL: ANTHROPIC_BASE_URL (or a credentials profile's base_url) could reroute our requests to a proxy/gateway.
 *  - logLevel "warn": ANTHROPIC_LOG=debug logs the full request options INCLUDING the body. No
 *    warn/error message in the SDK contains a request body; our own logFailure() reports errors (class + status only).
 *  - openTelemetry: traces OFF and no trace headers. ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE=content would put
 *    message content into spans. A GIVEN option is complete: the SDK then ignores those variables.
 *  - maxRetries 0: no hidden, paid second attempt. An admin sees "busy" and can press the button again.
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
  /** `options.timeout` (ms): a web-search turn is slower than the 30 s default. */
  beta: { messages: { create(body: CreateParams, options?: { timeout?: number }): Promise<Message> } };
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

/** Log line with no content: the error class and HTTP status only (never the prompt or the answer). */
function logFailure(what: string, e?: unknown) {
  const name = e instanceof Error ? e.constructor.name : typeof e;
  const status = e instanceof Anthropic.APIError ? ` ${String(e.status ?? "")}` : "";
  console.error(e === undefined ? `[vision] ${what}` : `[vision] ${what}: ${name}${status}`);
}

/**
 * S5 "Find it" (admin product lookup with Claude web search/fetch on the retailer allowlist only): see find.ts.
 * `client` = injected (tests) or, by default, the pinned real client (VISION_CLIENT_OPTIONS:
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
