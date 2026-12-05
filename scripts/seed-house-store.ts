/**
 * Create Spirit of Santa's own HOUSE STORE, "Spirit of Santa Elf Shop" (Snap a Gift S1, docs/plans/photo-gifts.md),
 * if it doesn't exist yet. Photo gifts that Spirit of Santa buys online live there as ordinary items.
 *
 * SAFE ON PRODUCTION and idempotent: it only ever CREATES the store when it is missing; when it exists it changes
 * nothing and prints its id. A unique index makes a second house store impossible even if two runs overlap.
 *
 *   1. Make sure the indexes exist (prod has autoIndex off):  npm run db:sync-indexes
 *   2. PowerShell:
 *        $env:MONGODB_URI = "<the database URI>"; npm run db:seed-house-store; Remove-Item Env:MONGODB_URI
 *      or, against your local dev database:
 *        node --conditions=react-server --env-file=apps/admin/.env.local scripts/seed-house-store.ts
 *
 * Never prints the URI (it contains the password): only the database NAME.
 */
import { connectDb } from "@repo/db";
import { ensureHouseStore } from "@repo/stores/house-store";

async function main() {
  const conn = await connectDb();
  console.log(`[house-store] database: ${conn.connection.name}`);
  const r = await ensureHouseStore();
  console.log(`[house-store] ${r.status === "created" ? "created" : "already there (nothing changed)"}: ${r.storeId}`);
  await conn.disconnect();
}

main().catch((err: unknown) => {
  console.error("[house-store] failed:", err instanceof Error ? `${err.name}: ${err.message}` : "unknown");
  process.exit(1);
});
