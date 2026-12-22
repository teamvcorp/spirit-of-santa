/**
 * WHERE we may send a push (SSRF guard). PURE, no secrets: safe to import anywhere (tests, the save action).
 *
 * Teaching note: a push subscription's `endpoint` is a URL the BROWSER gives us, so it arrives through a form like any
 * other user input. If we POSTed to whatever URL was saved, someone could save `https://our-internal-service/…` or
 * `http://169.254.169.254/…` (cloud metadata) and make OUR server send requests there (Server-Side Request Forgery).
 * So we only ever POST to the browser vendors' push services, checked by exact host name or "ends with . + domain"
 * (never `includes`: `push.apple.com.evil.com` and `evil.com/?push.apple.com` must fail). Sources: docs/vendor/web-push.md §6.
 */

/** Exact host names (one push service each). */
export const PUSH_EXACT_HOSTS = ["fcm.googleapis.com", "updates.push.services.mozilla.com"] as const;
/** Parent domains: any host that ENDS WITH "." + one of these (Apple uses web.push.apple.com, WNS uses regional hosts). */
export const PUSH_HOST_SUFFIXES = ["push.apple.com", "notify.windows.com"] as const;
/** Longest endpoint we accept (real ones are ~150–500 characters). */
export const PUSH_ENDPOINT_MAX = 1024;

export type EndpointProblem = "invalid" | "notHttps" | "host";

type Env = Record<string, string | undefined>;

/**
 * The dev-only fake push receiver (E2E): allowed ONLY when NOT production, NOT on Vercel, and SOS_FAKE_PUSH_ORIGIN
 * names an http://127.0.0.1:<port> or http://localhost:<port> origin. Next replaces NODE_ENV with "production" in every
 * build, so a deployed site can never pass this, whatever its env vars say (unit test proves it).
 */
export function fakePushOrigin(env: Env = process.env): string | null {
  if (env.NODE_ENV === "production" || env.VERCEL) return null;
  const raw = env.SOS_FAKE_PUSH_ORIGIN;
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" || (u.hostname !== "127.0.0.1" && u.hostname !== "localhost") || !u.port || u.origin !== raw) return null;
    return u.origin;
  } catch {
    return null;
  }
}

/** Is this host one of the allowed push services? Exact match, or ends with "." + an allowed parent domain. */
export function isAllowedPushHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if ((PUSH_EXACT_HOSTS as readonly string[]).includes(h)) return true;
  return PUSH_HOST_SUFFIXES.some((s) => h.endsWith(`.${s}`));
}

/**
 * null = we may POST to this endpoint. Checked when a phone is SAVED and again right before every send (the database
 * could have been changed by hand or by an older version of this code).
 */
export function pushEndpointProblem(endpoint: unknown, env: Env = process.env): EndpointProblem | null {
  if (typeof endpoint !== "string" || endpoint.length === 0 || endpoint.length > PUSH_ENDPOINT_MAX) return "invalid";
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return "invalid";
  }
  // No "user:password@" part and no odd port: real push endpoints have neither.
  if (u.username || u.password) return "invalid";
  const fake = fakePushOrigin(env);
  if (fake && u.origin === fake) return null;
  if (u.protocol !== "https:") return "notHttps";
  if (u.port !== "") return "host";
  return isAllowedPushHost(u.hostname) ? null : "host";
}
