/**
 * Download ONE picture from another website, safely (Snap a Gift S5: the seller's product picture). SERVER-ONLY.
 *
 * Teaching note: a server that fetches a URL someone else chose is a classic SSRF risk ("server-side request
 * forgery"): the link could point at our own cloud's metadata service (169.254.169.254), at localhost, at an internal
 * name, or at a harmless host that REDIRECTS to one of those. Our defences, all here:
 *  1. The CALLER passes `isAllowedUrl`, an EXACT-host allowlist (Snap a Gift: the retailer's own hosts, see
 *     isRetailerImageUrl in @repo/lib/photo-gifts). https only, no user/password, no custom port: checked again here.
 *  2. Redirects are NOT followed automatically (`redirect: "manual"`): each hop's Location is checked with the SAME
 *     allowlist, at most `maxRedirects` hops. A redirect to any other host is refused.
 *  3. One overall time limit (AbortSignal) for every hop and the body together.
 *  4. Size limit: a declared Content-Length over the limit is refused before reading; the body is read in chunks and
 *     the download stops the moment it passes the limit (a server that lies about the length can't fill our memory).
 *  5. We never trust the response's type header: the bytes go on to processImage (magic-byte sniff, sharp re-encode,
 *     metadata stripped), which refuses anything that isn't a real JPEG/PNG/WebP.
 * No cookies or credentials are ever sent (plain fetch on the server has none) and the response is never shown as is.
 */
import "server-only";
import { ACCEPTED_IMAGE_TYPES } from "./image-rules.ts";

export type RemoteImageErrorCode = "not_allowed" | "redirect_not_allowed" | "too_many_redirects" | "http_error" | "too_large" | "timeout" | "network";

export class RemoteImageError extends Error {
  // Plain field, not a parameter property (Node's type stripping can't run those; same as ImageUploadError).
  readonly code: RemoteImageErrorCode;
  constructor(code: RemoteImageErrorCode) {
    super(`Remote image refused: ${code}`);
    this.code = code;
    this.name = "RemoteImageError";
  }
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export type RemoteImageOptions = {
  /** EXACT allowlist check for the first URL AND every redirect target. */
  isAllowedUrl: (url: string) => boolean;
  maxBytes: number;
  timeoutMs: number;
  /** Default 2 (CDNs sometimes redirect once to a sized variant). */
  maxRedirects?: number;
  /** Injected in tests (no network). Default: the platform fetch. */
  fetchImpl?: FetchLike;
};

/** The same transport rules the allowlist assumes, re-checked here so a lax caller can't open a hole. */
function transportOk(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && !u.username && !u.password && !u.port;
  } catch {
    return false;
  }
}

/** Read at most `maxBytes` of a body; stop (and cancel the stream) the moment it's over. */
async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new RemoteImageError("too_large");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/**
 * Download the picture at `url` (see the rules above). Returns the raw bytes as a Blob for processImage /
 * uploadPublicImage. Throws RemoteImageError with a code the admin page can explain.
 */
export async function fetchRemoteImage(url: string, opts: RemoteImageOptions): Promise<Blob> {
  const { isAllowedUrl, maxBytes, timeoutMs, maxRedirects = 2, fetchImpl = fetch } = opts;
  if (!transportOk(url) || !isAllowedUrl(url)) throw new RemoteImageError("not_allowed");
  const signal = AbortSignal.timeout(timeoutMs);
  let current = url;
  try {
    for (let hop = 0; ; hop++) {
      const res = await fetchImpl(current, {
        method: "GET",
        redirect: "manual", // we check every hop ourselves
        signal,
        credentials: "omit",
        // Ask ONLY for types sniffImageType accepts. Asking for AVIF too made Walmart, Target and FAO send AVIF, which
        // we then refused: their pictures silently went missing (found 2026-12-26).
        headers: { accept: ACCEPTED_IMAGE_TYPES.join(",") },
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        await res.body?.cancel().catch(() => {});
        if (hop >= maxRedirects) throw new RemoteImageError("too_many_redirects");
        if (!loc) throw new RemoteImageError("http_error");
        let next: string;
        try {
          next = new URL(loc, current).toString(); // relative Location = same host
        } catch {
          throw new RemoteImageError("redirect_not_allowed");
        }
        if (!transportOk(next) || !isAllowedUrl(next)) throw new RemoteImageError("redirect_not_allowed");
        current = next;
        continue;
      }
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => {});
        throw new RemoteImageError("http_error");
      }
      const declared = Number(res.headers.get("content-length") ?? "");
      if (Number.isFinite(declared) && declared > maxBytes) {
        await res.body?.cancel().catch(() => {});
        throw new RemoteImageError("too_large");
      }
      const bytes = await readCapped(res, maxBytes);
      return new Blob([bytes]);
    }
  } catch (e) {
    if (e instanceof RemoteImageError) throw e;
    if (signal.aborted) throw new RemoteImageError("timeout");
    throw new RemoteImageError("network");
  }
}
