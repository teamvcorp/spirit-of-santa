/**
 * "Do we know what this barcode is?", asked WHILE the child is still holding the box (owner 2026-12-26: "the upc should
 * be checked in real time ... if it is not found in the moment we should prompt for a picture"). SERVER-ONLY.
 *
 * Cheapest first: (1) a toy in our own Elf Shop has the number; (2) an earlier request already looked it up; (3) one
 * lookup at UPCitemdb, inside its free limits. null = nobody can say (unknown number, limit reached, their site down).
 * The caller then asks for a picture, so EVERY request that is saved can be identified later: an outage never lets an
 * unknown number through. Only the number goes out, and their words stay an admin-only hint (never shown to a child).
 */
import "server-only";
import { hitRateLimit } from "@repo/auth/rate-limit";
import { connectDb, PhotoGiftRequest, trusted } from "@repo/db";
import { UPC_LOOKUP_PER_DAY, UPC_LOOKUP_PER_MINUTE } from "@repo/lib/limits";
import { barcodeHolders } from "./elf-shop.ts";
import type { UpcLookup } from "./upc-lookup.ts";

const DAY_SECONDS = 24 * 3600;

/** What to store on the request's `ai` ({} = our own shop item: the admin queue already shows which one). */
export type KnownUpc = { upcTitle?: string; upcBrand?: string; upcCheckedAt?: Date };

/** `upc` MUST be a `checkedBarcode` result. `lookup` = the real UPCitemdb call or a test double. */
export async function identifyUpc(upc: string, lookup: (upc: string) => Promise<UpcLookup>, now = new Date()): Promise<KnownUpc | null> {
  await connectDb();
  if ((await barcodeHolders([upc], now)).size > 0) return {};
  const before = await PhotoGiftRequest.findOne({ "ai.upc": upc, "ai.upcTitle": trusted({ $exists: true, $ne: "" }) })
    .select("ai.upcTitle ai.upcBrand")
    .lean<{ ai: { upcTitle: string; upcBrand?: string } }>();
  if (before) return { upcTitle: before.ai.upcTitle, upcBrand: before.ai.upcBrand ?? "", upcCheckedAt: now };
  // Same two guards as the admin's "Find it": their burst rule, and our daily stop before theirs.
  if (!(await hitRateLimit("upclookup:minute", UPC_LOOKUP_PER_MINUTE, 60)) || !(await hitRateLimit("upclookup:all", UPC_LOOKUP_PER_DAY, DAY_SECONDS))) return null;
  const l = await lookup(upc);
  return l.kind === "found" && l.title ? { upcTitle: l.title, upcBrand: l.brand, upcCheckedAt: now } : null;
}
