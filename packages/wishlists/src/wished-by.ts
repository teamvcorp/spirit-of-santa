/**
 * S6 Kids' favorites: "Wished by N kids" = how many DISTINCT children want one PRODUCT this season. SERVER-ONLY,
 * read-only. ONE counting rule for the family gift browser, the gift page and the admin's "Most wished" page.
 *
 * A product = Item.productKey (@repo/lib/photo-gifts productKey: retailer + canonical link). One toy may exist as many
 * house items: each asking child's PRIVATE copy plus the one PUBLIC listing. A child counts once per product if they
 *  - have any house item of that product on their wish list (a counting status: active … delivered), OR
 *  - have an APPROVED photo request for it (pending_parent / ready_needs_magic / added: the elves priced it).
 *
 * PRIVACY (owner, hard rule): families only ever see the TOTAL, and only from PHOTO_GIFT_FAVORITE_MIN_COUNT up
 * (publicWishedBy). Never who, never which family; the requesting child's private item stays private (it is only
 * counted, never listed). The admin page sees totals too, never names.
 *
 * Cache (family pages only): totals are reused for FAVORITE_COUNT_CACHE_MS per exact set of products, so a busy gift
 * browser doesn't run the count on every page view. A new product set (a new favorite) is a new cache entry, so it
 * never waits for an old one to expire. The admin page always asks fresh.
 */
import "server-only";
import { createHash } from "node:crypto";
import { connectDb, Item, PhotoGiftRequest, toObjectId, trusted, WishListItem } from "@repo/db";
import { FAVORITE_COUNT_CACHE_MS, PHOTO_GIFT_FAVORITE_MIN_COUNT } from "@repo/lib/limits";
import { PHOTO_GIFT_APPROVED_STATUSES } from "@repo/lib/photo-gifts";
import { getHouseStoreId } from "@repo/stores/house-store";
import { CAP_STATUSES } from "./rules.ts";

/** The total a FAMILY may see: the count from the minimum up, else null (show nothing at all). */
export function publicWishedBy(n: number): number | null {
  return n >= PHOTO_GIFT_FAVORITE_MIN_COUNT ? n : null;
}

/** A safety stop only, far above the shop's size: a key left out here would count as 0 ("Most wished" ranks ALL gifts). */
const MAX_KEYS = 20_000;
const CACHE_MAX_ENTRIES = 100;
const cache = new Map<string, { at: number; counts: Map<string, number> }>();

/**
 * Distinct children per product key for `year`. `fresh` skips the cache (admin page, tests). Unknown keys → 0.
 * The house store id scopes everything: a partner item can never carry a key, but it is checked anyway.
 */
export async function wishedByCounts(rawKeys: string[], year: number, { fresh = false }: { fresh?: boolean } = {}): Promise<Map<string, number>> {
  const keys = [...new Set(rawKeys.filter((k) => typeof k === "string" && k.length > 0))].sort().slice(0, MAX_KEYS);
  const out = new Map<string, number>(keys.map((k) => [k, 0]));
  if (keys.length === 0) return out;
  // Hashed: thousands of product keys would otherwise be kept as one long text per cache entry.
  const cacheKey = createHash("sha256").update(`${year}|${keys.join("\n")}`).digest("base64url");
  const hit = cache.get(cacheKey);
  if (!fresh && hit && Date.now() - hit.at < FAVORITE_COUNT_CACHE_MS) return new Map(hit.counts);
  await connectDb();
  const houseId = await getHouseStoreId();
  if (!houseId) return out;
  const items = await Item.find({ storeId: houseId, seasonYear: year, productKey: trusted({ $in: keys }) })
    .select("_id productKey")
    .lean<{ _id: unknown; productKey: string }[]>();
  const keyOf = new Map(items.map((i) => [String(i._id), i.productKey]));
  const ids = [...keyOf.keys()];
  if (ids.length > 0) {
    const [listed, approved] = await Promise.all([
      // aggregate doesn't cast ids: real ObjectIds (toObjectId). Distinct (item, child) pairs.
      WishListItem.aggregate<{ _id: { item: unknown; kid: unknown } }>([
        // surprise ≠ true: the engine never lets a surprise take a house item today; this keeps it so if that changes
        // (a surprise must never move a total a child can see: same rule as catalog wishedByStages).
        { $match: { itemId: { $in: ids.map(toObjectId) }, seasonYear: year, status: { $in: [...CAP_STATUSES] }, surprise: { $ne: true } } },
        { $group: { _id: { item: "$itemId", kid: "$kidId" } } },
      ]),
      PhotoGiftRequest.find({ itemId: trusted({ $in: ids }), status: trusted({ $in: [...PHOTO_GIFT_APPROVED_STATUSES] }) })
        .select("kidId itemId")
        .lean<{ kidId: unknown; itemId: unknown }[]>(),
    ]);
    const kidsOf = new Map<string, Set<string>>();
    const add = (itemId: unknown, kidId: unknown) => {
      const key = keyOf.get(String(itemId));
      if (!key) return;
      const set = kidsOf.get(key) ?? new Set<string>();
      set.add(String(kidId));
      kidsOf.set(key, set);
    };
    for (const r of listed) add(r._id.item, r._id.kid);
    for (const r of approved) add(r.itemId, r.kidId);
    for (const [k, set] of kidsOf) out.set(k, set.size);
  }
  if (cache.size >= CACHE_MAX_ENTRIES) cache.clear(); // tiny and simple: a full cache just starts over
  cache.set(cacheKey, { at: Date.now(), counts: new Map(out) });
  return out;
}
