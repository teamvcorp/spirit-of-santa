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
 * Outcome, never an exception (one bad phone must not stop the others). Teaching note: the kinds are about WHOSE
 * problem it is, because the caller's reaction depends on that, and deleting a working phone is the worst mistake:
 *  - ok: the push service accepted it (2xx);
 *  - gone: 404/410 = the push service says this subscription no longer exists → the ONLY case that deletes a phone;
 *  - config: OUR side is wrong, so EVERY phone would fail the same way: 401/403 (the push service rejects our VAPID
 *    credentials), any other 4xx except 429 (a request we built wrong), an endpoint we no longer allow, a bad topic, an
 *    encryption error. Never sent or never accepted; the caller logs it loudly and does NOT count it against the phone;
 *  - failed: maybe temporary, maybe this phone: 429 (slow down), 5xx, 3xx, timeout, network error, or keys that are not
 *    a valid P-256 point. The caller counts at most one per phone per day.
 */
export type PushResult = { ok: true; status: number } | { ok: false; kind: "gone" | "config" | "failed"; status?: number; reason: string };

const TOPIC_RE = /^[A-Za-z0-9_-]{1,32}$/;

export async function sendPush(target: PushTarget, message: unknown, opts: PushOptions, keys: VapidKeys): Promise<PushResult> {
  if (pushEndpointProblem(target.endpoint)) return { ok: false, kind: "config", reason: "endpoint" };
  if (opts.topic !== undefined && !TOPIC_RE.test(opts.topic)) return { ok: false, kind: "config", reason: "topic" };
  let body: Buffer;
  try {
    body = encryptPayload(Buffer.from(JSON.stringify(message), "utf8"), { p256dh: Buffer.from(target.p256dh, "base64url"), auth: Buffer.from(target.auth, "base64url") });
  } catch (e) {
    return e instanceof PushKeyError ? { ok: false, kind: "failed", reason: "keys" } : { ok: false, kind: "config", reason: "encrypt" };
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
    if (res.status === 401 || res.status === 403) return { ok: false, kind: "config", status: res.status, reason: "auth" };
    if (res.status >= 400 && res.status < 500 && res.status !== 429) return { ok: false, kind: "config", status: res.status, reason: "request" };
    return { ok: false, kind: "failed", status: res.status, reason: res.status >= 300 && res.status < 400 ? "redirect" : res.status === 429 ? "busy" : "http" };
  } catch (e) {
    return { ok: false, kind: "failed", reason: e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError") ? "timeout" : "network" };
  }
}
