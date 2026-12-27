/**
 * "Request from Santa": the daily clean-up and the deletion steps (docs/plans/browser-extension.md). SERVER-ONLY.
 * Everything that ends or deletes a PageRequest / linked browser without a parent's answer is in this one file.
 */
import "server-only";
import { AuditLog, connectDb, ExtensionDevice, ExtensionLinkCode, PageRequest, takeLock, trusted, withTransaction, type DbSession } from "@repo/db";
import { PAGE_REQUEST_JOB_LIMIT, PAGE_REQUEST_RETENTION_DAYS, PAGE_REQUEST_WAITING_DAYS } from "@repo/lib/limits";
import { pageRequestsLock } from "@repo/lib/page-requests";
import { newestLiveSnapYear, oldestLiveSnapYear, snapExpiryCutoff } from "@repo/lib/photo-gifts";
import type { SeasonState } from "@repo/lib/season";
import { DAY_MS } from "@repo/lib/time";
import { getSeasonState } from "@repo/stores/season";

export type PageRequestCleanup = { expired: number; purged: number; failed: number };

/**
 * Daily job.
 *  1. Close requests no parent answered: waited PAGE_REQUEST_WAITING_DAYS, or their season is over (on Dec 1 every
 *     request of this Christmas closes: lists are fixed). The same season rules as Snap a Gift, from the same helpers,
 *     so both close at the same moment. Early ones (Dec 26-31) belong to next Christmas and stay.
 *  2. Delete closed ones past their date: a backup for the TTL index, which production only has after db:sync-indexes.
 * Tests only: `familyIds` limits it (shared dev database), `seasonState` replaces the stored season.
 */
export async function cleanUpPageRequests(now = new Date(), { familyIds, seasonState }: { familyIds?: string[]; seasonState?: SeasonState } = {}): Promise<PageRequestCleanup> {
  await connectDb();
  const season = seasonState ?? (await getSeasonState(now));
  const scope = familyIds ? { familyId: trusted({ $in: familyIds }) } : {};
  const branches: Record<string, unknown>[] = [
    { seasonYear: trusted({ $lt: oldestLiveSnapYear(season) }) },
    { seasonYear: trusted({ $gt: newestLiveSnapYear(season) }) },
  ];
  const cutoff = season.phase === "open" ? snapExpiryCutoff(season.year, PAGE_REQUEST_WAITING_DAYS, now) : null;
  if (cutoff) branches.push({ seasonYear: season.year, createdAt: trusted({ $lt: cutoff }) });

  const rows = await PageRequest.find({ ...scope, status: "waiting", $or: branches }).sort({ createdAt: 1 }).limit(PAGE_REQUEST_JOB_LIMIT).select("_id").lean<{ _id: unknown }[]>();
  let expired = 0;
  let failed = 0;
  for (const { _id } of rows) {
    const id = String(_id);
    try {
      const closed = await withTransaction(async (session) => {
        // Compare-and-set on "waiting": a parent answering at this very moment wins or loses cleanly, never both.
        const r = await PageRequest.updateOne(
          { _id: id, status: "waiting" },
          { $set: { status: "expired", closedAt: now, purgeAt: new Date(now.getTime() + PAGE_REQUEST_RETENTION_DAYS * DAY_MS) } },
          { session, runValidators: true },
        );
        if (r.modifiedCount !== 1) return false;
        await AuditLog.create([{ action: "page_request.expire", targetType: "page_request", targetId: id }], { session });
        return true;
      });
      if (closed) expired += 1;
    } catch (e) {
      failed += 1; // one bad row must not stop the rest; tomorrow's run tries it again
      console.error("[page-requests] expire failed (retried tomorrow):", e instanceof Error ? e.name : "unknown");
    }
  }
  // Old sign-ins of linked browsers: their times would show when a child was online, so they don't stay.
  for (const [at, hash] of [["tokenExpiresAt", "tokenHash"], ["challengeExpiresAt", "challengeHash"]] as const) {
    await ExtensionDevice.updateMany({ ...scope, [at]: trusted({ $lte: now }) }, { $unset: { [at]: "", [hash]: "" } });
  }
  const purged = (await PageRequest.deleteMany({ ...scope, status: trusted({ $ne: "waiting" }), purgeAt: trusted({ $lte: now }) })).deletedCount ?? 0;
  return { expired, purged, failed };
}

export type PageEraseCounts = { pageRequestsDeleted: number; browsersChanged: number; browsersDeleted: number };

/**
 * A child is being deleted (inside the erase transaction; the caller made the lock row first with ensureLock): delete
 * the child's requests, take the child off linked browsers and unused codes, and delete the ones left with no child.
 */
export async function erasePageDataForKid(kidId: string, familyId: string, session: DbSession): Promise<PageEraseCounts> {
  await takeLock(pageRequestsLock(familyId), session);
  // One after the other on purpose: never two operations at once on one transaction.
  const requests = await PageRequest.deleteMany({ kidId, familyId }, { session });
  const changed = await ExtensionDevice.updateMany({ familyId, kidIds: kidId }, { $pull: { kidIds: kidId } }, { session });
  const deleted = await ExtensionDevice.deleteMany({ familyId, kidIds: trusted({ $size: 0 }) }, { session });
  // A code lives for minutes: simply cancel any that names this child.
  await ExtensionLinkCode.deleteMany({ familyId, kidIds: kidId }, { session });
  return { pageRequestsDeleted: requests.deletedCount ?? 0, browsersChanged: changed.modifiedCount, browsersDeleted: deleted.deletedCount ?? 0 };
}

/** The whole family is being deleted (same rules as above): everything goes, so every linked browser stops working. */
export async function erasePageDataForFamily(familyId: string, session: DbSession): Promise<{ pageRequestsDeleted: number; browsersDeleted: number }> {
  await takeLock(pageRequestsLock(familyId), session);
  const requests = await PageRequest.deleteMany({ familyId }, { session });
  const devices = await ExtensionDevice.deleteMany({ familyId }, { session });
  await ExtensionLinkCode.deleteMany({ familyId }, { session });
  return { pageRequestsDeleted: requests.deletedCount ?? 0, browsersDeleted: devices.deletedCount ?? 0 };
}
