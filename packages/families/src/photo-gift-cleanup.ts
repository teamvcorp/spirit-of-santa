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
 *  4. (S7 review) The request's data was also COPIED onto the child's PRIVATE gift item at approval (retailer, product
 *     link, product key, the AI's age band, the seller's picture). Once the request is gone (steps 1/2, or an erase) and
 *     no gift still needs the item (no wish row before "delivered" / "removed" / "unfunded"):
 *       - item on NO wish row (never added, re-priced copy, rejected, opted out): DELETED (picture file first);
 *       - item behind a finished gift: SCRUBBED: picture file deleted, retailer / link / key / age band / request id
 *         removed, archived. Only the gift's name and price stay, as for every gift in the child's gift history
 *         (the Privacy Policy says so), until the child or the account is deleted.
 *     So the request's copy can never outlive the request (the reviewer's "the item keeps it forever" finding).
 *  3. The seller's product PICTURE of a PRIVATE gift item that is archived and that no wish-list row uses is deleted
 *     early (the request may still be inside its 30 days), unless another item (the public Kids' favorite shares the
 *     same file) still shows it. The item then forgets the file.
 *  5. (S7 review) Picture files whose item an ERASE already deleted (PendingFileDelete notes, written in the erase's own
 *     transaction) are deleted, retried every day until it works.
 *
 * Every deletion is audited (`photo_gift.purge`, no actor = the system; ids and enums only, never product words).
 * Each step handles at most PHOTO_GIFT_PURGE_PER_RUN rows per run, and all picture deletes together get at most
 * PHOTO_GIFT_PURGE_BUDGET_MS (each one at most PHOTO_GIFT_FILE_DELETE_TIMEOUT_MS): bounded work inside the money cron,
 * tomorrow continues (`incomplete`). Blob deletes are network calls: they never run inside a transaction, and a failed
 * one is retried tomorrow.
 *
 * Teaching note: the order "delete the FILE first, then forget it" matters. If the file delete fails, the item (or the
 * pending note) still points at it and tomorrow's run tries again. The other order could leave a file nothing points at
 * (never deleted: a privacy leak that no job would ever find).
 */
import "server-only";
import { AuditLog, connectDb, Item, PendingFileDelete, PhotoGiftRequest, toObjectId, trusted, WishListItem } from "@repo/db";
import { PHOTO_GIFT_FILE_DELETE_TIMEOUT_MS, PHOTO_GIFT_PURGE_BUDGET_MS, PHOTO_GIFT_PURGE_PER_RUN, PHOTO_GIFT_RETENTION_DAYS } from "@repo/lib/limits";
import { PHOTO_GIFT_CLOSED_STATUSES } from "@repo/lib/photo-gifts";
import { DAY_MS } from "@repo/lib/time";
import { deletePublicImage, isOwnedImagePath } from "@repo/storage/images";

/**
 * Deletes one stored picture file. Injectable: tests and the E2E never touch the real Blob store. `signal` aborts the
 * real SDK's retries when our deadline passes (a stand-in may ignore it: the deadline below still applies).
 */
export type DeleteImage = (pathname: string, owner: { folder: "items"; ownerId: string }, opts: { signal: AbortSignal }) => Promise<void>;
/** `fileTimeoutMs` (tests only): a shorter per-file deadline than PHOTO_GIFT_FILE_DELETE_TIMEOUT_MS. */
export type CleanupDeps = { deleteImage?: DeleteImage; fileTimeoutMs?: number };

/** Wish-list statuses after which a gift no longer needs its request or its item's buying details. */
const GIFT_DONE_STATUSES = ["delivered", "removed", "unfunded"] as const;

const retentionFrom = (d: Date) => new Date(d.getTime() + PHOTO_GIFT_RETENTION_DAYS * DAY_MS);

type AuditStep =
  | "scheduled"
  | "deleted"
  | "picture_deleted"
  | "picture_unlinked"
  | "picture_unlinked_foreign_path"
  | "item_deleted"
  | "item_scrubbed"
  | "erased_item_picture_deleted"
  | "erased_item_picture_kept_shared"
  | "erased_item_picture_foreign_path";

async function auditPurge(targetType: "photo_gift_request" | "item", targetId: string, details: { step: AuditStep } & Record<string, unknown>): Promise<void> {
  await AuditLog.create({ action: "photo_gift.purge", targetType, targetId, details });
}

/** A delete that ran past its deadline (counted as failed; retried tomorrow). */
class FileDeleteTimeoutError extends Error {
  override name = "FileDeleteTimeoutError";
}

/** Time budget shared by every picture delete of one run. */
type Clock = { startedAt: number; budgetMs: number };
const msLeft = (c: Clock) => c.budgetMs - (Date.now() - c.startedAt);

/**
 * ONE file delete that can never take longer than min(per-file timeout, what is left of the budget). Why a race and not
 * just the abort signal: @vercel/blob only looks at the signal when its next retry STARTS, and the backoff wait before
 * it can be minutes. The timer rejects on time; the abort then stops the SDK's next retry in the background.
 */
async function deleteWithDeadline(pathname: string, storeId: string, deps: CleanupDeps, maxMs: number): Promise<void> {
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const call = (deps.deleteImage ?? deletePublicImage)(pathname, { folder: "items", ownerId: storeId }, { signal: ctrl.signal });
  call.catch(() => {}); // a rejection AFTER our deadline must not become an unhandled rejection (it is already counted)
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ctrl.abort();
      reject(new FileDeleteTimeoutError());
    }, Math.max(1, Math.min(deps.fileTimeoutMs ?? PHOTO_GIFT_FILE_DELETE_TIMEOUT_MS, maxMs)));
  });
  try {
    await Promise.race([call, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * What happened to a picture file: deleted; "shared" = another item still shows it (kept: only forget it here);
 * "foreign" = its path is outside the item's own store folder (never deleted: defence in depth, hand-made data);
 * "failed" = the delete threw or ran out of time (keep the reference, retry tomorrow); "noTime" = budget used up.
 */
type FileOutcome = "deleted" | "shared" | "foreign" | "failed" | "noTime";

async function deleteFileIfUnused(pathname: string, storeId: string, exceptItemId: string | null, deps: CleanupDeps, clock: Clock): Promise<FileOutcome> {
  const shared = await Item.exists({ ...(exceptItemId ? { _id: trusted({ $ne: exceptItemId }) } : {}), "photo.pathname": pathname });
  if (shared) return "shared";
  if (!isOwnedImagePath(pathname, { folder: "items", ownerId: storeId })) {
    console.error("[photo-gifts] picture path outside its store folder: not deleted (see the purge audit row)");
    return "foreign";
  }
  const left = msLeft(clock);
  if (left <= 0) return "noTime";
  try {
    await deleteWithDeadline(pathname, storeId, deps, left);
    return "deleted";
  } catch (e) {
    console.error("[photo-gifts] picture delete failed (retried tomorrow):", e instanceof Error ? e.name : "unknown");
    return "failed";
  }
}

export type PictureCounts = { deleted: number; unlinked: number; failed: number; foreign: number };
export type ErasedFilesResult = { deleted: number; kept: number; failed: number; foreign: number; incomplete: boolean };

export type PurgeResult = {
  /** Added requests whose gift was sent (or left the list): purge date set now. */
  scheduled: number;
  /** Requests deleted by this run (their purge date had passed; the TTL index usually beats us to it). */
  deleted: number;
  /** Closed requests that had no purge date (should not happen): given one now. */
  dated: number;
  /** Private items whose request is gone: deleted (on no wish row) / scrubbed (behind a finished gift). */
  items: { deleted: number; scrubbed: number };
  /**
   * Picture files of private items: deleted / only un-linked (another item still uses the file) / failed (kept linked,
   * retried tomorrow) / foreign (path outside the store's folder: un-linked but NOT deleted; the audit row has the path
   * so a human can delete it by hand).
   */
  pictures: PictureCounts;
  /** Picture files of items an erase already deleted (PendingFileDelete notes). */
  erasedFiles: ErasedFilesResult;
  /** The time budget ran out before every picture was handled (tomorrow continues; not a failure). */
  incomplete: boolean;
};

/**
 * Delete the picture files of items an ERASE deleted (step 5; also called by the erase right after its commit with
 * `ids` = its own notes and a short budget). A note is removed only once its file is gone, or another item still shows
 * the file (that item's own clean-up owns it), or the path is foreign (audited with the path, never deleted by us).
 */
export async function flushPendingFileDeletes(
  scope: { ids?: string[]; kidIds?: string[] },
  deps: CleanupDeps = {},
  { limit = PHOTO_GIFT_PURGE_PER_RUN, budgetMs = PHOTO_GIFT_PURGE_BUDGET_MS, clock }: { limit?: number; budgetMs?: number; clock?: Clock } = {},
): Promise<ErasedFilesResult> {
  const out: ErasedFilesResult = { deleted: 0, kept: 0, failed: 0, foreign: 0, incomplete: false };
  if (limit <= 0 || (scope.ids && scope.ids.length === 0)) return out;
  await connectDb();
  const c = clock ?? { startedAt: Date.now(), budgetMs };
  const notes = await PendingFileDelete.find({
    ...(scope.ids ? { _id: trusted({ $in: scope.ids }) } : {}),
    ...(scope.kidIds ? { kidId: trusted({ $in: scope.kidIds }) } : {}),
  })
    .select("pathname ownerId")
    .sort({ createdAt: 1 })
    .limit(limit)
    .lean<{ _id: unknown; pathname: string; ownerId: unknown }[]>();
  for (const n of notes) {
    const id = String(n._id);
    const outcome = await deleteFileIfUnused(n.pathname, String(n.ownerId), null, deps, c);
    if (outcome === "noTime") {
      out.incomplete = true;
      break;
    }
    if (outcome === "failed") {
      out.failed += 1;
      await PendingFileDelete.updateOne({ _id: id }, { $inc: { attempts: 1 }, $set: { lastTriedAt: new Date() } });
      continue;
    }
    const d = await PendingFileDelete.deleteOne({ _id: id });
    if (d.deletedCount !== 1) continue; // another run (the erase, or a parallel cron) finished this note
    if (outcome === "deleted") out.deleted += 1;
    else if (outcome === "shared") out.kept += 1;
    else out.foreign += 1;
    const step = outcome === "deleted" ? "erased_item_picture_deleted" : outcome === "shared" ? "erased_item_picture_kept_shared" : "erased_item_picture_foreign_path";
    await auditPurge("item", id, { step, ...(outcome === "foreign" ? { pathname: n.pathname } : {}) });
  }
  return out;
}

/**
 * THE daily clean-up (family /api/cron/money). Safe to run twice: every write is a compare-and-set, and a second run
 * finds nothing left to do. `limit` = rows per step (0 = do nothing; tests). `kidIds` (tests / E2E only, like
 * expirePhotoGifts): only these children's requests, private items and erase notes, so a test never touches other data.
 * `budgetMs` (tests): total time for picture deletes (default PHOTO_GIFT_PURGE_BUDGET_MS).
 */
export async function purgePhotoGiftData(
  now = new Date(),
  { limit = PHOTO_GIFT_PURGE_PER_RUN, kidIds, budgetMs = PHOTO_GIFT_PURGE_BUDGET_MS, ...deps }: CleanupDeps & { limit?: number; kidIds?: string[]; budgetMs?: number } = {},
): Promise<PurgeResult> {
  await connectDb();
  const out: PurgeResult = {
    scheduled: 0,
    deleted: 0,
    dated: 0,
    items: { deleted: 0, scrubbed: 0 },
    pictures: { deleted: 0, unlinked: 0, failed: 0, foreign: 0 },
    erasedFiles: { deleted: 0, kept: 0, failed: 0, foreign: 0, incomplete: false },
    incomplete: false,
  };
  if (limit <= 0) return out;
  const clock: Clock = { startedAt: Date.now(), budgetMs };
  // Aggregations don't cast ids (toObjectId); find/update filters do, but need trusted() around the operator.
  const kids = kidIds?.map(toObjectId);
  const scopeFind = kidIds ? { kidId: trusted({ $in: kidIds }) } : {};
  const scopeAgg = kids ? { kidId: { $in: kids } } : {};
  const privateScope = kids ? { $in: kids } : { $ne: null };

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

  // 4. Private items whose REQUEST IS GONE and that no unfinished gift needs: deleted (no wish row) or scrubbed.
  // Matching on `photoRequestId` doubles as the "not done yet" marker: the scrub removes it, so a scrubbed item is never
  // scanned again. No wish row can appear meanwhile: the engine adds a private item only through the photo gate, which
  // needs the (now deleted) request; an ordinary add refuses private items.
  const orphaned = await Item.aggregate<{ _id: unknown; storeId: unknown; photoRequestId: unknown; pathname?: string; rows: number }>([
    { $match: { privateForKidId: privateScope, photoRequestId: { $type: "objectId" } } },
    { $lookup: { from: PhotoGiftRequest.collection.name, localField: "photoRequestId", foreignField: "_id", as: "req", pipeline: [{ $project: { _id: 1 } }] } },
    { $match: { req: { $size: 0 } } },
    { $lookup: { from: WishListItem.collection.name, localField: "_id", foreignField: "itemId", as: "w", pipeline: [{ $project: { status: 1 } }] } },
    // Every row finished (an empty list matches too): no row whose status is NOT a finished one.
    { $match: { w: { $not: { $elemMatch: { status: { $nin: [...GIFT_DONE_STATUSES] } } } } } },
    { $sort: { _id: 1 } },
    { $limit: limit },
    { $project: { storeId: 1, photoRequestId: 1, pathname: "$photo.pathname", rows: { $size: "$w" } } },
  ]);
  const failedThisRun = new Set<string>();
  for (const it of orphaned) {
    const itemId = String(it._id);
    let picture: FileOutcome | "none" = "none";
    if (typeof it.pathname === "string") {
      picture = await deleteFileIfUnused(it.pathname, String(it.storeId), itemId, deps, clock);
      if (picture === "noTime") {
        out.incomplete = true;
        break;
      }
      if (picture === "failed") {
        out.pictures.failed += 1; // the item keeps pointing at the file: tomorrow tries again
        failedThisRun.add(itemId); // step 3 below must not try (and wait on) the same file again in this run
        continue;
      }
    }
    // Compare-and-set on what we checked (same request id, same picture or still none).
    const cas = { _id: itemId, photoRequestId: String(it.photoRequestId), "photo.pathname": it.pathname ?? null };
    const changed =
      it.rows === 0
        ? (await Item.deleteOne(cas)).deletedCount === 1
        : (await Item.updateOne(cas, { $set: { status: "archived" }, $unset: { photo: "", retailer: "", productUrl: "", productKey: "", ageGrade: "", photoRequestId: "" } })).modifiedCount === 1;
    if (!changed) continue;
    if (it.rows === 0) out.items.deleted += 1;
    else out.items.scrubbed += 1;
    countPicture(out.pictures, picture);
    await auditPurge("item", itemId, { step: it.rows === 0 ? "item_deleted" : "item_scrubbed", picture, ...(picture === "foreign" ? { pathname: it.pathname } : {}) });
  }

  // 3. Pictures of ARCHIVED private gift items that no wish-list row uses (S6 left these for S7). The request may still
  // be inside its 30 days (step 4 deletes the item itself once it is gone); the picture goes now.
  const items = out.incomplete
    ? []
    : await Item.aggregate<{ _id: unknown; storeId: unknown; pathname: string }>([
        { $match: { privateForKidId: privateScope, status: "archived", "photo.pathname": { $type: "string" } } },
        { $lookup: { from: WishListItem.collection.name, localField: "_id", foreignField: "itemId", as: "w", pipeline: [{ $limit: 1 }, { $project: { _id: 1 } }] } },
        { $match: { w: { $size: 0 } } },
        { $limit: limit },
        { $project: { storeId: 1, pathname: "$photo.pathname" } },
      ]);
  for (const it of items) {
    const itemId = String(it._id);
    if (failedThisRun.has(itemId)) continue;
    const picture = await deleteFileIfUnused(it.pathname, String(it.storeId), itemId, deps, clock);
    if (picture === "noTime") {
      out.incomplete = true;
      break;
    }
    if (picture === "failed") {
      out.pictures.failed += 1; // the item keeps pointing at it: tomorrow tries again
      continue;
    }
    // Compare-and-set on what we checked (still archived, same file): un-archived meanwhile = left alone.
    const u = await Item.updateOne({ _id: itemId, status: "archived", "photo.pathname": it.pathname }, { $unset: { photo: "" } });
    if (u.modifiedCount !== 1) continue;
    countPicture(out.pictures, picture);
    const step = picture === "deleted" ? "picture_deleted" : picture === "shared" ? "picture_unlinked" : "picture_unlinked_foreign_path";
    await auditPurge("item", itemId, { step, ...(picture === "foreign" ? { pathname: it.pathname } : {}) });
  }

  // 5. Files of items an erase already deleted (its notes). Shares the run's time budget.
  if (!out.incomplete) {
    out.erasedFiles = await flushPendingFileDeletes(kidIds ? { kidIds } : {}, deps, { limit, clock });
    if (out.erasedFiles.incomplete) out.incomplete = true;
  }
  return out;
}

/** Tally one picture outcome that was followed by a successful item write. */
function countPicture(p: PictureCounts, outcome: FileOutcome | "none"): void {
  if (outcome === "deleted") p.deleted += 1;
  else if (outcome === "shared") p.unlinked += 1;
  else if (outcome === "foreign") p.foreign += 1;
}
