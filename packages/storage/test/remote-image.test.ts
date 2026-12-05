// Snap a Gift S5: the seller-picture downloader's SSRF fence (no network: every fetch is a fake).
import { test } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { fetchRemoteImage, RemoteImageError, type FetchLike } from "../src/remote-image.ts";
import { processImage } from "../src/images.ts";

const ALLOWED = new Set(["www.lego.com", "m.media-amazon.com"]);
// Same shape as isRetailerImageUrl: exact host on the list (the downloader adds https/no-port/no-credentials itself).
const isAllowedUrl = (u: string) => {
  try {
    return ALLOWED.has(new URL(u).hostname);
  } catch {
    return false;
  }
};
const opts = (fetchImpl: FetchLike, extra: Partial<Parameters<typeof fetchRemoteImage>[1]> = {}) => ({ isAllowedUrl, maxBytes: 50_000, timeoutMs: 2_000, fetchImpl, ...extra });

const png = await sharp({ create: { width: 40, height: 30, channels: 3, background: "#123456" } }).png().toBuffer();

/** A fake fetch that records every URL it was asked for and answers from a table. */
function fakeFetch(table: Record<string, () => Response>) {
  const asked: string[] = [];
  const impl: FetchLike = async (url, init) => {
    asked.push(url);
    assert.equal(init.redirect, "manual", "redirects must never be followed automatically");
    const r = table[url];
    if (!r) throw new TypeError("network down");
    return r();
  };
  return { asked, impl };
}
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof RemoteImageError ? e.code : `other:${String(e)}`;
  }
};

test("downloads an allowed https picture; processImage accepts it", async () => {
  const f = fakeFetch({ "https://www.lego.com/cdn/x.png": () => new Response(new Uint8Array(png), { status: 200, headers: { "content-type": "image/png" } }) });
  const blob = await fetchRemoteImage("https://www.lego.com/cdn/x.png", opts(f.impl));
  const webp = await processImage(blob);
  assert.ok(webp.length > 0);
  assert.deepEqual(f.asked, ["https://www.lego.com/cdn/x.png"]);
});

test("refuses before any request: http, other host, IP, metadata, port, credentials", async () => {
  const f = fakeFetch({});
  for (const bad of [
    "http://www.lego.com/x.png",
    "https://evil.example/x.png",
    "https://169.254.169.254/latest/meta-data/",
    "https://127.0.0.1/x.png",
    "https://localhost/x.png",
    "https://www.lego.com:8443/x.png",
    "https://u:p@www.lego.com/x.png",
    "file:///etc/passwd",
    "not a url",
  ])
    assert.equal(await code(fetchRemoteImage(bad, opts(f.impl))), "not_allowed", bad);
  assert.deepEqual(f.asked, [], "no request may leave for a refused link");
});

test("a redirect to another host is refused (and never requested)", async () => {
  const f = fakeFetch({
    "https://www.lego.com/a.png": () => new Response(null, { status: 302, headers: { location: "https://169.254.169.254/latest/meta-data/" } }),
  });
  assert.equal(await code(fetchRemoteImage("https://www.lego.com/a.png", opts(f.impl))), "redirect_not_allowed");
  assert.deepEqual(f.asked, ["https://www.lego.com/a.png"]);
  const g = fakeFetch({ "https://www.lego.com/a.png": () => new Response(null, { status: 301, headers: { location: "http://www.lego.com/b.png" } }) });
  assert.equal(await code(fetchRemoteImage("https://www.lego.com/a.png", opts(g.impl))), "redirect_not_allowed", "https → http downgrade");
});

test("a redirect within the allowlist is followed (relative too), at most maxRedirects hops", async () => {
  const ok = () => new Response(new Uint8Array(png), { status: 200 });
  const f = fakeFetch({
    "https://www.lego.com/a.png": () => new Response(null, { status: 302, headers: { location: "/b.png" } }),
    "https://www.lego.com/b.png": () => new Response(null, { status: 302, headers: { location: "https://m.media-amazon.com/c.png" } }),
    "https://m.media-amazon.com/c.png": ok,
  });
  assert.ok((await fetchRemoteImage("https://www.lego.com/a.png", opts(f.impl))).size > 0);
  assert.deepEqual(f.asked, ["https://www.lego.com/a.png", "https://www.lego.com/b.png", "https://m.media-amazon.com/c.png"]);
  const loop = fakeFetch({ "https://www.lego.com/a.png": () => new Response(null, { status: 302, headers: { location: "/a.png" } }) });
  assert.equal(await code(fetchRemoteImage("https://www.lego.com/a.png", opts(loop.impl))), "too_many_redirects");
  assert.equal(loop.asked.length, 3); // first + 2 allowed hops
});

test("size: declared too big refused; an undeclared body is cut off at the limit", async () => {
  const big = fakeFetch({ "https://www.lego.com/x.png": () => new Response(new Uint8Array(10), { status: 200, headers: { "content-length": "999999" } }) });
  assert.equal(await code(fetchRemoteImage("https://www.lego.com/x.png", opts(big.impl))), "too_large");
  const stream = new ReadableStream<Uint8Array>({
    pull(c) {
      c.enqueue(new Uint8Array(20_000)); // never ends on its own: the reader must stop at 50 000 bytes
    },
  });
  const liar = fakeFetch({ "https://www.lego.com/x.png": () => new Response(stream, { status: 200 }) });
  assert.equal(await code(fetchRemoteImage("https://www.lego.com/x.png", opts(liar.impl))), "too_large");
});

test("errors: non-200, network failure, timeout", async () => {
  const notFound = fakeFetch({ "https://www.lego.com/x.png": () => new Response("nope", { status: 404 }) });
  assert.equal(await code(fetchRemoteImage("https://www.lego.com/x.png", opts(notFound.impl))), "http_error");
  const down = fakeFetch({});
  assert.equal(await code(fetchRemoteImage("https://www.lego.com/x.png", opts(down.impl))), "network");
  const slow: FetchLike = (_url, init) =>
    new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
  assert.equal(await code(fetchRemoteImage("https://www.lego.com/x.png", opts(slow, { timeoutMs: 50 }))), "timeout");
});
