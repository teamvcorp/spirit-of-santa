/**
 * Snap a Gift S7: the privacy CLEAN-UP (docs/plans/photo-gifts.md "Clean-up"; lawyer-packet §5c). SERVER-ONLY.
 *
 * What it guarantees (the Privacy Policy "Snap a Gift" section promises exactly this, PHOTO_GIFT_RETENTION_DAYS days):
 *  1. A CLOSED request (rejected / expired / cancelled) is deleted PHOTO_GIFT_RETENTION_DAYS after it closed. Normally the
 *     TTL index on `purgeAt` does it (MongoDB checks about once a minute). The daily job ALSO deletes due rows itself, so
 *     the promise holds even if the index were missing on a new database (prod needs `npm run db:sync-indexes`).
 *  2. An ADDED request (it keeps the admin-only product link the buyer needs) is kept until its gift is SENT to the
 *     family (wish row "delivered"), or the gift left the list (released / dropped / row gone); THEN it gets
 *     purgeAt = sent day (or today) + PHOTO_GIFT_RETENTION_DAYS, and step 1 deletes it on that day.
 *  3. The seller's product PICTURE (a Blob file) of a PRIVATE gift item that is archived (never added, re-priced,
 *     opted out, erased) and that no wish-list row uses is deleted, unless another item (the public Kids' favorite
 *     shares the same file) still shows it. The item then forgets the file.
 *
 * Every deletion is audited (`photo_gift.purge`, no actor = the system; ids and enums only, never product words).
 * Each step handles at most PHOTO_GIFT_PURGE_PER_RUN rows per run (bounded work inside the money cron; tomorrow continues).
 * Blob deletes are network calls: they never run inside a transaction, and a failed one is simply retried tomorrow.
 *
 * Teaching note: the order "delete the FILE first, then forget it on the item" matters. If the file delete fails, the
 * item still points at it and tomorrow's run tries again. The other order could leave a file nothing points at (never
 * deleted: a privacy leak that no job would ever find).
 */
import "server-only";
import { AuditLog, connectDb, Item, PhotoGiftRequest, toObjectId, trusted, WishListItem } from "@repo/db";
import { PHOTO_GIFT_PURGE_PER_RUN, PHOTO_GIFT_RETENTION_DAYS } from "@repo/lib/limits";
import { PHOTO_GIFT_CLOSED_STATUSES } from "@repo/lib/photo-gifts";
import { DAY_MS } from "@repo/lib/time";
import { deletePublicImage, isOwnedImagePath } from "@repo/storage/images";

/** Deletes one stored picture file. Injectable: tests and the E2E never touch the real Blob store. */
export type DeleteImage = (pathname: string, owner: { folder: "items"; ownerId: string }) => Promise<void>;
export type CleanupDeps = { deleteImage?: DeleteImage };

/** A picture an item used: its Blob pathname + the store folder it lives in (items/<storeId>/…). */
export type PictureRef = { pathname: string; storeId: string };

/** Wish-list statuses after which an ADDED request is no longer needed to buy or ship the gift. */
const GIFT_DONE_STATUSES = ["delivered", "removed", "unfunded"] as const;

const retentionFrom = (d: Date) => new Date(d.getTime() + PHOTO_GIFT_RETENTION_DAYS * DAY_MS);

async function auditPurge(targetType: "photo_gift_request" | "item", targetId: string, details: Record<string, unknown>): Promise<void> {
  await AuditLog.create({ action: "photo_gift.purge", targetType, targetId, details });
}

/**
 * Delete the picture files in `refs` that NO item points at any more (best effort, one by one). Used after an erase
 * (the child's never-used private items were deleted in its transaction) and by step 3 below.
 * Returns counts only. A file still used by another item (the public Kids' favorite shares the approval's picture)
 * is kept. A pathname outside the item's own store folder is never deleted (isOwnedImagePath; defence in depth).
 */
export async function deletePicturesNoItemUses(refs: readonly PictureRef[], deps: CleanupDeps = {}): Promise<{ deleted: number; kept: number; failed: number }> {
  const out = { deleted: 0, kept: 0, failed: 0 };
  const seen = new Set<string>();
  for (const r of refs) {
    if (seen.has(r.pathname)) continue;
    seen.add(r.pathname);
    if (!isOwnedImagePath(r.pathname, { folder: "items", ownerId: r.storeId }) || (await Item.exists({ "photo.pathname": r.pathname }))) {
      out.kept += 1;
      continue;
    }
    try {
      await (deps.deleteImage ?? deletePublicImage)(r.pathname, { folder: "items", ownerId: r.storeId });
      out.deleted += 1;
    } catch (e) {
      out.failed += 1;
      console.error("[photo-gifts] picture delete failed (orphaned file, check Blob):", e instanceof Error ? e.name : "unknown");
    }
  }
  return out;
}

export type PurgeResult = {
  /** Added requests whose gift was sent (or left the list): purge date set now. */
  scheduled: number;
  /** Requests deleted by this run (their purge date had passed; the TTL index usually beats us to it). */
  deleted: number;
  /** Closed requests that had no purge date (should not happen): given one now. */
  dated: number;
  /** Private items whose picture file was deleted / only un-linked (another item still uses the file). */
  pictures: { deleted: number; unlinked: number; failed: number };
};

/**
 * THE daily clean-up (family /api/cron/money). Safe to run twice: every write is a compare-and-set, and a second run
 * finds nothing left to do. `limit` = rows per step (0 = do nothing; tests). `kidIds` (tests / E2E only, like
 * expirePhotoGifts): only these children's requests and private items, so a test never touches other data.
 */
export async function purgePhotoGiftData(now = new Date(), { limit = PHOTO_GIFT_PURGE_PER_RUN, kidIds, ...deps }: CleanupDeps & { limit?: number; kidIds?: string[] } = {}): Promise<PurgeResult> {
  await connectDb();
  const out: PurgeResult = { scheduled: 0, deleted: 0, dated: 0, pictures: { deleted: 0, unlinked: 0, failed: 0 } };
  if (limit <= 0) return out;
  // Aggregations don't cast ids (toObjectId); find/update filters do, but need trusted() around the operator.
  const kids = kidIds?.map(toObjectId);
  const scopeFind = kidIds ? { kidId: trusted({ $in: kidIds }) } : {};
  const scopeAgg = kids ? { kidId: { $in: kids } } : {};

  // 2. ADDED requests whose gift is done with. One aggregate finds only those (a $lookup on the gift row), so requests
  // still waiting to be bought/shipped are never scanned again and again (no starvation of the batch).
  const done = await PhotoGiftRequest.aggregate<{ _id: unknown; w: { status: string; deliveredAt?: Date }[] }>([
    { $match: { status: "added", purgeAt: null, ...scopeAgg } },
    { $lookup: { from: WishListItem.collection.name, localField: "wishListItemId", foreignField: "_id", as: "w", pipeline: [{ $project: { status: 1, deliveredAt: 1 } }] } },
    { $match: { $or: [{ w: { $size: 0 } }, { "w.status": { $in: [...GIFT_DONE_STATUSES] } }] } },
    { $sort: { createdAt: 1 } },
    { $limit: limit },
    { $project: { w: 1 } },
  ]);
  for (const r of done) {
    const gift = r.w[0];
    // Sent: the clock starts on the day it was sent (plan §11); released / gone: today.
    const from = gift?.status === "delivered" && gift.deliveredAt ? gift.deliveredAt : now;
    const purgeAt = retentionFrom(from);
    const id = String(r._id);
    const u = await PhotoGiftRequest.updateOne({ _id: id, status: "added", purgeAt: null }, { $set: { purgeAt } });
    if (u.modifiedCount !== 1) continue; // another run got there first
    out.scheduled += 1;
    await auditPurge("photo_gift_request", id, { step: "scheduled", gift: gift?.status ?? "gone", purgeAt });
  }

  // 1b. A closed request without a purge date (old data / a missed write): it gets one from its close day.
  const undated = await PhotoGiftRequest.find({ status: trusted({ $in: [...PHOTO_GIFT_CLOSED_STATUSES] }), purgeAt: null, ...scopeFind }).select("closedAt updatedAt").limit(limit).lean();
  for (const r of undated) {
    const from = r.closedAt ?? r.updatedAt ?? now;
    const u = await PhotoGiftRequest.updateOne({ _id: String(r._id), purgeAt: null }, { $set: { purgeAt: retentionFrom(from), ...(r.closedAt ? {} : { closedAt: from }) } });
    if (u.modifiedCount === 1) out.dated += 1;
  }

  // 1. Delete every request whose purge date has passed (backup for the TTL index). Each deletion audited.
  const due = await PhotoGiftRequest.find({ purgeAt: trusted({ $lte: now }), ...scopeFind }).select("status").sort({ purgeAt: 1 }).limit(limit).lean();
  for (const r of due) {
    const id = String(r._id);
    const d = await PhotoGiftRequest.deleteOne({ _id: id, purgeAt: trusted({ $lte: now }) });
    if (d.deletedCount !== 1) continue; // the TTL index deleted it meanwhile
    out.deleted += 1;
    await auditPurge("photo_gift_request", id, { step: "deleted", status: r.status });
  }

  // 3. Pictures of ARCHIVED private gift items that no wish-list row uses (S6 left these for S7).
  const items = await Item.aggregate<{ _id: unknown; storeId: unknown; pathname: string }>([
    { $match: { privateForKidId: kids ? { $in: kids } : { $ne: null }, status: "archived", "photo.pathname": { $type: "string" } } },
    { $lookup: { from: WishListItem.collection.name, localField: "_id", foreignField: "itemId", as: "w", pipeline: [{ $limit: 1 }, { $project: { _id: 1 } }] } },
    { $match: { w: { $size: 0 } } },
    { $limit: limit },
    { $project: { storeId: 1, pathname: "$photo.pathname" } },
  ]);
  for (const it of items) {
    const itemId = String(it._id);
    const storeId = String(it.storeId);
    // Another item (the public Kids' favorite, or a re-priced copy) still shows this file: only forget it here.
    const shared = await Item.exists({ _id: trusted({ $ne: itemId }), "photo.pathname": it.pathname });
    if (!shared) {
      if (!isOwnedImagePath(it.pathname, { folder: "items", ownerId: storeId })) {
        // Never delete a file outside the item's own store folder (hand-made data): just un-link it, loudly.
        console.error("[photo-gifts] picture path outside its store folder: un-linked, not deleted");
      } else {
        try {
          await (deps.deleteImage ?? deletePublicImage)(it.pathname, { folder: "items", ownerId: storeId });
        } catch (e) {
          out.pictures.failed += 1; // the item keeps pointing at it: tomorrow tries again
          console.error("[photo-gifts] picture delete failed (retried tomorrow):", e instanceof Error ? e.name : "unknown");
          continue;
        }
      }
    }
    // Compare-and-set on what we checked (still archived, same file): un-archived meanwhile = left alone.
    const u = await Item.updateOne({ _id: itemId, status: "archived", "photo.pathname": it.pathname }, { $unset: { photo: "" } });
    if (u.modifiedCount !== 1) continue;
    if (shared) out.pictures.unlinked += 1;
    else out.pictures.deleted += 1;
    await auditPurge("item", itemId, { step: shared ? "picture_unlinked" : "picture_deleted" });
  }
  return out;
}
