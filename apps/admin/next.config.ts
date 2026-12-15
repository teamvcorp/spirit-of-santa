import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";
import { blobImagesConfig } from "@repo/storage/image-rules";
import { blobStoreIds } from "@repo/storage/blob-env";
import { nextSecurityHeaders } from "@repo/lib/security-headers";
import { LOCALES } from "@repo/lib/locales";

/**
 * Fulfilment pages show children's first names and decrypted HOME addresses (sort labels, "To send"). Next already
 * marks these dynamic pages `private, no-store`; this states it explicitly (review 2026-12-15) so no browser, proxy or
 * CDN keeps a copy even if a page ever became partly static. Paths: "/fulfilment…" (English, no prefix) and
 * "/<locale>/fulfilment…" for every language.
 */
const NO_STORE_PATHS = ["", ...LOCALES.map((l) => `/${l}`)].flatMap((p) => [`${p}/fulfilment`, `${p}/fulfilment/:path*`]);
const noStoreHeaders = NO_STORE_PATHS.map((source) => ({ source, headers: [{ key: "Cache-Control", value: "no-store" }] }));

// Connects next-intl to ./i18n/request.ts (locale + messages per request).
const withNextIntl = createNextIntlPlugin("./i18n/request.ts");

const nextConfig: NextConfig = {
  // CSP, HSTS and friends on every response (Phase 8). Why + Stripe origins: docs/vendor/security-headers.md
  // + Cache-Control: no-store on the fulfilment pages (NO_STORE_PATHS above).
  headers: async () => [...(await nextSecurityHeaders()), ...noStoreHeaders],
  // next/image may only load photos from our own public Blob stores, exact hosts only: BLOB_STORE_ID (original store)
  // and MY_SANTA_STORE_ID (Elf Shop pictures) via blob-env.ts; why two stores: docs/vendor/vercel-blob.md.
  images: blobImagesConfig(blobStoreIds()),
  experimental: {
    agentFeedback: true,
  },
  cacheComponents: true,
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default withNextIntl(nextConfig);
