/**
 * Server-only image storage on Vercel Blob (PUBLIC store).
 *
 * ⚠️ PUBLIC means anyone who has an image URL can view it (URLs are unguessable, but they
 * do get shared). So ONLY product/store photos go here. Never photos of kids or families,
 * IDs, receipts or documents. (Kids aren't even allowed photos: COPPA, see kid.ts.)
 * Writing still needs our secret, so only our server can add or delete files.
 *
 * Auth, two stores (owner 2026-12-15; why: ./blob-env.ts and docs/vendor/vercel-blob.md):
 *  - STORE app, ORIGINAL store, default names: we pass no token, so the SDK uses OIDC automatically (short-lived
 *    rotating token) when the store is connected to the project, and locally BLOB_READ_WRITE_TOKEN from .env.local.
 *  - ADMIN + FAMILY, MY_SANTA store: Vercel named the token MY_SANTA_READ_WRITE_TOKEN, which the SDK doesn't know,
 *    so put()/del() get it as `token` (blobWriteToken()). The token is read from the env at call time and only ever
 *    handed to the SDK: never logged, never returned, never sent to a browser.
 *  - Upload guard: after put(), the file's host must belong to a store this app can SHOW (blobStoreIds() →
 *    blobPublicHost, the same list next.config allows). Otherwise the picture would be saved but never display, so we
 *    delete it again and fail loudly instead of saving a broken picture.
 *
 * What uploadPublicImage() does to every file, and why:
 *  1. Size check (≤ 4 MB) before reading it all into memory.
 *  2. Real type check from the file's first bytes (JPEG/PNG/WebP only).
 *  3. Re-encode with sharp → WebP, max 1600px. This:
 *     - strips EXIF metadata, including the GPS location phones embed in photos
 *       (a photo taken at an owner's home would otherwise reveal their address),
 *     - destroys "polyglot" files (an image that is also valid HTML/JS),
 *     - applies the camera's rotation, and shrinks files for families on mobile data.
 *  4. Stores under a server-made name: <folder>/<ownerId>/<uuid>.webp. The uploader's
 *     filename is never used (no path tricks, no personal info in URLs).
 *
 * Deleting checks the pathname belongs to the expected folder AND owner, so one store
 * can't delete another store's photo by sending its pathname.
 */
import "server-only";
import { randomUUID } from "node:crypto";
import { del, put } from "@vercel/blob";
import sharp from "sharp";
import { blobStoreIds, blobWriteToken } from "./blob-env.ts";
import { blobPublicHost, MAX_IMAGE_BYTES, MAX_IMAGE_EDGE_PX, sniffImageType } from "./image-rules.ts";

/** Top-level folders. Add one here (and to PATHNAME_RE) for each new kind of image. */
export type ImageFolder = "items" | "stores";

export type StoredImage = {
  /** Public HTTPS URL to show in <Image>. */
  url: string;
  /** Blob pathname: what we keep to delete the file later. */
  pathname: string;
};

/** Reasons the user can fix. Show a translated message per code; never show raw errors. */
export type ImageUploadErrorCode = "empty" | "too_large" | "unsupported_type" | "unreadable";

export class ImageUploadError extends Error {
  // Plain field, not `constructor(readonly code)`: Node's type-stripping (used by our
  // tests) can't run TypeScript parameter properties.
  readonly code: ImageUploadErrorCode;
  constructor(code: ImageUploadErrorCode) {
    super(`Image upload rejected: ${code}`);
    this.code = code;
    this.name = "ImageUploadError";
  }
}

const OBJECT_ID_RE = /^[a-f0-9]{24}$/;
const PATHNAME_RE =
  /^(items|stores)\/([a-f0-9]{24})\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$/;

/** Decoding limit: stops "decompression bombs" (tiny file, gigantic pixel count). */
// 24 MP ≈ 6000x4000: covers phone cameras. Decoding can need several bytes per pixel (and a
// full copy for rotation), so a lower cap keeps one crafted upload from eating the memory
// shared by other requests on the same server instance (review hardening, 2026-11-05).
const MAX_INPUT_PIXELS = 24_000_000;

/** Files never change (new upload = new name), so browsers/CDN may cache them for a year. */
const ONE_YEAR_SECONDS = 60 * 60 * 24 * 365;

/**
 * `{ token }` only when the MY_SANTA token is set; otherwise `{}` so the SDK keeps its own order (OIDC, then
 * BLOB_READ_WRITE_TOKEN). Spread into put()/del() options. Never log the result.
 */
function tokenOption(): { token?: string } {
  const token = blobWriteToken();
  return token ? { token } : {};
}

/** Hosts this app may show pictures from = the same list next.config allows (blobImagesConfig(blobStoreIds())). */
function allowedBlobHosts(): string[] {
  return blobStoreIds()
    .map(blobPublicHost)
    .filter((h): h is string => !!h);
}

/**
 * Upload guard (exported for tests): keep an uploaded file only if its URL's host is one we can show. Otherwise try to
 * delete it (best effort: a failed delete must not hide the real problem) and throw. The message names the env
 * variables to fix and never contains a token, a URL or a store id.
 * Why this can happen: a token for one store with the store id of ANOTHER (or none) in this project, e.g. the token
 * was connected but MY_SANTA_STORE_ID wasn't. Without this check the item would save a picture that never loads.
 */
export async function keepOnlyShowableUpload(
  stored: StoredImage,
  { allowedHosts, remove }: { allowedHosts: readonly string[]; remove: (url: string) => Promise<void> },
): Promise<StoredImage> {
  let host: string | null = null;
  try {
    host = new URL(stored.url).hostname.toLowerCase();
  } catch {
    host = null;
  }
  if (host && allowedHosts.includes(host)) return stored;
  try {
    await remove(stored.url);
  } catch {
    // Nothing to add: the error below is what someone must act on. An orphan public file holds no personal data
    // (product pictures only) and has an unguessable name.
  }
  throw new Error(
    "uploadPublicImage: the upload went to a Blob store this app can't show pictures from (MY_SANTA_STORE_ID / BLOB_STORE_ID missing in this project); the file was deleted",
  );
}

/** Pure processing step (exported for tests): validate + re-encode. No network. */
export async function processImage(file: Blob): Promise<Buffer> {
  if (file.size === 0) throw new ImageUploadError("empty");
  if (file.size > MAX_IMAGE_BYTES) throw new ImageUploadError("too_large");

  const input = new Uint8Array(await file.arrayBuffer());
  if (!sniffImageType(input)) throw new ImageUploadError("unsupported_type");

  try {
    return await sharp(input, {
      limitInputPixels: MAX_INPUT_PIXELS,
      failOn: "error", // reject corrupt/truncated files instead of guessing
      autoOrient: true, // apply EXIF rotation before the metadata is dropped
    })
      .resize({
        width: MAX_IMAGE_EDGE_PX,
        height: MAX_IMAGE_EDGE_PX,
        fit: "inside",
        withoutEnlargement: true,
      })
      .webp({ quality: 82 })
      .toBuffer(); // sharp drops all metadata (EXIF/GPS/XMP) unless told to keep it
  } catch {
    throw new ImageUploadError("unreadable");
  }
}

/**
 * Snap a Gift (S4): a child's product photo, cleaned for the AI call and NEVER stored. In memory only: size check,
 * real-type check (magic bytes), decode with the same pixel cap, apply the camera rotation, shrink to `maxEdgePx`,
 * re-encode as JPEG (the AI's format). sharp drops all metadata (EXIF/GPS/XMP) here, a second time after the
 * browser's own canvas re-encode. The caller sends the result to @repo/vision and then lets it go out of scope.
 * Throws ImageUploadError (same codes as uploads) so the page can show a friendly "try another photo".
 */
export async function processVisionPhoto(file: Blob, { maxBytes, maxEdgePx }: { maxBytes: number; maxEdgePx: number }): Promise<Buffer> {
  if (file.size === 0) throw new ImageUploadError("empty");
  if (file.size > maxBytes) throw new ImageUploadError("too_large");
  const input = new Uint8Array(await file.arrayBuffer());
  if (!sniffImageType(input)) throw new ImageUploadError("unsupported_type");
  try {
    return await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: "error", autoOrient: true })
      .resize({ width: maxEdgePx, height: maxEdgePx, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 85, mozjpeg: true })
      .toBuffer();
  } catch {
    throw new ImageUploadError("unreadable");
  }
}

/**
 * Validate, clean and upload one image. Call ONLY after checking the signed-in user may
 * edit `ownerId` (e.g. requireRole + the item belongs to their store).
 */
export async function uploadPublicImage(
  file: Blob,
  { folder, ownerId }: { folder: ImageFolder; ownerId: string },
): Promise<StoredImage> {
  if (!OBJECT_ID_RE.test(ownerId)) throw new Error("uploadPublicImage: invalid ownerId");
  const body = await processImage(file);
  const result = await put(`${folder}/${ownerId}/${randomUUID()}.webp`, body, {
    access: "public",
    contentType: "image/webp",
    addRandomSuffix: false, // our UUID is already unique and unguessable
    allowOverwrite: false, // a name clash should fail loudly, never replace a file
    cacheControlMaxAge: ONE_YEAR_SECONDS,
    ...tokenOption(), // MY_SANTA store on admin/family; nothing on the store app (see header)
  });
  // Same token for the clean-up delete: it must reach the store the file was just written to.
  return keepOnlyShowableUpload(
    { url: result.url, pathname: result.pathname },
    { allowedHosts: allowedBlobHosts(), remove: (url) => del(url, tokenOption()) },
  );
}

/** True if `pathname` is one of ours AND belongs to this folder + owner. */
export function isOwnedImagePath(
  pathname: string,
  { folder, ownerId }: { folder: ImageFolder; ownerId: string },
): boolean {
  const m = PATHNAME_RE.exec(pathname);
  return !!m && m[1] === folder && m[2] === ownerId;
}

/**
 * Delete an image we stored. Refuses anything that isn't this owner's file.
 * Deleting a missing file is not an error (safe to retry). Note: the CDN may keep
 * serving a deleted image for up to ~1 minute.
 */
export async function deletePublicImage(
  pathname: string,
  owner: { folder: ImageFolder; ownerId: string },
  opts: { signal?: AbortSignal } = {},
): Promise<void> {
  if (!isOwnedImagePath(pathname, owner)) {
    throw new Error("deletePublicImage: pathname does not belong to this owner");
  }
  // `signal` (S7 review): lets a caller with a time budget stop del()'s built-in retries (up to 10, exponential
  // backoff). Note the SDK only checks it when the next attempt starts, so callers that must not wait ALSO race a timer
  // (photo-gift-cleanup's deleteWithDeadline).
  // The token (MY_SANTA store, family's clean-up) travels with the abort signal; with neither, the SDK's defaults.
  await del(pathname, { ...tokenOption(), ...(opts.signal ? { abortSignal: opts.signal } : {}) });
}
