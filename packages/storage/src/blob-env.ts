/**
 * Which Vercel Blob store an app writes to and which store hosts its pictures may come from (owner 2026-12-15).
 * Client-safe and pure (no imports, no Node APIs): next.config imports it at build time, and the tests pass a fake env.
 *
 * WHY two sets of names: we have TWO public Blob stores.
 *  - The ORIGINAL store, connected to the STORE app with Vercel's default names (BLOB_STORE_ID, BLOB_READ_WRITE_TOKEN,
 *    plus OIDC). Store-owned item and store pictures live there.
 *  - The MY_SANTA store, connected to ADMIN (and FAMILY) with the prefix "MY_SANTA" the owner chose in Vercel's
 *    "Connect Project" dialog, so Vercel named its variables MY_SANTA_READ_WRITE_TOKEN and MY_SANTA_STORE_ID.
 *    Elf Shop (house store) product pictures live there: admin uploads them, family deletes unused ones.
 * `@vercel/blob` only knows the default names, so for the MY_SANTA store we hand it the token ourselves.
 *
 * Neither function ever logs or returns anything but the env's own values; callers must never print the token.
 */

/** A plain map of env names to values (process.env, or a fake one in tests). */
export type EnvLike = Readonly<Record<string, string | undefined>>;

/** Blank or whitespace-only values count as "not set" (a hand-typed empty variable must not switch anything). */
const clean = (v: string | undefined): string | undefined => {
  const t = v?.trim();
  return t ? t : undefined;
};

/**
 * The read-write token to pass to put()/del() as `token`, or undefined.
 *  - Set (admin/family with the MY_SANTA connection): we pass it, and it wins over everything else. This matters on
 *    Vercel, where VERCEL_OIDC_TOKEN always exists and admin also has an older BLOB_STORE_ID: without the explicit
 *    token the SDK would try OIDC against the ORIGINAL store, which admin isn't connected to.
 *  - Undefined (the store app, local dev): we pass NOTHING, so the SDK keeps its normal order (OIDC + BLOB_STORE_ID,
 *    then BLOB_READ_WRITE_TOKEN). The store app is unchanged.
 */
export function blobWriteToken(env: EnvLike = process.env): string | undefined {
  return clean(env.MY_SANTA_READ_WRITE_TOKEN);
}

/**
 * Every Blob store id this app knows (not secrets): BLOB_STORE_ID (original store) and MY_SANTA_STORE_ID (MY_SANTA
 * store), blanks dropped, duplicates removed, in that order. Used for the next/image allow-list (blobImagesConfig)
 * and for the upload guard in images.ts (an uploaded file must be in a store whose pictures we can show).
 */
export function blobStoreIds(env: EnvLike = process.env): string[] {
  const ids = [clean(env.BLOB_STORE_ID), clean(env.MY_SANTA_STORE_ID)].filter((v): v is string => !!v);
  return [...new Set(ids)];
}
