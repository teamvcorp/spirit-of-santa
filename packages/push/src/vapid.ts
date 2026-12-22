/**
 * VAPID (RFC 8292): how our server proves to a push service that a message really comes from us.
 * Notes + quotes: docs/vendor/web-push.md §2 and §5 (Apple's rules).
 *
 * Teaching note: when a phone subscribes, it gives the push service OUR public key. From then on that subscription only
 * accepts messages carrying a short-lived token (a JWT) signed with the matching PRIVATE key. So even someone who
 * learns a phone's endpoint URL can't push to it without our private key (which only lives in Vercel's env vars).
 *
 * Keys (env, family app only): VAPID_PUBLIC_KEY = 65-byte uncompressed P-256 point, base64url (what the browser needs);
 * VAPID_PRIVATE_KEY = the 32-byte private scalar, base64url; VAPID_SUBJECT = "mailto:…" or "https:…" contact.
 * `npm run push:keys` prints a NEW pair. Missing keys = the whole feature hides itself (never an error page).
 */
import { createECDH, createPrivateKey, createPublicKey, sign, type KeyObject } from "node:crypto";
import { isUncompressedP256 } from "./encrypt.ts";

/** Token lifetime. RFC 8292: at most 24 h; Apple: "more than one day into the future" = BadJwtToken. */
export const VAPID_TOKEN_SECONDS = 12 * 3600;
/** Reuse a token this long before making a new one (Apple: "Don't refresh your JWT more frequently than once per hour."). */
const RENEW_AFTER_SECONDS = 11 * 3600;

export type VapidKeys = { publicKey: string; privateKey: KeyObject; subject: string };
export type VapidConfig = { ok: true; keys: VapidKeys } | { ok: false; reason: "missing" | "invalid" };

type Env = Record<string, string | undefined>;

const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");
const fromB64u = (s: string) => Buffer.from(s, "base64url");
/** Strict base64url (no padding, no "+/"), so a pasted value with stray characters is "invalid", not silently cut. */
const B64U_RE = /^[A-Za-z0-9_-]+$/;

let memo: { sig: string; value: VapidConfig } | null = null;

/**
 * Read + check the three env values (cached per process; re-read when they change, e.g. in tests). "invalid" = set but
 * wrong (bad length, not a P-256 key, the private key doesn't belong to the public one, subject not mailto:/https:).
 */
export function vapidFromEnv(env: Env = process.env): VapidConfig {
  const pub = env.VAPID_PUBLIC_KEY?.trim() ?? "";
  const priv = env.VAPID_PRIVATE_KEY?.trim() ?? "";
  const subject = env.VAPID_SUBJECT?.trim() ?? "";
  const sig = `${pub}|${priv}|${subject}`;
  if (memo?.sig === sig) return memo.value;
  const value = parseVapid(pub, priv, subject);
  memo = { sig, value };
  return value;
}

function parseVapid(pub: string, priv: string, subject: string): VapidConfig {
  if (!pub || !priv || !subject) return { ok: false, reason: "missing" };
  if (!B64U_RE.test(pub) || !B64U_RE.test(priv)) return { ok: false, reason: "invalid" };
  if (!/^(mailto:[^\s@]+@[^\s@]+\.[^\s@]+|https:\/\/[^\s]+)$/.test(subject)) return { ok: false, reason: "invalid" };
  const p = fromB64u(pub);
  const d = fromB64u(priv);
  if (!isUncompressedP256(p) || d.length !== 32) return { ok: false, reason: "invalid" };
  try {
    // The private key must really belong to the public key (a mismatched pair = every push refused by the service).
    const ecdh = createECDH("prime256v1");
    ecdh.setPrivateKey(d);
    if (!ecdh.getPublicKey().equals(p)) return { ok: false, reason: "invalid" };
    const privateKey = createPrivateKey({ key: { kty: "EC", crv: "P-256", x: b64u(p.subarray(1, 33)), y: b64u(p.subarray(33)), d: b64u(d) }, format: "jwk" });
    return { ok: true, keys: { publicKey: pub, privateKey, subject } };
  } catch {
    return { ok: false, reason: "invalid" };
  }
}

/** A brand-new key pair, base64url (the `push:keys` script prints it for the owner to paste into Vercel). */
export function generateVapidKeys(): { publicKey: string; privateKey: string } {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  // Left-pad to 32 bytes: a private scalar with leading zero bytes must still be 32 bytes long.
  const d = ecdh.getPrivateKey();
  const padded = Buffer.concat([Buffer.alloc(32 - d.length), d]);
  return { publicKey: b64u(ecdh.getPublicKey()), privateKey: b64u(padded) };
}

/** The push service's ORIGIN (scheme://host[:port]) = the JWT's `aud` (RFC 8292 §2). */
export const audienceOf = (endpoint: string) => new URL(endpoint).origin;

/** Sign a VAPID JWT (ES256). `dsaEncoding: "ieee-p1363"` gives the raw 64-byte r||s signature JWS needs (not DER). */
export function vapidJwt(audience: string, keys: VapidKeys, nowSeconds = Math.floor(Date.now() / 1000)): string {
  const header = b64u(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const claims = b64u(JSON.stringify({ aud: audience, exp: nowSeconds + VAPID_TOKEN_SECONDS, sub: keys.subject }));
  const data = `${header}.${claims}`;
  const signature = sign("sha256", Buffer.from(data), { key: keys.privateKey, dsaEncoding: "ieee-p1363" });
  return `${data}.${b64u(signature)}`;
}

const tokens = new Map<string, { token: string; renewAt: number }>();

/**
 * The `Authorization` header value for one endpoint: `vapid t=<JWT>, k=<public key>` (RFC 8292 §3). One token per push
 * service origin, reused for 11 hours inside this server process (Apple asks for at most one new token per hour).
 */
export function vapidAuthorization(endpoint: string, keys: VapidKeys, nowMs = Date.now()): string {
  const aud = audienceOf(endpoint);
  const cacheKey = `${keys.publicKey}|${aud}`;
  let entry = tokens.get(cacheKey);
  if (!entry || nowMs >= entry.renewAt) {
    const now = Math.floor(nowMs / 1000);
    entry = { token: vapidJwt(aud, keys, now), renewAt: (now + RENEW_AFTER_SECONDS) * 1000 };
    tokens.set(cacheKey, entry);
  }
  return `vapid t=${entry.token}, k=${keys.publicKey}`;
}

/** The public key as a KeyObject (tests verify a JWT with it). */
export function vapidPublicKeyObject(publicKey: string): KeyObject {
  const p = fromB64u(publicKey);
  return createPublicKey({ key: { kty: "EC", crv: "P-256", x: b64u(p.subarray(1, 33)), y: b64u(p.subarray(33)) }, format: "jwk" });
}
