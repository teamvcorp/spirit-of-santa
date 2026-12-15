import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";
import { blobImagesConfig } from "@repo/storage/image-rules";
import { blobStoreIds } from "@repo/storage/blob-env";
import { nextSecurityHeaders } from "@repo/lib/security-headers";

// Connects next-intl to ./i18n/request.ts (locale + messages per request).
const withNextIntl = createNextIntlPlugin("./i18n/request.ts");

const nextConfig: NextConfig = {
  // CSP, HSTS and friends on every response (Phase 8). Why + Stripe origins: docs/vendor/security-headers.md
  headers: () => nextSecurityHeaders(),
  // next/image may only load photos from our own public Blob stores, exact hosts only: BLOB_STORE_ID (original store)
  // and MY_SANTA_STORE_ID (Elf Shop pictures) via blob-env.ts; why two stores: docs/vendor/vercel-blob.md.
  images: blobImagesConfig(blobStoreIds()),
  experimental: {
    agentFeedback: true,
    // Store photo / item photo uploads go through Server Actions. Default limit is 1 MB;
    // images may be up to 4 MB (MAX_IMAGE_BYTES), and Vercel caps request bodies at 4.5 MB.
    serverActions: { bodySizeLimit: "4.5mb" },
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
