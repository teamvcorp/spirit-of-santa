/**
 * @repo/push: Web Push protocol with node:crypto only (no npm dependency). SERVER-ONLY (the VAPID private key).
 * Specs: docs/vendor/web-push.md. Plan: docs/plans/deed-reminders.md.
 *
 *   const cfg = vapidFromEnv();               // { ok: false } = feature hidden
 *   if (cfg.ok) await sendPush({ endpoint, p256dh, auth }, { title, body, url }, { ttlSeconds: 43200 }, cfg.keys);
 *
 * `@repo/push/hosts` (pure allow-list) and `@repo/push/receiver` (test-only decrypt) are separate entry points.
 */
import "server-only";

export { encryptPayload, MAX_PLAINTEXT, PushKeyError, RECORD_SIZE } from "./encrypt.ts";
export { isAllowedPushHost, pushEndpointProblem, PUSH_ENDPOINT_MAX } from "./hosts.ts";
export { sendPush, PUSH_TIMEOUT_MS, type PushOptions, type PushResult, type PushTarget } from "./send.ts";
export { generateVapidKeys, vapidAuthorization, vapidFromEnv, vapidJwt, type VapidConfig, type VapidKeys } from "./vapid.ts";
