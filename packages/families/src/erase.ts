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
 *  - Good-deed offers + requests (deed helpers H5): deleting a CHILD deletes the offers/requests that name only that
 *    child (with their "confirm your request" links), takes the child off offers that also name brothers or sisters,
 *    and off every helper's list of children. Deleting the FAMILY deletes all its helpers, offers and requests and
 *    their links. A helper's or requester's own NEWS consent is theirs, not the family's: it stays (see
 *    eraseFamilyHelpersInSession).
 *  - Good-deed reminder phones (2026-12-21): deleting a CHILD takes the child off every phone and deletes a phone left
 *    reminding nobody; deleting the FAMILY deletes all its phones (with the push address and keys).
 *  - "Request from Santa" (docs/plans/browser-extension.md): deleting a CHILD deletes the child's web page requests and
 *    takes the child off linked browsers (one left with no child is unlinked); deleting the FAMILY deletes them all.
 *  - Ledger (append-only) and Payment rows: kept; their kidId/familyId now point at nothing (anonymised).
 *  - Family (name, alias, address, PIN, consent record) and the parent's User + their email tokens: deleted.
 *  - AuditLog: kept (ids only, never names); one "kid.delete" / "family.delete" row records the deletion.
 * Tips arriving later for a deleted child are never credited: the webhook flags them for admin review.
 */
import "server-only";
import { ActionToken, AuditLog, connectDb, Deed, DeedOffer, ensureLock, Family, FamilyHelper, Item, Kid, KidVote, PayLaterRequest, PendingFileDelete, PhotoGiftRequest, PushDevice, takeLock, Transaction, trusted, User, WishListItem, withTransaction, type DbSession } from "@repo/db";
import { DEED_HELPER_LOCKS } from "@repo/lib/deed-offers";
import { pushDevicesLock } from "@repo/lib/reminders";
import { pageRequestsLock } from "@repo/lib/page-requests";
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
import { erasePageDataForFamily, erasePageDataForKid } from "./page-request-cleanup.ts";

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
 * Deed helpers H5: create (OUTSIDE the transaction: ensureLock can't run inside one) the lock rows a child's erase
 * takes, so nothing naming this child can be added while it is being deleted: the child's public-request lock
 * (createPublicRequest + the confirm click) and the post lock of every helper allowed to post for this child
 * (createHelperOffer). Returns those helper ids (the transaction takes their locks).
 */
async function prepareKidOfferLocks(kidId: string, familyId: string): Promise<string[]> {
  await ensureLock(DEED_HELPER_LOCKS.kidRequests(kidId));
  await ensureLock(pushDevicesLock(familyId)); // good-deed reminders: see erasePhonesForKidInSession
  await ensureLock(pageRequestsLock(familyId)); // web page requests + linked browsers: see erasePageDataForKid
  const helperIds = (await FamilyHelper.distinct("_id", { familyId, kidIds: kidId })).map(String);
  for (const h of helperIds) await ensureLock(DEED_HELPER_LOCKS.helperOffers(h));
  return helperIds;
}

type KidOfferCounts = { offersDeleted: number; offersChanged: number; helpersChanged: number };

/**
 * Deed helpers H5: this child's good-deed offers and requests, inside the child's erase transaction.
 *  - Offers that name ONLY this child (every public request names one child; a helper may name one or more):
 *    DELETED, whatever their status (the deed, the place, a requester's contact details are all about this child's
 *    plans), together with the "confirm your request" links of those requests (they hold the requester's email).
 *  - Offers that also name brothers or sisters: only this child's id is taken off (they may still do it).
 *  - Every helper of the family: this child is taken off the children they may post for.
 * "Only this child" = names this child and has no second entry (`kidIds.1` missing); checked in the same snapshot as
 * the $pull below, so an offer is either deleted or keeps at least one other child (never an offer naming nobody).
 */
async function eraseKidOffersInSession(kidId: string, familyId: string, session: DbSession): Promise<KidOfferCounts> {
  const only = (await DeedOffer.distinct("_id", { familyId, kidIds: kidId, "kidIds.1": trusted({ $exists: false }) }).session(session)).map(String);
  if (only.length) {
    await ActionToken.deleteMany({ purpose: "deed_request_confirm", offerId: trusted({ $in: only }) }, { session });
    await DeedOffer.deleteMany({ _id: trusted({ $in: only }), familyId }, { session });
  }
  const changed = await DeedOffer.updateMany({ familyId, kidIds: kidId }, { $pull: { kidIds: kidId } }, { session });
  const helpers = await FamilyHelper.updateMany({ familyId, kidIds: kidId }, { $pull: { kidIds: kidId } }, { session });
  return { offersDeleted: only.length, offersChanged: changed.modifiedCount, helpersChanged: helpers.modifiedCount };
}

/**
 * Good-deed reminders (2026-12-21): take this child off every phone of the family, and delete a phone left reminding
 * nobody (a phone row only exists to remind children). Under the family's phone lock (created by
 * prepareKidOfferLocks), the same lock savePushDevice holds while it re-checks the ticked children: a phone saved for
 * this child at this moment either commits first (and is cleaned here) or runs after and finds the child gone.
 */
async function erasePhonesForKidInSession(kidId: string, familyId: string, session: DbSession): Promise<{ phonesChanged: number; phonesDeleted: number }> {
  await takeLock(pushDevicesLock(familyId), session);
  const changed = await PushDevice.updateMany({ familyId, kidIds: kidId }, { $pull: { kidIds: kidId } }, { session });
  const deleted = await PushDevice.deleteMany({ familyId, kidIds: trusted({ $size: 0 }) }, { session });
  return { phonesChanged: changed.modifiedCount, phonesDeleted: deleted.deletedCount ?? 0 };
}

/**
 * Erase ONE child inside the caller's transaction. Idempotent per child (the forfeit has a unique key), and
 * every step is compare-and-set, so a concurrent change (a tip landing) aborts and the transaction retries.
 * `helperIds` = from prepareKidOfferLocks (their locks are taken here, first, like the deed lock).
 */
async function eraseKidInSession(kidId: string, familyId: string, actorUserId: string, session: DbSession, now: Date, pendingFiles: string[], helperIds: string[]): Promise<boolean> {
  await takeLock(deedLock(kidId), session);
  // Deed helpers H5: no public request / helper post naming this child can commit in between (they take these locks).
  await takeLock(DEED_HELPER_LOCKS.kidRequests(kidId), session);
  for (const h of helperIds) await takeLock(DEED_HELPER_LOCKS.helperOffers(h), session);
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
  // Deed helpers H5: offers/requests naming this child, and the helpers' lists of children (counts go in the audit row).
  const offers = await eraseKidOffersInSession(kidId, familyId, session);
  const phones = await erasePhonesForKidInSession(kidId, familyId, session);
  const pages = await erasePageDataForKid(kidId, familyId, session);
  await Kid.deleteOne({ _id: kidId, familyId }, { session });
  // Only non-zero counts are written (ids and numbers, never names or places), like the other optional details.
  const offerDetails = Object.fromEntries(Object.entries({ ...offers, ...phones, ...pages }).filter(([, n]) => n > 0));
  await AuditLog.create([{ actorUserId, action: "kid.delete", targetType: "kid", targetId: kidId, details: { forfeitedCentipoints: magic, giftsReleased: open.length, ...(unused.length ? { privateItemsDeleted: unused.length } : {}), ...offerDetails, ...(escrowLeftCentipoints > 0 ? { escrowLeftCentipoints } : {}), ...(shortfallCentipoints > 0 ? { shortfallCentipoints } : {}) } }], { session });
  return true;
}

/**
 * One child's erase transaction. Returns whether the child was erased + the ids of the file notes it wrote (only the
 * COMMITTED attempt's: a retried transaction starts with an empty list).
 */
async function eraseKidTx(kidId: string, familyId: string, actorUserId: string, now: Date): Promise<{ done: boolean; pendingFiles: string[] }> {
  let pendingFiles: string[] = [];
  const helperIds = await prepareKidOfferLocks(kidId, familyId);
  const done = await withTransaction((session) => {
    pendingFiles = [];
    return eraseKidInSession(kidId, familyId, actorUserId, session, now, pendingFiles, helperIds);
  });
  return { done, pendingFiles };
}

/**
 * Deed helpers H5: the family's helpers, offers and requests, inside the family's FINAL deletion transaction (both the
 * "now" and the "deliver, then delete" path): every FamilyHelper and DeedOffer row of the family, plus the invite links
 * and "confirm your request" links pointing at them. Those links are DELETED, not just used up: they hold the helper's
 * or requester's email address, and there is nothing left for them to open.
 * Locks: the family's helper lock (inviteHelper / switch back on) and each helper's post lock, created beforehand by
 * prepareFamilyHelperLocks, so an invite or a post racing the deletion either commits first (and is deleted here) or
 * runs after and finds the family gone (both re-check it inside their own transaction).
 *
 * NOT deleted, on purpose: a helper's or a requester's own NEWS subscription. They are adults who ticked "send me news"
 * and proved their address themselves; that consent is theirs, not the family's, so the family closing its account
 * doesn't withdraw it (and deleting it would also drop our proof that they agreed). They keep the one-click unsubscribe
 * in every news email. (The PARENT's own address does leave the list: markNewsForDeletion below.)
 */
async function eraseFamilyHelpersInSession(fid: string, helperIds: string[], session: DbSession): Promise<{ helpersDeleted: number; offersDeleted: number; phonesDeleted: number; pageRequestsDeleted: number; browsersDeleted: number }> {
  await takeLock(DEED_HELPER_LOCKS.familyHelpers(fid), session);
  for (const h of helperIds) await takeLock(DEED_HELPER_LOCKS.helperOffers(h), session);
  const helpers = (await FamilyHelper.distinct("_id", { familyId: fid }).session(session)).map(String);
  const offers = (await DeedOffer.distinct("_id", { familyId: fid }).session(session)).map(String);
  if (helpers.length) await ActionToken.deleteMany({ purpose: "invite_helper", helperId: trusted({ $in: helpers }) }, { session });
  if (offers.length) await ActionToken.deleteMany({ purpose: "deed_request_confirm", offerId: trusted({ $in: offers }) }, { session });
  const offersDeleted = (await DeedOffer.deleteMany({ familyId: fid }, { session })).deletedCount ?? 0;
  const helpersDeleted = (await FamilyHelper.deleteMany({ familyId: fid }, { session })).deletedCount ?? 0;
  // Good-deed reminders (2026-12-21): every phone of the family, under the phone lock (no phone can be saved for a
  // family being deleted: savePushDevice re-checks the family inside the same lock). Normally already gone: erasing the
  // last child deletes a phone left reminding nobody.
  await takeLock(pushDevicesLock(fid), session);
  const phonesDeleted = (await PushDevice.deleteMany({ familyId: fid }, { session })).deletedCount ?? 0;
  const pages = await erasePageDataForFamily(fid, session);
  return { helpersDeleted, offersDeleted, phonesDeleted, ...pages };
}

/** The lock rows eraseFamilyHelpersInSession takes, made OUTSIDE the transaction. Returns the helper ids to lock. */
async function prepareFamilyHelperLocks(fid: string): Promise<string[]> {
  await ensureLock(DEED_HELPER_LOCKS.familyHelpers(fid));
  await ensureLock(pushDevicesLock(fid));
  await ensureLock(pageRequestsLock(fid));
  const ids = (await FamilyHelper.distinct("_id", { familyId: fid })).map(String);
  for (const h of ids) await ensureLock(DEED_HELPER_LOCKS.helperOffers(h));
  return ids;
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
  // Deed helpers H5: lock rows for the helpers/offers step of either final transaction below.
  const helperIds = await prepareFamilyHelperLocks(fid);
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
      // Helpers, offers and requests are not needed for delivery: they go NOW (H5), with their links.
      const helpersOut = await eraseFamilyHelpersInSession(fid, helperIds, session);
      await ActionToken.deleteMany({ email: user.email }, { session });
      await markNewsForDeletion(user.email, session); // off the news list too (finished below / by the daily job)
      await User.deleteOne({ _id: parent.id }, { session });
      await AuditLog.create([{ actorUserId: parent.id, action: "family.delete_requested", targetType: "family", targetId: fid, details: { children: kids.length, mode: "deliverFirst", deadline, ...helpersOut } }], { session });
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
    const helpersOut = await eraseFamilyHelpersInSession(fid, helperIds, session); // H5: helpers, offers, their links
    await ActionToken.deleteMany({ email: user.email }, { session });
    await markNewsForDeletion(user.email, session);
    await User.deleteOne({ _id: parent.id }, { session });
    await AuditLog.create([{ actorUserId: parent.id, action: "family.delete", targetType: "family", targetId: fid, details: { children: kids.length, mode: opts.mode ?? "deliverFirst", ...helpersOut } }], { session });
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
