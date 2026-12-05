/**
 * THE wish-list slot count (S4 review): how many of a child's `itemCap` slots are used this season.
 *
 *   used = gifts on the list (CAP_STATUSES, surprises included) + Snap a Gift requests still waiting
 *          (PHOTO_GIFT_OPEN_STATUSES: owner 2026-12-05 "a pending request takes one of the 5").
 *
 * The add engine, the add pages' "list is full" hint, the kid's "N of 5" line and the snap checks ALL read this, so
 * a page never offers an add the engine will refuse (or the other way round). SERVER-ONLY.
 */
import "server-only";
import { PhotoGiftRequest, trusted, WishListItem, type DbSession } from "@repo/db";
import { PHOTO_GIFT_OPEN_STATUSES } from "@repo/lib/photo-gifts";
import { CAP_STATUSES } from "./rules.ts";

type Opts = {
  /** Read inside this transaction (each count is awaited in turn: never two operations at once on one session). */
  session?: DbSession;
  /** A request being turned into a wish row right now (photo-mode add): it is not "waiting" any more. */
  excludeRequestId?: string | null;
};

/** Snap a Gift requests still waiting for this child this season (each holds a slot). */
export async function waitingPhotoRequests(kidId: string, seasonYear: number, { session, excludeRequestId }: Opts = {}): Promise<number> {
  const q = PhotoGiftRequest.countDocuments({
    kidId,
    seasonYear,
    status: trusted({ $in: [...PHOTO_GIFT_OPEN_STATUSES] }),
    ...(excludeRequestId != null ? { _id: trusted({ $ne: String(excludeRequestId) }) } : {}),
  });
  return await (session ? q.session(session) : q);
}

/** Gifts on the list + waiting requests. `gifts + waiting >= cap` = the list is full. */
export async function slotUse(kidId: string, seasonYear: number, opts: Opts = {}): Promise<{ gifts: number; waiting: number }> {
  const q = WishListItem.countDocuments({ kidId, seasonYear, status: trusted({ $in: [...CAP_STATUSES] }) });
  // Sequential on purpose (reuse-map rule for transaction sessions).
  const gifts = await (opts.session ? q.session(opts.session) : q);
  const waiting = await waitingPhotoRequests(kidId, seasonYear, opts);
  return { gifts, waiting };
}

/** Pure: is the list full? (cap defaults to 5 like every other reader of Kid.itemCap.) */
export const listFull = (used: { gifts: number; waiting: number }, cap: number | null | undefined) => used.gifts + used.waiting >= (cap ?? 5);
