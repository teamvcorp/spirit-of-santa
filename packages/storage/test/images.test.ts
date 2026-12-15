import { test } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { blobPublicHost, MAX_IMAGE_BYTES, sniffImageType } from "../src/image-rules.ts";
import { ImageUploadError, isOwnedImagePath, processImage } from "../src/images.ts";

const OWNER = "0123456789abcdef01234567";
const OTHER = "fedcba9876543210fedcba98";
const UUID = "123e4567-e89b-42d3-a456-426614174000";

async function makePhoto(format: "jpeg" | "png" | "webp", withGps = false) {
  let img = sharp({ create: { width: 3000, height: 2000, channels: 3, background: "#b3261e" } });
  if (withGps) img = img.withExif({ IFD0: { Make: "TestPhone", ImageDescription: "secret home" } });
  return img.toFormat(format).toBuffer();
}

test("sniffImageType trusts bytes, not names", async () => {
  assert.equal(sniffImageType(await makePhoto("jpeg")), "image/jpeg");
  assert.equal(sniffImageType(await makePhoto("png")), "image/png");
  assert.equal(sniffImageType(await makePhoto("webp")), "image/webp");
  const enc = new TextEncoder();
  for (const evil of [
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    "<!doctype html><script>alert(1)</script>",
    "GIF89a....",
    "MZ\x90\x00 (a Windows .exe)",
    "",
  ]) {
    assert.equal(sniffImageType(enc.encode(evil)), null, evil.slice(0, 20));
  }
});

test("processImage re-encodes to WebP, shrinks, and strips metadata", async () => {
  const input = await makePhoto("jpeg", true);
  assert.ok((await sharp(input).metadata()).exif, "fixture really has EXIF");

  const out = await processImage(new Blob([new Uint8Array(input)]));
  const meta = await sharp(out).metadata();
  assert.equal(meta.format, "webp");
  assert.equal(Math.max(meta.width ?? 0, meta.height ?? 0), 1600);
  assert.equal(meta.exif, undefined, "EXIF (incl. GPS) must be gone");
  assert.ok(!out.includes(Buffer.from("secret home")));
});

test("processImage rejects bad input with a code the UI can translate", async () => {
  const code = async (b: Blob) =>
    processImage(b).then(
      () => "ok",
      (e: unknown) => (e instanceof ImageUploadError ? e.code : String(e)),
    );
  assert.equal(await code(new Blob([])), "empty");
  assert.equal(await code(new Blob([new Uint8Array(MAX_IMAGE_BYTES + 1)])), "too_large");
  assert.equal(await code(new Blob(["<svg><script>alert(1)</script></svg>"])), "unsupported_type");
  // Right magic bytes, garbage after: a corrupt or disguised file.
  assert.equal(await code(new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])])), "unreadable");
});

test("isOwnedImagePath only matches this folder + owner's files", () => {
  const mine = { folder: "items", ownerId: OWNER } as const;
  assert.ok(isOwnedImagePath(`items/${OWNER}/${UUID}.webp`, mine));
  for (const p of [
    `items/${OTHER}/${UUID}.webp`, // another store
    `stores/${OWNER}/${UUID}.webp`, // other folder
    `items/${OWNER}/../${OTHER}/${UUID}.webp`,
    `items/${OWNER}/${UUID}.webp/../../x`,
    `/items/${OWNER}/${UUID}.webp`,
    `https://evil.example/items/${OWNER}/${UUID}.webp`,
    `items/${OWNER}/${UUID}.svg`,
    "",
  ]) {
    assert.equal(isOwnedImagePath(p, mine), false, p);
  }
});

test("blobPublicHost builds exactly our store's host", () => {
  assert.equal(blobPublicHost("store_AbC123xyz"), "abc123xyz.public.blob.vercel-storage.com");
  assert.equal(blobPublicHost("abc123"), "abc123.public.blob.vercel-storage.com");
  assert.equal(blobPublicHost(undefined), null);
  assert.equal(blobPublicHost(""), null);
  assert.equal(blobPublicHost("store_evil.com/x"), null);
});

test("processVisionPhoto (Snap a Gift): JPEG out, long edge capped, metadata gone, size/type/garbage refused", async () => {
  const { processVisionPhoto } = await import("../src/images.ts");
  const opts = { maxBytes: 2 * 1024 * 1024, maxEdgePx: 1568 };
  const input = await makePhoto("png", true);
  const out = await processVisionPhoto(new Blob([new Uint8Array(input)]), opts);
  const meta = await sharp(out).metadata();
  assert.equal(meta.format, "jpeg");
  assert.equal(Math.max(meta.width ?? 0, meta.height ?? 0), 1568);
  assert.equal(meta.exif, undefined);
  // Small photos are never enlarged (the dev fake picks its answer by width).
  const small = await sharp({ create: { width: 301, height: 200, channels: 3, background: "#fff" } }).jpeg().toBuffer();
  assert.equal((await sharp(await processVisionPhoto(new Blob([new Uint8Array(small)]), opts)).metadata()).width, 301);
  const code = (p: Promise<unknown>) => p.then(() => "ok", (e: unknown) => (e instanceof ImageUploadError ? e.code : "other"));
  assert.equal(await code(processVisionPhoto(new Blob([]), opts)), "empty");
  assert.equal(await code(processVisionPhoto(new Blob([new Uint8Array(small)]), { ...opts, maxBytes: 10 })), "too_large");
  assert.equal(await code(processVisionPhoto(new Blob(["<svg><script>alert(1)</script></svg>"]), opts)), "unsupported_type");
  assert.equal(await code(processVisionPhoto(new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])]), opts)), "unreadable");
});

// MY_SANTA store (owner 2026-12-15): next/image allows EACH known store's exact host, image folders only.
test("blobImagesConfig: two store ids → exact hosts × items/stores only, no wildcard, dupes and junk dropped", async () => {
  const { blobImagesConfig } = await import("../src/image-rules.ts");
  const cfg = blobImagesConfig(["store_Orig1", "store_MySanta2", "store_orig1", "bad.host/x", ""]);
  assert.deepEqual(cfg.remotePatterns, [
    { protocol: "https", hostname: "orig1.public.blob.vercel-storage.com", pathname: "/items/**" },
    { protocol: "https", hostname: "orig1.public.blob.vercel-storage.com", pathname: "/stores/**" },
    { protocol: "https", hostname: "mysanta2.public.blob.vercel-storage.com", pathname: "/items/**" },
    { protocol: "https", hostname: "mysanta2.public.blob.vercel-storage.com", pathname: "/stores/**" },
  ]);
  for (const p of cfg.remotePatterns) assert.ok(!p.hostname.includes("*"), "never a wildcard host");
  // Still backward compatible with a single id, and nothing allowed without one.
  assert.equal(blobImagesConfig("store_Orig1").remotePatterns.length, 2);
  assert.deepEqual(blobImagesConfig(undefined).remotePatterns, []);
  assert.deepEqual(blobImagesConfig([]).remotePatterns, []);
});

test("upload guard: a file in a store we can't show is deleted and refused; an allowed one is kept", async () => {
  const { keepOnlyShowableUpload } = await import("../src/images.ts");
  const allowedHosts = ["orig1.public.blob.vercel-storage.com", "mysanta2.public.blob.vercel-storage.com"];
  const path = `items/${OWNER}/${UUID}.webp`;
  const removed: string[] = [];
  const remove = async (url: string) => {
    removed.push(url);
  };

  const ok = { url: `https://mysanta2.public.blob.vercel-storage.com/${path}`, pathname: path };
  assert.deepEqual(await keepOnlyShowableUpload(ok, { allowedHosts, remove }), ok);
  assert.deepEqual(removed, [], "an allowed upload is never deleted");

  const foreign = { url: `https://other9.public.blob.vercel-storage.com/${path}`, pathname: path };
  await assert.rejects(keepOnlyShowableUpload(foreign, { allowedHosts, remove }), (e: unknown) => {
    const msg = e instanceof Error ? e.message : "";
    assert.match(msg, /MY_SANTA_STORE_ID \/ BLOB_STORE_ID missing/);
    assert.ok(!msg.includes("other9") && !msg.includes("http"), "no URL or store id in the message");
    return true;
  });
  assert.deepEqual(removed, [foreign.url], "the just-uploaded file is deleted");

  // No store id configured at all → nothing is showable → deleted + refused. A failing delete still throws the guard error.
  await assert.rejects(
    keepOnlyShowableUpload(ok, { allowedHosts: [], remove: async () => { throw new Error("blob down"); } }),
    /MY_SANTA_STORE_ID/,
  );
  // A garbage URL is refused too.
  await assert.rejects(keepOnlyShowableUpload({ url: "not a url", pathname: path }, { allowedHosts, remove }), /MY_SANTA_STORE_ID/);
});
