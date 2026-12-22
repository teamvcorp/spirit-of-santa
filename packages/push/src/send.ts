/**
 * Send ONE push message to ONE subscription (RFC 8030 request + RFC 8291 body + RFC 8292 header).
 * Rules: docs/vendor/web-push.md. Who gets what and when lives in @repo/deeds (push-devices.ts, reminders.ts).
 *
 * Safety rules kept here, so every caller gets them:
 *  - the endpoint is re-checked against the allowed push hosts right before the POST (SSRF), https only;
 *  - redirects are NOT followed (a push service never redirects; a 3xx could point anywhere) and there is a timeout;
 *  - nothing about the endpoint, the keys or the message is ever logged here (callers log the outcome kind only).
 */
import { encryptPayload, PushKeyError } from "./encrypt.ts";
import { pushEndpointProblem } from "./hosts.ts";
import { vapidAuthorization, type VapidKeys } from "./vapid.ts";

/** How long to wait for a push service (ms). */
export const PUSH_TIMEOUT_MS = 10_000;

export type PushTarget = { endpoint: string; p256dh: string; auth: string };
export type PushOptions = {
  /** Seconds the push service may keep it for an offline phone (RFC 8030 TTL, required). */
  ttlSeconds: number;
  urgency?: "very-low" | "low" | "normal" | "high";
  /** ≤ 32 chars, URL-safe base64 alphabet (RFC 8030 §5.4): a newer message with the same topic replaces an unread one. */
  topic?: string;
  timeoutMs?: number;
};

/**
 * Outcome, never an exception (one bad phone must not stop the others):
 *  - ok: the push service accepted it (2xx);
 *  - gone: 404/410 = the subscription no longer exists → the caller deletes the device;
 *  - refused: we would not send (endpoint not allowed, broken keys) → also delete (it can never work);
 *  - failed: anything else (4xx/5xx, timeout, network) → the caller counts failures.
 */
export type PushResult = { ok: true; status: number } | { ok: false; kind: "gone" | "refused" | "failed"; status?: number; reason: string };

const TOPIC_RE = /^[A-Za-z0-9_-]{1,32}$/;

export async function sendPush(target: PushTarget, message: unknown, opts: PushOptions, keys: VapidKeys): Promise<PushResult> {
  if (pushEndpointProblem(target.endpoint)) return { ok: false, kind: "refused", reason: "endpoint" };
  if (opts.topic !== undefined && !TOPIC_RE.test(opts.topic)) return { ok: false, kind: "failed", reason: "topic" };
  let body: Buffer;
  try {
    body = encryptPayload(Buffer.from(JSON.stringify(message), "utf8"), { p256dh: Buffer.from(target.p256dh, "base64url"), auth: Buffer.from(target.auth, "base64url") });
  } catch (e) {
    return e instanceof PushKeyError ? { ok: false, kind: "refused", reason: "keys" } : { ok: false, kind: "failed", reason: "encrypt" };
  }
  const headers: Record<string, string> = {
    Authorization: vapidAuthorization(target.endpoint, keys),
    TTL: String(Math.max(0, Math.floor(opts.ttlSeconds))),
    Urgency: opts.urgency ?? "normal",
    "Content-Encoding": "aes128gcm",
    "Content-Type": "application/octet-stream",
    ...(opts.topic ? { Topic: opts.topic } : {}),
  };
  try {
    const res = await fetch(target.endpoint, {
      method: "POST",
      headers,
      body: new Uint8Array(body),
      redirect: "manual",
      signal: AbortSignal.timeout(opts.timeoutMs ?? PUSH_TIMEOUT_MS),
    });
    // Read and drop the body (a JSON error reason at most) so the connection can be reused; never logged.
    await res.arrayBuffer().catch(() => undefined);
    if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status };
    if (res.status === 404 || res.status === 410) return { ok: false, kind: "gone", status: res.status, reason: "gone" };
    return { ok: false, kind: "failed", status: res.status, reason: res.status >= 300 && res.status < 400 ? "redirect" : "http" };
  } catch (e) {
    return { ok: false, kind: "failed", reason: e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError") ? "timeout" : "network" };
  }
}
