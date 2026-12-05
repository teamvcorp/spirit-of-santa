/**
 * Deleting a child or a whole family (COPPA deletion right, Phase 8 slice 2a). SERVER-ONLY.
 *
 * Owner decision (2026-11-06): personal data goes NOW; the child's Christmas Magic goes to Spirit of Santa
 * (ledger "forfeit", like unfunded gifts at Dec 25); money records stay, anonymised.
 *
 * What happens to each kind of record (teaching note: deletion is a DESIGN, not a deleteMany):
 *  - Gifts not yet locked (active / fully_funded): released through the wish-list engine's ONE release path
 *    (releaseGiftInSession: escrow back, store's set-aside unit back to stock), then all the child's magic is
 *    forfeited to Spirit of Santa in one ledger row.
 *  - Gifts locked / shipped / delivered: a store is involved and is owed money, so the row STAYS (payouts read
 *    it). One child deleted: still delivered to the family. Whole family deleted: familyDeletedAt on all of the
 *    family's rows; the admin queue then says "keep for Spirit of Santa" instead of shipping.
 *  - Finished history rows (removed / unfunded): deleted.
 *  - Deeds (may hold free text), votes, the child: deleted. Live "pay later" text links for the deeds are
 *    switched off at Stripe first (the visitor's own consent record stays: it's theirs, 13-month rule).
 *  - Snap a Gift (S4-S7): the child's photo requests (AI product words, listing) and private gift items no remaining
 *    gift uses: deleted. Their seller-picture files: a "delete this file" note (PendingFileDelete) is written in the SAME
 *    transaction, then (after the commit) the files are deleted within a short time budget; whatever fails or is left
 *    over is retried by the daily clean-up until it works (S7 review: never lose the reference to a file).
 *  - Ledger (append-only) and Payment rows: kept; their kidId/familyId now point at nothing (anonymised).
 *  - Family (name, alias, address, PIN, consent record) and the parent's User + their email tokens: deleted.
 *  - AuditLog: kept (ids only, never names); one "kid.delete" / "family.delete" row records the deletion.
 * Tips arriving later for a deleted child are never credited: the webhook flags them for admin review.
 */
import "server-only";
import { ActionToken, AuditLog, connectDb, Deed, ensureLock, Family, Item, Kid, KidVote, PayLaterRequest, PendingFileDelete, PhotoGiftRequest, takeLock, Transaction, trusted, User, WishListItem, withTransaction, type DbSession } from "@repo/db";
import { normalizeObjectId } from "@repo/lib/ids";
import { getSeasonYear, startOfDayInZone } from "@repo/lib/season";
import { sendEmail } from "@repo/email";
import { closePayLaterForDeed } from "@repo/payments/pay-later-links";
import { sealJson, unsealJson } from "@repo/auth/sealed";
import { forgetNews, markNewsForDeletion } from "@repo/auth/news";
import { formatLongDate } from "@repo/lib/format";
import { DAY_MS } from "@repo/lib/time";
import { ADDRESS_KEY, deletionContactAad, familyAwaitingDelivery, type DeletionContact } from "@repo/wishlists/delivery";
import { AWAITING_DELIVERY } from "@repo/wishlists/rules";
import { FAMILY_NOTICE_RETRY_DAYS } from "@repo/wishlists/fulfilment";
import { familyAppOrigin } from "@repo/stores/urls";
import { releaseGiftInSession, type ReleasableGift } from "@repo/wishlists/engine";
import { ownFamilyId, type Parent } from "@repo/auth/family-owner";
import { PHOTO_GIFT_ERASE_FILE_BUDGET_MS } from "@repo/lib/limits";
import { flushPendingFileDeletes, type CleanupDeps } from "./photo-gift-cleanup.ts";

export type EraseKidResult = { ok: true } | { ok: false; error: "notFound" };

/** Same lock name deed creation uses (packages/deeds/src/deeds.ts): no deed can be added mid-deletion. */
const deedLock = (kidId: string) => `kid-deeds:${kidId}`;

/**
 * Switch off this child's live "pay later" text links at Stripe (a network call: can't be in the transaction).
 * Found through the visitor requests themselves (PayLaterRequest.kidId). Run BEFORE and AFTER the child's
 * transaction: pay-later creation doesn't take the deed lock, so a link made in between is caught afterwards.
 */
async function closeKidPayLater(kidId: string): Promise<void> {
  const deedIds = await PayLaterRequest.distinct("deedId", { kidId, active: true });
  for (const d of deedIds) await closePayLaterForDeed(String(d));
}

/**
 * Erase ONE child inside the caller's transaction. Idempotent per child (the forfeit has a unique key), and
 * every step is compare-and-set, so a concurrent change (a tip landing) aborts and the transaction retries.
 */
async function eraseKidInSession(kidId: string, familyId: string, actorUserId: string, session: DbSession, now: Date, pendingFiles: string[]): Promise<boolean> {
  await takeLock(deedLock(kidId), session);
  const kid = await Kid.findOne({ _id: kidId, familyId }).select("_id").session(session).lean();
  if (!kid) return false;

  // 1. Gifts not yet locked: release (escrow back to available, stock back to the store).
  const open = await WishListItem.find({ kidId, status: trusted({ $in: ["active", "fully_funded"] }) })
    .select("kidId familyId itemId status fundedCentipoints inventoryReserved seasonYear")
    .session(session)
    .lean<ReleasableGift[]>();
  // Escrow out of sync (the case that parks a gift at lock): the release's guard would throw on every retry and
  // block a COPPA deletion. Then drop the gift WITHOUT the impossible escrow move and log the shortfall instead.
  let shortfallCentipoints = 0;
  for (const w of open) {
    const k = await Kid.findOne({ _id: kidId }).select("escrowedCentipoints").session(session).lean();
    if ((k?.escrowedCentipoints ?? 0) >= w.fundedCentipoints) {
      await releaseGiftInSession(w, session, now);
    } else {
      shortfallCentipoints += w.fundedCentipoints;
      const r = await WishListItem.updateOne(
        { _id: String(w._id), status: w.status, fundedCentipoints: w.fundedCentipoints },
        { $set: { status: "removed", removedAt: now } },
        { session },
      );
      if (r.modifiedCount !== 1) throw new Error("wish list item changed during removal"); // the transaction retries
      // The store's set-aside unit still goes back (same as releaseGiftInSession), even though the escrow can't move.
      if (w.inventoryReserved) await Item.updateOne({ _id: String(w.itemId) }, { $inc: { inventory: 1 } }, { session });
    }
  }

  // 2. Locked or later: the store is involved (and owed) → the row always STAYS. Deleting ONE child of a family
  // that still exists: the gift still goes to the family's address (the "on its way" email is skipped: no child
  // name left to put in it). Whole family deleted: eraseFamily marks ALL its rows (also earlier-deleted children's).
  // Finished history (incl. the rows just released): nothing a store or the ledger needs.
  await WishListItem.deleteMany({ kidId, status: trusted({ $in: ["removed", "unfunded"] }) }, { session });

  // 3. The child's UNSPENT Christmas Magic goes to Spirit of Santa (one ledger row; unique key = never twice)
  // = available AFTER the releases above (they moved open gifts' points into available). Locked gifts' magic was
  // already SPENT at lock (Phase 8). Escrow still left now means the records disagree (old data before the
  // spend backfill, or a parked gift): never forfeited (it could count spent money twice), never blocking the
  // deletion (COPPA): logged for a human.
  const bal = await Kid.findOne({ _id: kidId }).select("availableCentipoints escrowedCentipoints").session(session).lean();
  const magic = bal?.availableCentipoints ?? 0;
  const escrowLeftCentipoints = bal?.escrowedCentipoints ?? 0;
  if (escrowLeftCentipoints > 0 || shortfallCentipoints > 0) {
    console.error("[families] deletion: escrow out of sync for a child (logged in the audit row)");
  }
  if (magic > 0) {
    await Transaction.create(
      [{ kidId, familyId, seasonYear: getSeasonYear(now), type: "forfeit", amountCentipoints: magic, idempotencyKey: `erase:${kidId}` }],
      { session },
    );
  }

  // 4. The child's own records.
  await Deed.deleteMany({ kidId }, { session });
  await KidVote.deleteMany({ kidId }, { session });
  // Snap a Gift requests (S4): AI descriptions of the child's photos. Nothing a store or the ledger needs (an ADDED
  // request's gift row above is what stays).
  await PhotoGiftRequest.deleteMany({ kidId }, { session });
  // S5 review (plan §11) + S7: the child's PRIVATE house-store items that no remaining gift row uses (approved but
  // never added, re-priced, opted out, or released just above) are DELETED, so nothing points at an erased child any
  // more (S5 only archived them). Their seller-picture files can't be deleted here (a network call), so a
  // PendingFileDelete note per file is written IN this transaction: the reference to the file can never be lost, even
  // if the Blob call after the commit fails or times out (S7 review). Files another item still shows (e.g. the public
  // Kids' favorite) stay. Items of locked or later gifts STAY active: fulfilment still needs them to buy and ship the
  // gift (the daily clean-up scrubs them once the gift is finished). Public favorites never carry a child id.
  const keptItemIds = (await WishListItem.distinct("itemId", { kidId }).session(session)).map(String);
  const unused = await Item.find({ privateForKidId: kidId, _id: trusted({ $nin: keptItemIds }) })
    .select("storeId photo.pathname")
    .session(session)
    .lean<{ _id: unknown; storeId: unknown; photo?: { pathname?: string } | null }[]>();
  if (unused.length) await Item.deleteMany({ _id: trusted({ $in: unused.map((i) => String(i._id)) }), privateForKidId: kidId }, { session });
  const notes = unused.flatMap((i) => (i.photo?.pathname ? [{ _id: String(i._id), pathname: i.photo.pathname, folder: "items" as const, ownerId: String(i.storeId), kidId }] : []));
  if (notes.length) await PendingFileDelete.insertMany(notes, { session });
  for (const n of notes) pendingFiles.push(n._id);
  await Kid.deleteOne({ _id: kidId, familyId }, { session });
  await AuditLog.create([{ actorUserId, action: "kid.delete", targetType: "kid", targetId: kidId, details: { forfeitedCentipoints: magic, giftsReleased: open.length, ...(unused.length ? { privateItemsDeleted: unused.length } : {}), ...(escrowLeftCentipoints > 0 ? { escrowLeftCentipoints } : {}), ...(shortfallCentipoints > 0 ? { shortfallCentipoints } : {}) } }], { session });
  return true;
}

/**
 * One child's erase transaction. Returns whether the child was erased + the ids of the file notes it wrote (only the
 * COMMITTED attempt's: a retried transaction starts with an empty list).
 */
async function eraseKidTx(kidId: string, familyId: string, actorUserId: string, now: Date): Promise<{ done: boolean; pendingFiles: string[] }> {
  let pendingFiles: string[] = [];
  const done = await withTransaction((session) => {
    pendingFiles = [];
    return eraseKidInSession(kidId, familyId, actorUserId, session, now, pendingFiles);
  });
  return { done, pendingFiles };
}

/**
 * Right after an erase committed: delete the seller-picture files its notes name, within PHOTO_GIFT_ERASE_FILE_BUDGET_MS
 * in TOTAL (the parent is waiting; a slow or broken Blob store must not hold up the COPPA deletion: S7 review). Never
 * fails the erase: every note not finished here stays for the daily clean-up, which retries it (loudly) until done.
 */
async function deleteErasedFiles(ids: string[], deps: CleanupDeps): Promise<void> {
  if (ids.length === 0) return;
  await flushPendingFileDeletes({ ids }, deps, { budgetMs: PHOTO_GIFT_ERASE_FILE_BUDGET_MS }).catch((e: unknown) =>
    console.error("[families] erase: picture clean-up left for the daily job:", e instanceof Error ? e.name : "unknown"),
  );
}

/**
 * Parent deletes ONE child (PIN-gated by the caller). Replaces the old deleteKid (which lost store payouts).
 * `deps` (tests / E2E only): a stand-in for the Blob delete of unused seller pictures + a shorter per-file deadline (S7).
 */
export async function eraseKid(parent: Parent, rawKidId: string, now = new Date(), deps: CleanupDeps = {}): Promise<EraseKidResult> {
  const kidId = normalizeObjectId(rawKidId);
  const fid = await ownFamilyId(parent);
  if (!kidId || !fid) return { ok: false, error: "notFound" };
  await connectDb();
  if (!(await Kid.exists({ _id: kidId, familyId: fid }))) return { ok: false, error: "notFound" };
  await closeKidPayLater(kidId);
  await ensureLock(deedLock(kidId));
  const { done, pendingFiles } = await eraseKidTx(kidId, fid, parent.id, now);
  await closeKidPayLater(kidId);
  await deleteErasedFiles(pendingFiles, deps);
  return done ? { ok: true } : { ok: false, error: "notFound" };
}

/** "deliverFirst" = keep only what delivery needs until the gifts arrive (default); "now" = delete everything now. */
export type EraseMode = "deliverFirst" | "now";
export type EraseFamilyResult = { ok: true; pending: false } | { ok: true; pending: true; deadline: Date } | { ok: false; error: "notFound" };

/**
 * Latest moment a closing family is finalised ("deliver, then delete"): the END of Jan 31 (Chicago time) after the
 * Christmas of its NEWEST gift still on its way (year-round season, owner 2026-11-07: gifts are held by the store
 * and shipped in December, so a deletion asked in March keeps the parent's email + address until that delivery).
 * Never later. Only PARENT data waits; children's data is deleted at once. LAWYER item: up to ~13 months (gift funded early Jan, deleted next day).
 * A deadline that is very close just means the next daily run finalises it (undelivered gifts → Spirit of Santa).
 * Pure (unit-tested). Replaces "45 days, capped at Jan 31", which forfeited held gifts and used the UTC year.
 */
export function deletionDeadline(newestGiftSeasonYear: number): Date {
  return new Date(startOfDayInZone(`${newestGiftSeasonYear + 1}-02-01`).getTime() - 1);
}

/**
 * Season of the family's newest gift still on its way, or null if none. eraseFamily asks AFTER the children are
 * erased (their fully funded, not-yet-locked gifts are released then), so the preview passes ONLY locked/shipped:
 * both must name the same gifts, or the page could promise a different date (review 2026-11-07).
 */
async function newestAwaitingSeason(fid: string, statuses: readonly (typeof AWAITING_DELIVERY)[number][] = AWAITING_DELIVERY): Promise<number | null> {
  const w = await WishListItem.findOne({ familyId: fid, status: trusted({ $in: [...statuses] }) })
    .sort({ seasonYear: -1 })
    .select("seasonYear")
    .lean<{ seasonYear: number }>();
  return w?.seasonYear ?? null;
}

/** A delivery address that actually DECRYPTS (a stored but unreadable one can't ship anything). */
async function usableAddress(fid: string): Promise<boolean> {
  const f = await Family.findById(fid).select("+deliveryAddressEnc").lean<{ deliveryAddressEnc?: string }>();
  return Boolean(f?.deliveryAddressEnc && unsealJson(f.deliveryAddressEnc, fid, ADDRESS_KEY));
}

/**
 * Delete the WHOLE family account (the caller has checked: PIN unlocked, password re-entered, confirm word).
 * Child by child (each its own transaction, retry-safe): children's data is ALWAYS deleted now.
 *
 * Then, owner decision 2026-11-07 ("deliver, then delete"): if a paid gift is still on its way, the family has a
 * readable delivery address and the parent chose "deliverFirst", the family is cut down to familyName + address
 * + an encrypted contact (email, language), the sign-in account is deleted, every family action refuses it, and
 * finalizeClosingFamilies deletes the rest once the gifts are delivered (at the latest by deletionDeadline).
 * Otherwise everything is deleted now and Spirit of Santa keeps gifts already with a store (familyDeletedAt).
 * If anything fails half-way the parent can simply try again: finished children are gone, the rest continue.
 */
export async function eraseFamily(parent: Parent, opts: { mode?: EraseMode } & CleanupDeps = {}, now = new Date()): Promise<EraseFamilyResult> {
  const fid = await ownFamilyId(parent);
  if (!fid) return { ok: false, error: "notFound" };
  await connectDb();
  const user = await User.findOne({ _id: parent.id, familyId: fid }).select("email locale").lean();
  if (!user) return { ok: false, error: "notFound" };
  const locale = user.locale ?? "en";

  const kids = await Kid.find({ familyId: fid }).select("_id").lean();
  const pendingFiles: string[] = [];
  for (const k of kids) {
    const kidId = String(k._id);
    await closeKidPayLater(kidId);
    await ensureLock(deedLock(kidId));
    pendingFiles.push(...(await eraseKidTx(kidId, fid, parent.id, now)).pendingFiles);
    await closeKidPayLater(kidId);
  }
  // ONE time budget for every child's picture files (not one per child): bounded however many children there are.
  await deleteErasedFiles(pendingFiles, { deleteImage: opts.deleteImage, fileTimeoutMs: opts.fileTimeoutMs });

  const giftSeason = await newestAwaitingSeason(fid);
  // Jan 31 is a hard cap (owner): a late gift of an older season whose deadline has PASSED can't be delivered
  // first (review 2026-11-07: never store a closing family with an expired deadline / email a past date).
  const deadline = giftSeason === null ? null : deletionDeadline(giftSeason);
  const deliver = (opts.mode ?? "deliverFirst") === "deliverFirst" && deadline !== null && deadline.getTime() > now.getTime() && (await usableAddress(fid));
  if (deliver && deadline) {
    const contactEnc = sealJson({ email: user.email, locale } satisfies DeletionContact, deletionContactAad(fid), ADDRESS_KEY);
    await withTransaction(async (session) => {
      // A child added in the meantime (another device)? Refuse to orphan it: the parent retries.
      if (await Kid.exists({ familyId: fid }).session(session)) throw new Error("family still has children");
      const fam = await Family.findOne({ _id: fid, ownerUserId: parent.id, deletionRequestedAt: null })
        .select("+deliveryAddressEnc familyName deliveryAddressUpdatedAt ownerUserId")
        .session(session)
        .lean<{ _id: unknown; ownerUserId: unknown; familyName: string; deliveryAddressEnc?: string; deliveryAddressUpdatedAt?: Date }>();
      if (!fam?.deliveryAddressEnc) throw new Error("family changed during deletion");
      // ALLOW-LIST, not a list of fields to clear: the record is REBUILT with only what delivery needs, so
      // nothing (alias, ZIP, PIN, consent record, notification settings, …) can be forgotten.
      await Family.collection.replaceOne(
        { _id: fam._id as never },
        {
          ownerUserId: fam.ownerUserId as never, // kept (unique field); the user it points to is deleted below
          familyName: fam.familyName,
          deliveryAddressEnc: fam.deliveryAddressEnc,
          deliveryAddressUpdatedAt: fam.deliveryAddressUpdatedAt ?? now,
          deletionRequestedAt: now,
          deletionDeadline: deadline,
          deletionContactEnc: contactEnc,
          updatedAt: now,
        },
        { session },
      );
      // The sign-in goes NOW: every session is refused at its next check, old reset links die, and the email is
      // free to sign up again. The contact above is all that's kept.
      await ActionToken.deleteMany({ email: user.email }, { session });
      await markNewsForDeletion(user.email, session); // off the news list too (finished below / by the daily job)
      await User.deleteOne({ _id: parent.id }, { session });
      await AuditLog.create([{ actorUserId: parent.id, action: "family.delete_requested", targetType: "family", targetId: fid, details: { children: kids.length, mode: "deliverFirst", deadline } }], { session });
    });
    await sendEmail({
      to: user.email,
      locale,
      template: "accountDeletionStarted",
      values: { link: `${familyAppOrigin()}/`, date: formatLongDate(deadline, locale) },
      idempotencyKey: `deletion-started/${fid}`,
    }).catch((e: unknown) => console.error("[families] deletion-started email failed:", e instanceof Error ? e.message : "unknown"));
    await forgetNewsLater(user.email);
    return { ok: true, pending: true, deadline };
  }

  await withTransaction(async (session) => {
    if (await Kid.exists({ familyId: fid }).session(session)) throw new Error("family still has children");
    // Nobody left to send gifts to: every gift a store still holds or sent us for this family (incl. children
    // deleted earlier one by one) is kept by Spirit of Santa; the store is still paid (rows stay).
    await WishListItem.updateMany(
      { familyId: fid, status: trusted({ $in: ["locked", "shipped", "delivered"] }), familyDeletedAt: null },
      { $set: { familyDeletedAt: now } },
      { session },
    );
    await Family.deleteOne({ _id: fid, ownerUserId: parent.id }, { session });
    await ActionToken.deleteMany({ email: user.email }, { session });
    await markNewsForDeletion(user.email, session);
    await User.deleteOne({ _id: parent.id }, { session });
    await AuditLog.create([{ actorUserId: parent.id, action: "family.delete", targetType: "family", targetId: fid, details: { children: kids.length, mode: opts.mode ?? "deliverFirst" } }], { session });
  });
  await sendEmail({ to: user.email, locale, template: "accountDeleted", values: { link: `${familyAppOrigin()}/` }, idempotencyKey: `account-deleted/${fid}` }).catch((e: unknown) =>
    console.error("[families] account-deleted email failed:", e instanceof Error ? e.message : "unknown"),
  );
  await forgetNewsLater(user.email);
  return { ok: true, pending: false };
}

/** Remove the deleted parent from the news list (Resend) now; a failure is retried by the daily job (forgetAt). */
async function forgetNewsLater(email: string) {
  await forgetNews(email).catch((e: unknown) => console.error("[families] news list removal failed (retried daily):", e instanceof Error ? e.message : "unknown"));
}

export type FinalizeResult = { finalized: number; byCap: number; waiting: number; failed: number };

/**
 * Daily (money cron, AFTER the delivery emails): delete closing families whose gifts have all arrived and whose
 * "on its way" email was sent or given up, or that reached deletionDeadline (then any gift still on its way is
 * kept by Spirit of Santa; stores are still paid). Safe to run twice: the second run finds nothing.
 */
export async function finalizeClosingFamilies(now = new Date(), opts: { timeBudgetMs?: number } = {}): Promise<FinalizeResult> {
  await connectDb();
  const out: FinalizeResult = { finalized: 0, byCap: 0, waiting: 0, failed: 0 };
  const startedAt = Date.now();
  const budget = opts.timeBudgetMs ?? 60_000;
  // ALL closing families, OVERDUE FIRST (earliest deadline first; a missing one sorts first and counts as
  // overdue), streamed: a fixed page of 500 let waiting families hide overdue ones (review 2026-11-07), keeping
  // addresses past the promised date. A time budget leaves room for the rest of the daily job; tomorrow continues.
  const cursor = Family.find({ deletionRequestedAt: trusted({ $ne: null }) })
    .select("+deletionContactEnc deletionDeadline")
    .sort({ deletionDeadline: 1, _id: 1 })
    .lean<{ _id: unknown; deletionDeadline?: Date; deletionContactEnc?: string }>()
    .cursor();
  const noticeWindowStart = new Date(now.getTime() - FAMILY_NOTICE_RETRY_DAYS * DAY_MS);
  for await (const f of cursor) {
    if (Date.now() - startedAt > budget) break;
    const fid = String(f._id);
    const cap = !f.deletionDeadline || now.getTime() >= f.deletionDeadline.getTime();
    if (!cap) {
      if (await familyAwaitingDelivery(fid)) {
        out.waiting += 1;
        continue;
      }
      // Its "on its way" email is still being tried (daily retry window): wait, it needs the contact.
      const noticePending = await WishListItem.exists({ familyId: fid, status: "delivered", familyNotifiedAt: null, familyNoticeSkippedAt: null, deliveredAt: trusted({ $gt: noticeWindowStart }) });
      if (noticePending) {
        out.waiting += 1;
        continue;
      }
    }
    const contact = f.deletionContactEnc ? unsealJson<DeletionContact>(f.deletionContactEnc, deletionContactAad(fid), ADDRESS_KEY) : null;
    try {
      const done = await withTransaction(async (session) => {
        const still = await Family.exists({ _id: fid, deletionRequestedAt: trusted({ $ne: null }) }).session(session);
        if (!still) return false; // another run finished it
        if (cap) {
          await WishListItem.updateMany(
            { familyId: fid, status: trusted({ $in: ["locked", "shipped"] }), familyDeletedAt: null },
            { $set: { familyDeletedAt: now } },
            { session },
          );
        }
        await Family.deleteOne({ _id: fid }, { session });
        await AuditLog.create([{ action: "family.delete_finalized", targetType: "family", targetId: fid, details: { by: cap ? "cap" : "delivered" } }], { session });
        return true;
      });
      if (!done) continue;
      out.finalized += 1;
      if (cap) out.byCap += 1;
      if (contact) {
        await sendEmail({ to: contact.email, locale: contact.locale, template: "accountDeleted", values: { link: `${familyAppOrigin()}/` }, idempotencyKey: `account-deleted/${fid}` }).catch((e: unknown) =>
          console.error("[families] account-deleted email failed:", e instanceof Error ? e.message : "unknown"),
        );
      }
    } catch (e) {
      out.failed += 1;
      console.error("[families] closing family not finalised (retried tomorrow):", e instanceof Error ? e.name : "unknown");
    }
  }
  return out;
}

export type ErasePreview = {
  children: number;
  magicCentipoints: number;
  /** Gifts already with a store (locked / shipped). */
  giftsOnTheirWay: number;
  /** A readable delivery address is on file, so "deliver, then delete" is possible. */
  canDeliverFirst: boolean;
  /** When "deliver, then delete" would delete everything at the latest (deletionDeadline), or null. */
  deliverBy: Date | null;
  /** Gifts are on their way but their Jan 31 deadline has already passed: they can't be delivered first. */
  tooLate: boolean;
};

/** What deleting the family would do, shown BEFORE the parent confirms (read-only). */
export async function erasePreview(parent: Parent): Promise<ErasePreview | null> {
  const fid = await ownFamilyId(parent);
  if (!fid) return null;
  await connectDb();
  // Same rule as the deletion: available + what open (not yet locked) gifts hold. Never the escrow of gifts
  // already locked with a store (that magic was spent).
  const [kids, open, giftsOnTheirWay, address, giftSeason] = await Promise.all([
    Kid.find({ familyId: fid }).select("availableCentipoints").lean(),
    WishListItem.find({ familyId: fid, status: trusted({ $in: ["active", "fully_funded"] }) }).select("fundedCentipoints").lean(),
    WishListItem.countDocuments({ familyId: fid, status: trusted({ $in: ["locked", "shipped"] }) }),
    usableAddress(fid),
    newestAwaitingSeason(fid, ["locked", "shipped"]),
  ]);
  const magicCentipoints =
    kids.reduce((sum, k) => sum + (k.availableCentipoints ?? 0), 0) + open.reduce((sum, w) => sum + (w.fundedCentipoints ?? 0), 0);
  const deliverBy = giftSeason === null ? null : deletionDeadline(giftSeason);
  const tooLate = deliverBy !== null && deliverBy.getTime() <= Date.now();
  return { children: kids.length, magicCentipoints, giftsOnTheirWay, canDeliverFirst: giftsOnTheirWay > 0 && address && !tooLate, deliverBy: tooLate ? null : deliverBy, tooLate };
}
