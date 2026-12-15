// MY_SANTA store (owner 2026-12-15): which token/store ids an app uses. Pure, fake env only (no real secrets here).
import { test } from "node:test";
import assert from "node:assert/strict";
import { blobStoreIds, blobWriteToken } from "../src/blob-env.ts";

test("blobWriteToken: the MY_SANTA token when set, otherwise undefined (SDK keeps OIDC / BLOB_READ_WRITE_TOKEN)", () => {
  assert.equal(blobWriteToken({ MY_SANTA_READ_WRITE_TOKEN: "vercel_blob_rw_fake" }), "vercel_blob_rw_fake");
  assert.equal(blobWriteToken({ MY_SANTA_READ_WRITE_TOKEN: "  vercel_blob_rw_fake \n" }), "vercel_blob_rw_fake");
  // The default name is NEVER returned: the store app must keep the SDK's own order (OIDC first).
  assert.equal(blobWriteToken({ BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_default" }), undefined);
  assert.equal(blobWriteToken({}), undefined);
  assert.equal(blobWriteToken({ MY_SANTA_READ_WRITE_TOKEN: "" }), undefined);
  assert.equal(blobWriteToken({ MY_SANTA_READ_WRITE_TOKEN: "   " }), undefined);
});

test("blobStoreIds: both stores, blanks dropped, duplicates once, original store first", () => {
  assert.deepEqual(blobStoreIds({ BLOB_STORE_ID: "store_orig", MY_SANTA_STORE_ID: "store_santa" }), ["store_orig", "store_santa"]);
  assert.deepEqual(blobStoreIds({ BLOB_STORE_ID: "store_orig" }), ["store_orig"]);
  assert.deepEqual(blobStoreIds({ MY_SANTA_STORE_ID: " store_santa " }), ["store_santa"]);
  assert.deepEqual(blobStoreIds({ BLOB_STORE_ID: "store_same", MY_SANTA_STORE_ID: "store_same" }), ["store_same"]);
  assert.deepEqual(blobStoreIds({ BLOB_STORE_ID: "", MY_SANTA_STORE_ID: "  " }), []);
  assert.deepEqual(blobStoreIds({}), []);
});
