import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";
import { blobImagesConfig } from "@repo/storage/image-rules";
import { blobStoreIds } from "@repo/storage/blob-env";
import { nextSecurityHeaders } from "@repo/lib/security-headers";

// Connects next-intl to ./i18n/request.ts (locale + messages per request).
const withNextIntl = createNextIntlPlugin("./i18n/request.ts");

const nextConfig: NextConfig = {
  // CSP, HSTS and friends on every response (Phase 8). Why + Stripe origins: docs/vendor/security-headers.md
  // stripe: true = this app embeds Stripe Checkout. serviceWorker: true = the push-only /sw.js (good-deed reminders,
  // docs/vendor/web-push.md): worker-src 'self' + /sw.js served no-cache.
  // camera: true = the live barcode scanner on the Snap a Gift page may ask for the camera (this site only).
  headers: () => nextSecurityHeaders({ stripe: true, serviceWorker: true, camera: true }),
  // next/image may only load photos from our own public Blob stores, exact hosts only: BLOB_STORE_ID (original store)
  // and MY_SANTA_STORE_ID (Elf Shop pictures) via blob-env.ts; why two stores: docs/vendor/vercel-blob.md.
  images: blobImagesConfig(blobStoreIds()),
  experimental: {
    agentFeedback: true,
    // Snap a Gift (S4): the child's photo goes through a Server Action. Default limit is 1 MB; the browser shrinks the
    // photo to ≤1568 px JPEG (usually well under 1 MB) and the server refuses anything over PHOTO_GIFT_MAX_BYTES (2 MB).
    serverActions: { bodySizeLimit: "2.5mb" },
  },
  // `next dev` prints every Server Action call WITH its arguments by default. Here those arguments can be a phone's push
  // address + encryption keys (good-deed reminders), a home address or a child's name, so we turn that printing off:
  // our own code logs outcomes by kind only (docs/vendor/web-push.md "Logging").
  logging: { serverFunctions: false },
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
