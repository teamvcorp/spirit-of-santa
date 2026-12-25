/**
 * Wish-list points engine (Phase 6 slice 1). SERVER-ONLY. Decisions: CODEMAP "Phase 6" + memory
 * phase6-plan. Every point movement is a ledger row (`escrow` available→item, `release` item→
 * available) written in the SAME transaction as the balances it changes.
 *
 *  - Allocation (allocateForKid): the kid's available points fill their OLDEST unfunded item
 *    first (planAllocation). Runs when an item is added, removed, and inside every credit
 *    transaction (tips/bonuses in the webhook; donation splits via the daily sweep). An item that
 *    reaches 100% → "fully_funded" (secured: no longer removable; locked at the next daily job) and reserves ONE unit of store stock;
 *    none left → `needsSubstitute` (store/admin find a substitute).
 *  - Add (kid, on the family device, no PIN): season OPEN (no list changes after the Dec 1
 *    freeze), registered kid of this family, active item of an approved store this season, in
 *    stock, not already listed, under the parent's item cap, ≥ 1 available point.
 *  - Remove (parent PIN, checked by the caller): only before the item LOCKS and while the season
 *    is open; escrow comes back and flows on to the next item; a reserved unit goes back to stock.
 *  - Concurrency: every change writes the kid document inside a transaction, so two changes to
 *    one kid conflict and one is retried (MongoDB write conflict) instead of double-spending.
 *  - PHOTO MODE (Snap a Gift S2, owner 2026-12-05): a child's OWN private photo gift (house store, Item.privateForKidId
 *    = this kid). Spirit of Santa buys it with real money, so instead of "≥ 1 available point" it needs BACKED Magic
 *    (backing.ts: 7-day-old, not refunded/disputed money) covering the WHOLE price, respects the parent's optional
 *    max (Kid.photoGiftMaxCents), and is filled FIRST so it is fully funded (secured) the moment it is added.
 *    ONLY addPhotoGift takes a private item, and only when its caller's PhotoGiftGate (request status, parent
 *    opt-in, kill switch) passes inside the transaction; the plain no-PIN addToList refuses them (S2 review).
 *  - KIDS' FAVORITE (S6): a PUBLIC house-store item (Item.favorite). The kid's ordinary tap may add it, but only with the
 *    caller's FavoriteGate (kill switch + fresh price) and under the SAME money rules as photo mode (backed Magic covers
 *    the whole price, parent's max, filled first). Surprises and the gated photo path refuse it.
 */
import "server-only";
import { ownFamilyId, type Parent } from "@repo/auth/family-owner";
import {
  connectDb,
  Item,
  Kid,
  PhotoGiftRequest,
  Store,
  toObjectId,
  Transaction,
  trusted,
  WishListItem,
  withTransaction,
  type DbSession,
} from "@repo/db";
import { neededCentipoints, pricePartCents, syncedParts } from "@repo/lib/gift-cost";
import { normalizeObjectId } from "@repo/lib/ids";
import { MIN_CENTIPOINTS_TO_ADD_ITEM, SOFT_PRICE_FUNDING_FRESH_HOURS } from "@repo/lib/limits";
import { isDateFrozen } from "@repo/lib/season";
import { frozenLockKind, isCheckFresh } from "@repo/lib/soft-price";
import { isPlatformStore, privateItemVisibleTo } from "@repo/lib/store";
import { getSeasonState } from "@repo/stores/season";
import { partnerStoreFilter } from "@repo/stores/house-store";
import { backedAvailableCentipoints } from "./backing.ts";
import { assignGiftRef } from "./gift-ref.ts";
import { planAllocation } from "./plan.ts";
import { CAP_STATUSES, isRemovable } from "./rules.ts";
import { listFull, slotUse } from "./slots.ts";
import { classifyFailure, LedgerDataError, RowChangedError } from "./ledger-errors.ts";
import { giftWrapCentsNow, wrapForFamily, wrapOfGift } from "./wrap.ts";


/**
 * Points move onto items only while the season is OPEN or FROZEN (December tips + the Dec 1
 * donation split still fill lists), and only onto THIS season's items. After the close
 * (Dec 25) nothing moves: leftover available points are zeroed by the Jan 1 reset instead of
 * slipping into escrow, and last season's unfinished items never absorb next season's points
 * (review 2026-11-06). Escrow already on unfinished items at Dec 25 → slice 4 (unfunded + pay-up).
 */
async function fundingPhase(now: Date): Promise<{ year: number; frozen: boolean } | null> {
  const s = await getSeasonState(now);
  // `frozen` = the DECEMBER freeze (by date) only. An admin's emergency force-freeze keeps the open-season rules
  // here: amounts follow the price, and an Elf Shop gift still needs a fresh price check (review 2, M1).
  return s.phase === "open" || s.phase === "frozen" ? { year: s.year, frozen: isDateFrozen(s) } : null;
}
async function fundingSeason(now: Date): Promise<number | null> {
  return (await fundingPhase(now))?.year ?? null;
}

/** An active gift row as the allocation reads it. */
type ActiveRow = {
  _id: unknown;
  costCentipoints: number;
  fundedCentipoints: number;
  itemId: unknown;
  seasonYear: number;
  ref?: string | null;
  soft?: boolean | null;
  priceCents?: number | null;
  wrapCents?: number | null;
  wrap?: boolean | null;
  wrapOfCents?: number | null;
  priceCheckSince?: Date | null;
  /** A parent's surprise: always wrapped, whatever the family's switch says (wrap.ts wrapOfGift). */
  surprise?: boolean | null;
};
/** The parts of an Elf Shop item the allocation reads (inside the transaction: one snapshot with the gift rows). */
type ShopItem = {
  _id: unknown;
  status: string;
  priceCents?: number | null;
  inventory?: number | null;
  soft?: { checkedAt?: Date | null; flagReason?: string | null } | null;
  favorite?: { checkedAt?: Date | null; flagReason?: string | null } | null;
  /** Set when an ADMIN hid the item (a price flag hides a public listing without it): frozenLockKind. */
  hiddenAt?: Date | null;
};

/** The price part of a gift row (the ONE rule: @repo/lib/gift-cost). */
const rowPriceCents = pricePartCents;

/**
 * May a gift of this Elf Shop item LOCK right now (rule 7 + the owner's margin rule: never secure a gift below the
 * current validated price)? Only when the item is shown, not waiting for an admin's price review, and its price was
 * validated within SOFT_PRICE_FUNDING_FRESH_HOURS. Anything else = the gift WAITS (fail closed).
 */
export function softItemFresh(it: Pick<ShopItem, "status" | "soft" | "favorite"> | null | undefined, now: Date): boolean {
  if (!it || it.status !== "active" || it.soft?.flagReason || it.favorite?.flagReason) return false;
  return isCheckFresh(it.soft?.checkedAt ?? it.favorite?.checkedAt, now, SOFT_PRICE_FUNDING_FRESH_HOURS * 3_600_000);
}

/**
 * Move the kid's available points onto their unfunded items, oldest first, inside `session`.
 * Returns centipoints moved. Safe to call any time: outside open/frozen, or nothing to fund = no-op.
 * `firstId` (pay-ups): fill THAT item first, then the rest oldest first (the parent paid for it).
 *
 * SOFT PRICES (owner 2026-12-25, docs/plans/soft-prices.md). This is the ONE place a gift's needed amount is set:
 *   costCentipoints = points(price part + wrapping part), and only while the gift is "active".
 *  1. SYNC: an Elf Shop gift (`soft`) follows its item's CURRENT price, read here inside the transaction (never a
 *     value from a browser). If the price went down below what the gift already holds, the extra Magic is released
 *     (ledger "release") and flows on to the child's other gifts in the normal oldest-first order: the existing
 *     surplus rule, nothing new. Fully funded / locked gifts are not read at all: their price can never change.
 *  2. FILL: oldest first, as always.
 *  3. COMPLETE: a gift that has everything becomes fully funded, EXCEPT an Elf Shop gift whose item price is not fresh
 *     (softItemFresh). That gift WAITS: still "active", its Magic stays in escrow on it, `priceCheckSince` is set and
 *     the item is queued for a PRIORITY price check (Item.soft.priorityAt). The paid page read itself NEVER happens
 *     here (no network call inside a transaction): the price-check job does it and then calls settleItemRows, which
 *     runs this function again: same price → the gift locks; a little more → it needs a little more.
 * THE FROZEN RULE (review 2026-12-26, one rule instead of several special cases): ONCE THE SEASON IS FROZEN BY ITS
 * DATE (Dec 1; NOT an admin's emergency force-freeze, review 2: isDateFrozen)
 * THE AMOUNT AN EXISTING ACTIVE GIFT NEEDS NEVER GOES UP, whatever the reason: a retailer's price rise, an admin's
 * accept / re-price / new offer, a wrapping switch or fee. Drops still apply. Why: from the freeze on, parents PAY the
 * missing amount the pay-up page shows (a Checkout page can stay open ~24 h). If the amount could rise under such a
 * payment, a PAID gift would end a little short and drop off with the unfinished ones. So in step 1 each PART (price,
 * wrapping) may only come down while frozen (syncedParts: a price drop is never lost because a wrapping rise is
 * waiting), and in step 3 a covered Elf Shop gift is secured at its stored amount without waiting for a fresh price
 * check (waiting could only ever raise it, which is ruled out). Only the FRESHNESS test is waived: a gift whose item
 * is gone, hidden by an admin or flagged as not buyable is secured as "needs a substitute" with no stock taken, so a
 * person decides (frozenLockKind, review 2 M2). A rise seen while frozen is
 * flagged for the admin (price check) and counts for gifts added later / next season; our buffer and the buying-day
 * limit (PHOTO_GIFT_ABSORB_CENTS) carry the difference for the gifts that exist.
 * Why it can't lock at a stale price under a race: the item is READ and (on completion) WRITTEN in this transaction
 * (stock −1, compare-and-set on the price we read), so a price check committing in between makes this transaction
 * conflict and retry with the new price.
 */
export async function allocateForKid(
  kidId: string,
  session: DbSession,
  now = new Date(),
  firstId?: string,
): Promise<number> {
  const phase = await fundingPhase(now);
  if (phase === null) return 0;
  const { year: seasonYear, frozen } = phase;
  const kid = await Kid.findById(kidId)
    .select("availableCentipoints familyId")
    .session(session)
    .lean<{ _id: unknown; availableCentipoints: number; familyId: unknown }>();
  if (!kid) return 0;
  const items = await WishListItem.find({ kidId, status: "active", seasonYear })
    .sort({ createdAt: 1, _id: 1 })
    .select("costCentipoints fundedCentipoints itemId seasonYear ref soft priceCents wrapCents wrap wrapOfCents priceCheckSince surprise")
    .session(session)
    .lean<ActiveRow[]>();
  if (items.length === 0) return 0;
  const softRows = items.filter((i) => i.soft);
  // Gift wrapping: the family's switch + the admin's fee, read in THIS transaction (wrap.ts). A row is "stale" when
  // it was last synced with another choice or another fee (also: every unfinished gift from before the feature).
  const wrapNow = await wrapForFamily(kid.familyId, session);
  // Per ROW, because a parent's surprise is always wrapped while the family's other gifts follow the switch.
  const wrapStale = (r: ActiveRow) => {
    const g = wrapOfGift(wrapNow, r.surprise);
    return (r.wrapCents ?? 0) !== g.wrapCents || Boolean(r.wrap) !== g.wrap || r.wrapOfCents !== wrapNow.settingCents;
  };
  // The usual case all year: nothing to move, no Elf Shop gift that could need a sync or be waiting, wrapping in step.
  if (kid.availableCentipoints <= 0 && softRows.length === 0 && !items.some(wrapStale)) return 0;

  // ── 1. Sync what each active gift needs ──────────────────────────────────────────────────────────────────────
  const shop = new Map<string, ShopItem>();
  if (softRows.length > 0) {
    const docs = await Item.find({ _id: trusted({ $in: [...new Set(softRows.map((r) => String(r.itemId)))] }) })
      .select("status priceCents inventory hiddenAt soft.checkedAt soft.flagReason favorite.checkedAt favorite.flagReason")
      .session(session)
      .lean<ShopItem[]>();
    for (const d of docs) shop.set(String(d._id), d);
  }
  let released = 0;
  for (const row of items) {
    const item = row.soft ? shop.get(String(row.itemId)) : undefined;
    // A soft gift whose item has no usable price (deleted, bad data) keeps what it had: it can't lock anyway (not fresh).
    const itemPriceCents = item?.priceCents && item.priceCents > 0 ? item.priceCents : rowPriceCents(row);
    // The wrapping part follows the family's switch and the admin's fee until the gift is fully funded (then this
    // loop never sees the row again: the choice and the fee are a snapshot). A surprise ignores the switch.
    const giftWrap = wrapOfGift(wrapNow, row.surprise);
    // The FROZEN RULE (header), per PART: in the December freeze the price part and the wrapping part may each only
    // come DOWN. A price drop is applied even when a wrapping rise is waiting on the same row (review 2, L1).
    const { priceCents, wrapCents, wrapKept } = syncedParts({ priceCents: rowPriceCents(row), wrapCents: row.wrapCents ?? 0 }, { priceCents: itemPriceCents, wrapCents: giftWrap.wrapCents }, frozen);
    // Wrapping rise not applied: the stored flag and "synced with fee" mark stay, so the next open season finds the row.
    const wrap = wrapKept ? Boolean(row.wrap) : giftWrap.wrap;
    const wrapOfCents = wrapKept ? row.wrapOfCents : wrapNow.settingCents;
    const cost = neededCentipoints(priceCents, wrapCents);
    if (cost === row.costCentipoints && row.priceCents === priceCents && (row.wrapCents ?? 0) === wrapCents && Boolean(row.wrap) === wrap && row.wrapOfCents === wrapOfCents) continue;
    const surplus = Math.max(0, row.fundedCentipoints - cost);
    // "The shop's price went up" (the parent's daily summary) is about the PRICE part of an Elf Shop gift only: a
    // parent switching wrapping on, or an admin changing the fee, is not a price rise.
    const priceUp = !!row.soft && priceCents > rowPriceCents(row);
    // A gift that was waiting ("checking the price") and now needs MORE is collecting again: clear the wait mark,
    // or the family would keep reading "checking the price" and pay-up / the admin counts would skip it.
    const stopsWaiting = Boolean(row.priceCheckSince) && row.fundedCentipoints < cost;
    // The price part came DOWN again: the "price went up" note on the wish list is no longer true (review L14).
    const priceDown = !!row.soft && priceCents < rowPriceCents(row);
    const unset = { ...(stopsWaiting ? { priceCheckSince: "" as const } : {}), ...(priceDown ? { priceUpAt: "" as const, priceUpFromCentipoints: "" as const } : {}) };
    const res = await WishListItem.updateOne(
      { _id: String(row._id), status: "active", fundedCentipoints: row.fundedCentipoints, costCentipoints: row.costCentipoints },
      {
        $set: { costCentipoints: cost, priceCents, wrapCents, wrap, ...(wrapOfCents != null ? { wrapOfCents } : {}), ...(priceUp ? { priceUpAt: now, priceUpFromCentipoints: row.costCentipoints } : {}) },
        ...(surplus > 0 ? { $inc: { fundedCentipoints: -surplus } } : {}),
        ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}),
      },
      { session },
    );
    if (res.modifiedCount !== 1) throw new Error("wish list changed during allocation");
    if (surplus > 0) {
      await Transaction.create([{ kidId, familyId: String(kid.familyId), seasonYear: row.seasonYear, type: "release", amountCentipoints: surplus, wishListItemId: String(row._id) }], { session });
      released += surplus;
      row.fundedCentipoints -= surplus;
    }
    row.costCentipoints = cost;
    row.priceCents = priceCents;
    row.wrapCents = wrapCents;
    if (stopsWaiting) row.priceCheckSince = undefined;
  }

  // ── 2. Plan: oldest first (the paid-for gift first) ──────────────────────────────────────────────────────────
  // Stable sort: the paid-for item moves to the front, everything else keeps its oldest-first order.
  if (firstId) items.sort((a, b) => Number(String(b._id) === firstId) - Number(String(a._id) === firstId));
  const { steps } = planAllocation(
    kid.availableCentipoints + released,
    items.map((i) => ({
      id: String(i._id),
      costCentipoints: i.costCentipoints,
      fundedCentipoints: i.fundedCentipoints,
    })),
  );
  const takeOf = new Map(steps.map((s) => [s.id, s.take]));

  // ── 3. Fill, then complete or wait ───────────────────────────────────────────────────────────────────────────
  let moved = 0;
  /** Gifts this call made fully funded: they get their numbered ref at the end (see below). */
  const completed: ActiveRow[] = [];
  for (const it of items) {
    const id = String(it._id);
    const take = takeOf.get(id) ?? 0;
    const covered = it.fundedCentipoints + take === it.costCentipoints;
    if (take === 0 && !covered) continue;
    const item = it.soft ? shop.get(String(it.itemId)) : undefined;
    // An Elf Shop gift only locks on a FRESH validated price (rule 7); every other gift locks as it always did.
    // In the DECEMBER freeze it locks at its stored amount (the frozen rule: a check could only raise it, and it
    // must not). Only freshness is waived: frozenLockKind says whether stock is taken or a person must decide.
    const frozenLock = it.soft && frozen ? frozenLockKind(item) : null;
    const mayLock = covered && (!it.soft || frozenLock !== null || softItemFresh(item, now));
    const mustWait = covered && !mayLock;
    if (take > 0 || mayLock || (mustWait && !it.priceCheckSince)) {
      const res = await WishListItem.updateOne(
        { _id: id, status: "active", fundedCentipoints: it.fundedCentipoints, costCentipoints: it.costCentipoints },
        {
          ...(take > 0 ? { $inc: { fundedCentipoints: take } } : {}),
          ...(mayLock ? { $set: { status: "fully_funded", fullyFundedAt: now }, $unset: { priceCheckSince: "" } } : {}),
          ...(mustWait && !it.priceCheckSince ? { $set: { priceCheckSince: now } } : {}),
        },
        { session },
      );
      if (res.modifiedCount !== 1)
        throw new Error("wish list changed during allocation"); // aborts the whole transaction
    }
    if (take > 0) {
      await Transaction.create(
        [
          {
            kidId,
            familyId: String(kid.familyId),
            seasonYear: it.seasonYear,
            type: "escrow",
            amountCentipoints: take,
            wishListItemId: id,
          },
        ],
        { session },
      );
      moved += take;
    }
    if (mustWait && item && item.status === "active" && !item.soft?.flagReason && !item.favorite?.flagReason) {
      // Queue the PRIORITY price check (once: only if not queued yet). A flagged item is not queued: it waits for
      // the admin's decision instead (the admin's list shows "a child is waiting").
      await Item.updateOne({ _id: String(it.itemId), "soft.priorityAt": null }, { $set: { "soft.priorityAt": now } }, { session });
    }
    if (mayLock) {
      // Fully funded: reserve one unit of stock now (user decision), or flag for a substitute.
      // Elf Shop gift: compare-and-set on the price we just read as well (see "race" in the header).
      // December freeze + an item that is gone / hidden by an admin / flagged as not buyable (frozenLockKind
      // "substitute"): the gift is secured (it is paid for) but NO stock is taken: a person decides what is bought.
      const reserve = frozenLock !== "substitute";
      const took = reserve
        ? await Item.updateOne(
            { _id: String(it.itemId), inventory: trusted({ $gt: 0 }), ...(it.soft && item ? { priceCents: item.priceCents } : {}) },
            { $inc: { inventory: -1 } },
            { session },
          )
        : null;
      // Same snapshot said there was stock at this price: a miss means our own read is stale. Abort, never guess.
      if (took && took.modifiedCount !== 1 && it.soft && item && (item.inventory ?? 0) > 0) throw new Error("item changed during allocation");
      await WishListItem.updateOne(
        { _id: id },
        {
          $set:
            took?.modifiedCount === 1
              ? { inventoryReserved: true }
              : { needsSubstitute: true },
        },
        { session },
      );
      completed.push(it);
    }
  }
  if (moved !== 0 || released !== 0) {
    const res = await Kid.updateOne(
      { _id: kidId, availableCentipoints: kid.availableCentipoints, escrowedCentipoints: trusted({ $gte: released - moved }) },
      { $inc: { availableCentipoints: released - moved, escrowedCentipoints: moved - released } },
      { session },
    );
    if (res.modifiedCount !== 1)
      throw new Error("balance changed during allocation");
  }
  // Numbered gift ref (owner 2026-12-15, docs/plans/warehouse-labels.md): fully funded = the gift became an ORDER
  // (a partner store sets one aside; a house-store gift goes on "to buy online"), so it gets its "26-0042" code NOW,
  // in this same transaction: if anything above fails and rolls back, the counter's +1 rolls back with it.
  // Done LAST on purpose: the per-Christmas counter is one shared document, so the shorter we hold it before the
  // commit, the fewer other kids' transactions have to retry on a write conflict.
  for (const it of completed) {
    if (it.ref) continue; // never reassign (a gift can't be funded twice today; this keeps it true if that changes)
    // Stored only while it has none; a lost/stale counter is repaired and the transaction retried (gift-ref.ts).
    await assignGiftRef(String(it._id), it.seasonYear, session);
  }
  return moved;
}

/**
 * After an Elf Shop item's price check or an admin's price decision: every child with an ACTIVE gift of that item
 * (waiting for the check, or collecting) gets their list settled: same price → the waiting gift locks; lower → the
 * extra Magic flows on; higher → the gift needs a little more. One transaction per child; one failure doesn't stop
 * the rest (the daily sweep retries). Uses the small partial index on active Elf Shop gifts.
 */
export async function settleItemRows(rawItemId: string, now = new Date()): Promise<{ kids: number; failed: number }> {
  const itemId = normalizeObjectId(rawItemId);
  if (!itemId) return { kids: 0, failed: 0 };
  await connectDb();
  const kidIds = ((await WishListItem.distinct("kidId", { itemId, soft: true, status: "active" })) as unknown[]).map(String);
  let failed = 0;
  for (const kidId of kidIds) {
    try {
      await withTransaction((session) => allocateForKid(kidId, session, now));
    } catch (err) {
      failed++;
      console.error("[wishlist] settling a waiting gift failed (the daily sweep retries):", err instanceof Error ? err.name : "unknown");
    }
  }
  return { kids: kidIds.length, failed };
}

/** Settle ONE child's list now (pay-up reads the amount right after this, so it is never a stale one). */
export async function settleKid(kidId: string, now = new Date()): Promise<void> {
  await connectDb();
  await withTransaction((session) => allocateForKid(kidId, session, now));
}

/** Thrown inside a transaction to roll it back when the season froze mid-request. */
class SeasonChanged extends Error {}
/**
 * Thrown inside a photo-mode add to roll it back if the new gift did NOT end up fully funded. Can't happen when the
 * backed check passed (backed ≤ available and the gift is filled first), so reaching it means a bug: nothing is
 * written, the child is told "not enough Magic", and the error is logged.
 */
class PhotoNotFunded extends Error {}

export type AddResult =
  | {
      ok: true;
      wishListItemId: string;
      fundedCentipoints: number;
      costCentipoints: number;
      /**
       * Soft prices rule 7: an Elf Shop gift that has all its Magic but WAITS for a price check before it is secured
       * (the item's last check was too old). The page says "checking the price" instead of "secured".
       */
      waitingForPrice?: boolean;
    }
  | {
      ok: false;
      error:
        | "notFound"
        | "seasonNotOpen"
        | "itemUnavailable"
        | "soldOut"
        | "alreadyListed"
        | "cap"
        | "noPoints"
        /** Photo mode: backed Christmas Magic (7-day-old, clean money) doesn't cover the whole price. */
        | "notEnoughMagic"
        /** Photo mode: the gift costs more than the parent's optional max for this child. */
        | "overParentMax";
    };

/**
 * A kid adds a store item to their list (family device, no PIN). ORDINARY items only: a private photo gift is
 * refused here (itemUnavailable), even the child's own (S2 review). Why: this is the public no-PIN tap, and the item
 * alone can't say whether the add is allowed. Spirit of Santa may create the private item while its request still
 * waits for the parent's Yes (pending_parent), or after the parent opted out / the admin kill switch went off.
 * Every photo-gift add goes through addPhotoGift, whose caller MUST supply the request check (PhotoGiftGate).
 */
export function addToList(parent: Parent, rawKidId: string, rawItemId: string, now = new Date(), { favoriteGate }: { favoriteGate?: FavoriteGate } = {}): Promise<AddResult> {
  return addItem(parent, rawKidId, rawItemId, now, { surprise: false, photoGate: null, onAdded: null, favoriteGate: favoriteGate ?? null });
}

/**
 * S6 Kids' favorites: the check a PUBLIC house-store item (Item.favorite set, no privateForKidId) must pass before a
 * kid's ordinary tap may add it, run INSIDE the add's transaction (read-only, like PhotoGiftGate). The caller supplies
 * it (@repo/families/elf-shop `favoriteGate`: the kill switch is on and the item's price check is still fresh), because
 * the switch lives in @repo/payments, which depends on this package. NO gate = every house item is refused, so a caller
 * that forgets it fails closed. Spirit of Santa buys these with real money, so the money rules are the photo-gift ones
 * (backed Christmas Magic covers the whole price, the parent's optional max, filled first = secured at once).
 */
export type FavoriteGate = (ctx: { session: DbSession; kidId: string; itemId: string; now: Date }) => Promise<boolean>;

/**
 * The check a photo-gift add must pass, run INSIDE the add's transaction (after the kid write, so the kid's other
 * changes conflict and retry) once the item is known to be this child's private house-store item. Returning false
 * → itemUnavailable, nothing added. S5 supplies one per path, each reading with `session`:
 *  - kid tap "Put it on my list!": PhotoGiftRequest { _id: photoRequestId, kidId, status: "ready_needs_magic" };
 *  - parent's Yes (PIN checked by the caller): status "pending_parent";
 *  - admin auto-add at approval: the request the admin just approved;
 * and ALWAYS the parent's CURRENT opt-in (hasCurrentSnapConsent(Kid.photoGifts) from @repo/lib/photo-gifts: an
 * opt-in to older wording does NOT count, S4 review) + PlatformSettings.photoGiftsEnabled (kill switch).
 * Keep it READ-ONLY: addItem may still return a refusal AFTER the gate (cap, money), and a returned refusal
 * COMMITS the transaction, so a write here (e.g. request → "added") would stick on a failed add. The request status
 * + `photo_gift.add` audit row belong after success (S5: add an in-transaction onAdded hook; CODEMAP gotcha 3).
 */
export type PhotoGiftGate = (ctx: {
  session: DbSession;
  kidId: string;
  itemId: string;
  /** Item.photoRequestId (lowercase hex), or null if the item has none (the gate should then refuse). */
  photoRequestId: string | null;
  now: Date;
}) => Promise<boolean>;

/**
 * S5 (CODEMAP S2 gotcha 3): runs INSIDE the add's transaction, ONLY after the gift was created and is fully funded,
 * so the caller can move its PhotoGiftRequest to "added" (compare-and-set) and write the `photo_gift.add` audit row
 * atomically with the gift. Throwing here rolls the WHOLE add back (the error is re-thrown to the caller).
 */
export type PhotoGiftAdded = (ctx: { session: DbSession; wishListItemId: string; photoRequestId: string | null }) => Promise<void>;

/**
 * Add a child's own private photo gift (S5: admin auto-add / daily retry / parent's OK). Refuses anything that is NOT
 * this child's private item, so a caller meaning "the photo gift" can never add an ordinary item, and refuses
 * unless `gate` (the request status + opt-in + kill-switch check, see PhotoGiftGate) passes inside the transaction.
 * `onAdded` (optional) = the success hook above.
 */
export function addPhotoGift(
  parent: Parent,
  rawKidId: string,
  rawItemId: string,
  gate: PhotoGiftGate,
  now = new Date(),
  { onAdded }: { onAdded?: PhotoGiftAdded } = {},
): Promise<AddResult> {
  return addItem(parent, rawKidId, rawItemId, now, { surprise: false, photoGate: gate, onAdded: onAdded ?? null, favoriteGate: null });
}

/**
 * A PARENT adds a store item as a SURPRISE (owner 2026-11-08; the caller checks the parent PIN). The child sees it
 * only as a wrapped gift (kidWishList masks it on the server). Same rules as a kid's add EXCEPT:
 *  - no "≥ 1 available Magic" rule: the parent may fund it by card (pay-up) instead of with the child's Magic;
 *  - duplicates: refused if the item is on the list in ANY form (the parent sees everything).
 * It still counts toward the child's gift cap and fills with Magic in the normal oldest-first order.
 */
export function addSurprise(parent: Parent, rawKidId: string, rawItemId: string, now = new Date()): Promise<AddResult> {
  return addItem(parent, rawKidId, rawItemId, now, { surprise: true, photoGate: null, onAdded: null, favoriteGate: null });
}

/**
 * The ONE add path (kid add + parent surprise + photo mode). Photo mode is decided by the ITEM (private to this kid),
 * never by the caller. `photoGate` null = ordinary add: every private item is refused. A gate = photo-only add:
 * every ordinary item is refused, and a private item is added only if the gate passes.
 */
async function addItem(
  parent: Parent,
  rawKidId: string,
  rawItemId: string,
  now: Date,
  { surprise, photoGate, onAdded, favoriteGate }: { surprise: boolean; photoGate: PhotoGiftGate | null; onAdded: PhotoGiftAdded | null; favoriteGate: FavoriteGate | null },
): Promise<AddResult> {
  const kidId = normalizeObjectId(rawKidId);
  const itemId = normalizeObjectId(rawItemId);
  const fid = await ownFamilyId(parent);
  if (!kidId || !itemId || !fid) return { ok: false, error: "notFound" };
  await connectDb();
  const season = await getSeasonState(now);
  if (season.phase !== "open") return { ok: false, error: "seasonNotOpen" };

  try {
    return await withTransaction(async (session): Promise<AddResult> => {
      const kid = await Kid.findOne({
        _id: kidId,
        familyId: fid,
        archivedAt: null,
        "registration.status": "registered",
      })
        .select("availableCentipoints itemCap photoGiftMaxCents")
        .session(session)
        .lean<{ availableCentipoints: number; itemCap?: number | null; photoGiftMaxCents?: number | null }>();
      if (!kid) return { ok: false, error: "notFound" };
      // ALWAYS write the kid document first (review of 38e9eab): two adds for one kid at the same moment then
      // conflict and one retries, so the cap and duplicate checks below can't both pass. A kid's add used to get
      // this for free (its points moved), but a surprise may be added with 0 Magic, when nothing else is written.
      await Kid.updateOne({ _id: kidId }, { $set: { wishListChangedAt: now } }, { session });
      const item = await Item.findOne({
        _id: itemId,
        status: "active",
        seasonYear: season.year,
      })
        .select("storeId priceCents inventory privateForKidId photoRequestId productKey favorite.source")
        .session(session)
        .lean<{
          storeId: unknown;
          priceCents?: number | null;
          inventory?: number | null;
          privateForKidId?: unknown;
          photoRequestId?: unknown;
          productKey?: string | null;
          favorite?: { source?: string } | null;
        }>();
      // Snap a Gift: a PRIVATE item is a photo gift made for ONE child. Only a gated photo-only add for that child
      // takes it, and then always in photo mode (backed Magic). The kid's plain tap, a parent's surprise, another
      // child (forged id): same answer as a missing item, so nothing tells a stranger the item exists. A gated add
      // refuses every ordinary item.
      const photo = !!item && item.privateForKidId != null;
      if (
        !item ||
        !item.priceCents ||
        (photo && (surprise || !photoGate || !privateItemVisibleTo(item.privateForKidId, kidId))) ||
        (photoGate && !photo)
      )
        return { ok: false, error: "itemUnavailable" };
      // The item's store must be approved. Which KIND decides the mode (S6):
      //  - photo gift (private): the house store only (Spirit of Santa buys it);
      //  - public item of the HOUSE store = a Kids' favorite (`favorite` mode): only a kid's plain add (never a
      //    surprise, never the gated photo path), only with the caller's FavoriteGate passing, and only a real public
      //    listing (Item.favorite set). Money rules = the photo ones below;
      //  - anything else: a partner store (partnerStoreFilter), the ordinary add.
      const store = await Store.findOne({ _id: String(item.storeId), status: "approved" }).select("kind").session(session).lean<{ kind?: string }>();
      const house = !!store && isPlatformStore(store.kind);
      const favorite = !photo && house;
      if (!store || (photo && !house) || (favorite && (surprise || !!photoGate || !favoriteGate || !item.favorite?.source)))
        return { ok: false, error: "itemUnavailable" };
      if (!photo && !house && !(await Store.exists({ _id: String(item.storeId), ...partnerStoreFilter() }).session(session)))
        return { ok: false, error: "itemUnavailable" }; // belt and braces: the ONE partner rule, same as every listing
      // Kids' favorite: the switch + price-freshness check, read inside THIS transaction (after the kid write).
      if (favorite && !(await favoriteGate!({ session, kidId, itemId, now }))) return { ok: false, error: "itemUnavailable" };
      // The request / opt-in / kill-switch check (S2 review): read inside THIS transaction, after the kid write.
      if (
        photo &&
        photoGate &&
        !(await photoGate({
          session,
          kidId,
          itemId,
          photoRequestId: item.photoRequestId != null ? String(item.photoRequestId).toLowerCase() : null,
          now,
        }))
      )
        return { ok: false, error: "itemUnavailable" };
      if ((item.inventory ?? 0) <= 0) return { ok: false, error: "soldOut" };
      // Duplicates: a KID's check ignores surprise rows, or "already on your list" would give the surprise away
      // (the kid may then list the same item themselves). A parent's surprise is refused if the item is there at all.
      if (
        await WishListItem.exists({
          kidId,
          itemId,
          seasonYear: season.year,
          status: trusted({ $in: [...CAP_STATUSES] }),
          ...(surprise ? {} : { surprise: trusted({ $ne: true }) }),
        }).session(session)
      )
        return { ok: false, error: "alreadyListed" };
      // One product, one slot, BOTH ways (S6 review): Spirit of Santa buys house items, so the same toy twice = paid
      // and bought twice. A house product exists as many items (each asking child's PRIVATE copy + one PUBLIC
      // listing), matched by productKey:
      //  - a Kids' favorite is refused if the child already has that toy (their own photo gift), OR has an APPROVED
      //    photo request for it still on its way (pending_parent / ready_needs_magic: it holds a slot and will add
      //    the private copy);
      //  - a photo gift (auto-add, daily retry, parent's Yes) is refused if the child already listed the public
      //    favorite. The caller (tryAddReady) then closes the request: the toy is already on the list.
      if ((favorite || photo) && item.productKey) {
        const same = (await Item.find({ productKey: item.productKey, seasonYear: season.year }).select("_id").session(session).lean<{ _id: unknown }[]>()).map((x) => String(x._id));
        const others = same.filter((x) => x !== itemId);
        if (others.length > 0) {
          if (await WishListItem.exists({ kidId, seasonYear: season.year, itemId: trusted({ $in: others }), status: trusted({ $in: [...CAP_STATUSES] }) }).session(session))
            return { ok: false, error: "alreadyListed" };
          if (
            favorite &&
            (await PhotoGiftRequest.exists({ kidId, itemId: trusted({ $in: others }), status: trusted({ $in: ["pending_parent", "ready_needs_magic"] }) }).session(session))
          )
            return { ok: false, error: "alreadyListed" };
        }
      }
      // The cap counts EVERY gift, surprises included (owner): the child sees a wrapped gift in that slot.
      // Snap a Gift (owner 2026-12-05): a photo request still waiting HOLDS a slot too, so the child is never told
      // "list full" after the elves found their gift. The request being added right now (photo mode) is not counted:
      // it is turning into this very wish row. (The snap writes the kid document too, so it conflicts with this add.)
      // ONE slot rule for engine + pages (slots.ts, S4 review).
      const used = await slotUse(kidId, season.year, { session, excludeRequestId: photo && item.photoRequestId != null ? String(item.photoRequestId) : null });
      if (listFull(used, kid.itemCap)) return { ok: false, error: "cap" };
      // What the gift needs = price part + wrapping part (the family's switch + the admin's fee, read in THIS
      // transaction): the ONE composed amount (@repo/lib/gift-cost). Every check below uses it.
      // A parent's SURPRISE is always wrapped and always carries the fee (owner 2026-12-25): wrapOfGift.
      const wrapNow = await wrapForFamily(fid, session);
      const giftWrap = wrapOfGift(wrapNow, surprise);
      const cost = neededCentipoints(item.priceCents, giftWrap.wrapCents);
      // Spirit of Santa BUYS photo gifts and Kids' favorites itself (S6: the same money rules for both).
      const bought = photo || favorite;
      if (bought) {
        // Owner rules (2026-12-05): no platform max price, but a parent may set one per child.
        if (kid.photoGiftMaxCents != null && item.priceCents > kid.photoGiftMaxCents) return { ok: false, error: "overParentMax" };
        // The WHOLE price must be covered by backed Magic right now (replaces the ≥1-point rule). Read inside this
        // transaction AFTER the kid write above: a tip or another add landing meanwhile conflicts and retries.
        if ((await backedAvailableCentipoints(kidId, session, now)) < cost) return { ok: false, error: "notEnoughMagic" };
      } else if (!surprise && kid.availableCentipoints < MIN_CENTIPOINTS_TO_ADD_ITEM)
        return { ok: false, error: "noPoints" };

      const [w] = await WishListItem.create(
        [
          {
            kidId,
            familyId: fid,
            itemId,
            storeId: String(item.storeId),
            seasonYear: season.year,
            costCentipoints: cost,
            // What the gift needs = price part (+ wrapping, P4). An Elf Shop gift follows the item's soft price until
            // it is fully funded (`soft`); a partner-store gift keeps the store's price from this moment.
            priceCents: item.priceCents,
            wrapCents: giftWrap.wrapCents,
            wrap: giftWrap.wrap,
            wrapOfCents: wrapNow.settingCents,
            ...(bought ? { soft: true } : {}),
            surprise,
            // S5: remember which Snap a Gift request this photo gift came from (clean-up after it is sent, S7).
            ...(photo && item.photoRequestId != null ? { photoRequestId: String(item.photoRequestId) } : {}),
          },
        ],
        { session },
      );
      // writes the kid document → concurrent adds conflict + retry. A photo gift is filled FIRST (firstId), so it
      // is secured at once even if an older gift is still collecting (owner: "fully funded at once").
      await allocateForKid(kidId, session, now, bought ? String(w!._id) : undefined);
      if ((await getSeasonState(new Date())).phase !== "open")
        throw new SeasonChanged(); // freeze landed mid-request: undo
      const after = await WishListItem.findById(w!._id)
        .select("fundedCentipoints status priceCheckSince")
        .session(session)
        .lean<{ fundedCentipoints: number; status: string; priceCheckSince?: Date | null }>();
      // A photo gift must never sit half-funded when it is ADDED (Spirit of Santa can't half-buy it): otherwise undo
      // everything. It is either secured at once (fresh price), or it holds ALL its Magic and waits for the price
      // check (soft prices rule 7). It can only come to need "a little more" later, if that check finds a higher price.
      const waitingForPrice = bought && after?.status === "active" && !!after.priceCheckSince;
      if (bought && (after?.fundedCentipoints !== cost || (after.status !== "fully_funded" && !waitingForPrice))) throw new PhotoNotFunded();
      // S5 success hook (request → "added" + audit), in THIS transaction: if it throws, the gift is rolled back too.
      if (photo && onAdded) await onAdded({ session, wishListItemId: String(w!._id), photoRequestId: item.photoRequestId != null ? String(item.photoRequestId).toLowerCase() : null });
      return {
        ok: true,
        wishListItemId: String(w!._id),
        fundedCentipoints: after?.fundedCentipoints ?? 0,
        costCentipoints: cost,
        ...(waitingForPrice ? { waitingForPrice: true } : {}),
      };
    });
  } catch (err) {
    if (err instanceof SeasonChanged)
      return { ok: false, error: "seasonNotOpen" };
    if (err instanceof PhotoNotFunded) {
      console.error("[wishlists] photo gift not fully funded after a passing backed check: add rolled back");
      return { ok: false, error: "notEnoughMagic" };
    }
    throw err;
  }
}

/** A gift row as releaseGiftInSession needs it. */
export type ReleasableGift = {
  _id: unknown;
  kidId: unknown;
  familyId: unknown;
  itemId: unknown;
  /** Only gifts not yet locked can be released. */
  status: "active" | "fully_funded";
  fundedCentipoints: number;
  inventoryReserved?: boolean | null;
  seasonYear: number;
};

/**
 * THE one way a not-yet-locked gift leaves a wish list (shared by the parent's "Remove" and account/child
 * deletion, Phase 8): status → removed, its points back from escrow to available (ledger "release"), and a
 * unit the store set aside goes back to the store's stock. Runs inside the caller's transaction; the caller
 * decides what happens to the released points next (re-allocate to the next gift, or forfeit on deletion).
 * Compare-and-set on status + funded amount: throws if the row changed meanwhile (the transaction retries).
 */
export async function releaseGiftInSession(w: ReleasableGift, session: DbSession, now = new Date()): Promise<void> {
  const id = String(w._id);
  const kidId = String(w.kidId);
  const res = await WishListItem.updateOne(
    { _id: id, status: w.status, fundedCentipoints: w.fundedCentipoints },
    { $set: { status: "removed", removedAt: now } },
    { session },
  );
  if (res.modifiedCount !== 1) throw new Error("wish list item changed during removal");
  if (w.fundedCentipoints > 0) {
    const k = await Kid.updateOne(
      { _id: kidId, escrowedCentipoints: trusted({ $gte: w.fundedCentipoints }) },
      { $inc: { availableCentipoints: w.fundedCentipoints, escrowedCentipoints: -w.fundedCentipoints } },
      { session },
    );
    if (k.modifiedCount !== 1) throw new Error("escrow balance mismatch");
    await Transaction.create(
      [{ kidId, familyId: String(w.familyId), seasonYear: w.seasonYear, type: "release", amountCentipoints: w.fundedCentipoints, wishListItemId: id }],
      { session },
    );
  }
  if (w.inventoryReserved) await Item.updateOne({ _id: String(w.itemId) }, { $inc: { inventory: 1 } }, { session }); // unit back to the store
}

export type RemoveResult =
  | { ok: true; releasedCentipoints: number; kidId: string }
  | { ok: false; error: "notFound" | "seasonNotOpen" | "locked" };

/** Parent removes an item (caller checks the PIN). Only before the item locks, while the season is open. */
export async function removeFromList(
  parent: Parent,
  rawWishListItemId: string,
  now = new Date(),
): Promise<RemoveResult> {
  const id = normalizeObjectId(rawWishListItemId);
  const fid = await ownFamilyId(parent);
  if (!id || !fid) return { ok: false, error: "notFound" };
  await connectDb();
  const season = await getSeasonState(now);
  if (season.phase !== "open") return { ok: false, error: "seasonNotOpen" };

  try {
    return await withTransaction(async (session): Promise<RemoveResult> => {
      const w = await WishListItem.findOne({ _id: id, familyId: fid })
        .select(
          "kidId itemId status fundedCentipoints inventoryReserved seasonYear fullyFundedAt",
        )
        .session(session)
        .lean<{
          kidId: unknown;
          itemId: unknown;
          status: string;
          fundedCentipoints: number;
          inventoryReserved?: boolean;
          seasonYear: number;
          fullyFundedAt?: Date | null;
        }>();
      // Shared rule: only "active" gifts come off. Fully funded = secured (locks at the next daily job).
      if (!w || !isRemovable(w.status)) {
        return {
          ok: false,
          error:
            w && ["fully_funded", "locked", "shipped", "delivered"].includes(w.status)
              ? "locked"
              : "notFound",
        };
      }
      const kidId = String(w.kidId);
      // Status narrowed by the check above (only "active" reaches here).
      await releaseGiftInSession({ ...w, status: "active", _id: id, familyId: fid }, session, now);
      await allocateForKid(kidId, session, now); // released points flow to the next oldest item
      if ((await getSeasonState(new Date())).phase !== "open")
        throw new SeasonChanged(); // freeze landed mid-request: undo
      return { ok: true, releasedCentipoints: w.fundedCentipoints, kidId };
    });
  } catch (err) {
    if (err instanceof SeasonChanged)
      return { ok: false, error: "seasonNotOpen" };
    throw err;
  }
}

/** A gift picked for locking. */
type LockCandidate = { _id: unknown; kidId: unknown; familyId: unknown; seasonYear: number; fundedCentipoints: number; costCentipoints: number };

/**
 * failed = gifts parked THIS run (data problems: alert); needsAttention = all gifts parked so far (a human must
 * fix their data, then clear lockNeedsAttentionAt); remaining = gifts left for the next run (time budget used
 * up, or the database was briefly unreachable).
 */
export type LockResult = { locked: number; spentCentipoints: number; failed: number; needsAttention: number; remaining: number };

/** Gifts per run (a partial run just continues the next day) and the run's time budget (cron limit is 300 s). */
const LOCK_BATCH = 5000;
const LOCK_TIME_BUDGET_MS = 120_000;

/**
 * Lock these gifts of ONE kid and SPEND their magic, inside the caller's transaction (Phase 8, owner decision
 * 2026-11-07: "record magic as spend or we will be spending the same money twice").
 * Per gift: compare-and-set fully_funded → locked, plus one ledger "spend" row with the unique key
 * `spend:<giftId>` (the database refuses a second one, so a gift can never be spent twice: cron retries, two
 * runs at once, the one-off correction script). Then the kid's escrow goes down by the total, guarded so it can
 * never go negative. A spend is FINAL: there is no "unspend" (after lock the money and present are secured).
 */
export async function lockGiftsInSession(gifts: LockCandidate[], session: DbSession, now: Date): Promise<number> {
  const kidId = String(gifts[0]!.kidId);
  let total = 0;
  for (const w of gifts) {
    const id = String(w._id);
    const f = w.fundedCentipoints;
    // A gift is only ever fully_funded when funded === cost (planAllocation); anything else is bad data.
    if (f < 1 || f !== w.costCentipoints) throw new LedgerDataError("lock: funded != cost");
    const res = await WishListItem.updateOne(
      { _id: id, status: "fully_funded", fundedCentipoints: f, costCentipoints: f },
      { $set: { status: "locked", lockedAt: now } },
      { session },
    );
    if (res.modifiedCount !== 1) throw new RowChangedError("gift changed during lock");
    await Transaction.create(
      [{ kidId, familyId: String(w.familyId), seasonYear: w.seasonYear, type: "spend", amountCentipoints: f, wishListItemId: id, idempotencyKey: `spend:${id}` }],
      { session },
    );
    total += f;
  }
  const k = await Kid.updateOne({ _id: kidId, escrowedCentipoints: trusted({ $gte: total }) }, { $inc: { escrowedCentipoints: -total } }, { session });
  // Kid missing (deleted) or escrow lower than what these gifts hold: the records disagree. Don't guess.
  if (k.modifiedCount !== 1) throw new LedgerDataError("kid escrow out of sync during lock");
  return total;
}

/**
 * Daily: EVERY fully funded item → LOCKED and its magic SPENT (owner 2026-11-07, year-round season:
 * "lock when secured"). Locked does NOT mean "ship now": the store HOLDS it until the December ship
 * window (canShipGift in @repo/lib/season, used by fulfilment). Not done inside allocateForKid on purpose:
 * that would put spend + ledger writes inside every credit transaction. Removal is already refused from
 * the moment a gift is fully funded (isRemovable), so the gap until this job runs changes nothing.
 *
 * One transaction per KID (freeze day locks thousands of gifts: per kid is about 5x fewer round trips and
 * free of write conflicts on the same kid), within a time budget so the rest of the daily job still runs.
 * If a kid's group fails, its gifts are retried ONE BY ONE so only a bad gift is parked.
 */
export async function lockFundedItems(now = new Date(), opts: { timeBudgetMs?: number } = {}): Promise<LockResult> {
  await connectDb();
  const startedAt = Date.now();
  const outOfTime = () => Date.now() - startedAt > (opts.timeBudgetMs ?? LOCK_TIME_BUDGET_MS);
  const base = { status: "fully_funded" as const };
  const [rows, needsAttention] = await Promise.all([
    WishListItem.find({ ...base, lockNeedsAttentionAt: null })
      .select("kidId familyId seasonYear fundedCentipoints costCentipoints")
      .sort({ kidId: 1, _id: 1 })
      .limit(LOCK_BATCH)
      .lean<LockCandidate[]>(),
    WishListItem.countDocuments({ ...base, lockNeedsAttentionAt: trusted({ $ne: null }) }),
  ]);
  const out: LockResult = { locked: 0, spentCentipoints: 0, failed: 0, needsAttention, remaining: 0 };
  // A full batch means more are waiting (freeze day): count them so `remaining` tells the truth.
  if (rows.length === LOCK_BATCH) out.remaining += Math.max(0, (await WishListItem.countDocuments({ ...base, lockNeedsAttentionAt: null })) - rows.length);
  const byKid = new Map<string, LockCandidate[]>();
  for (const r of rows) byKid.set(String(r.kidId), [...(byKid.get(String(r.kidId)) ?? []), r]);
  const groups = [...byKid.values()];
  const left = (from: number) => groups.slice(from).reduce((n, x) => n + x.length, 0);

  for (let g = 0; g < groups.length; g++) {
    const gifts = groups[g]!;
    if (outOfTime()) {
      out.remaining += left(g);
      break;
    }
    try {
      // Counted only AFTER the commit (a retried transaction callback must not count twice).
      const spent = await withTransaction((session) => lockGiftsInSession(gifts, session, now));
      out.locked += gifts.length;
      out.spentCentipoints += spent;
      continue;
    } catch (err) {
      if (classifyFailure(err) === "transient") {
        console.error("[wishlists] lock stopped (database unavailable), continues next run:", err instanceof Error ? err.name : "unknown");
        out.remaining += left(g);
        break;
      }
    }
    // Bad data or a concurrent change somewhere in this kid's group: one gift at a time.
    for (const r of gifts) {
      try {
        const spent = await withTransaction((session) => lockGiftsInSession([r], session, now));
        out.locked += 1;
        out.spentCentipoints += spent;
      } catch (err) {
        const kind = classifyFailure(err);
        if (kind === "changed") continue; // removed / deleted meanwhile: nothing to do
        if (kind === "transient") {
          out.remaining += 1;
          continue;
        }
        // Error TYPE only: driver messages can contain connection details.
        console.error("[wishlists] lock+spend failed, gift parked for a human:", err instanceof Error ? err.name : "unknown");
        out.failed += 1;
        out.needsAttention += 1;
        await WishListItem.updateOne({ _id: String(r._id), status: "fully_funded" }, { $set: { lockNeedsAttentionAt: new Date() } }).catch(() => undefined);
      }
    }
  }
  return out;
}

/** Children per run whose unfinished gifts still carry an older wrapping fee (the next run continues). */
const WRAP_SWEEP_KIDS = 5000;

/**
 * Children with an unfinished gift that was last synced with ANOTHER wrapping fee than the one in force (an admin
 * changed it; or the gift is from before the feature). Row-local on purpose (WishListItem.wrapOfCents): no family is
 * read, so the cost grows with the gifts that really need a sync, not with all families.
 * (aggregate: no sanitizeFilter, raw operators; the values are server-made numbers.)
 */
async function staleWrapKidIds(seasonYear: number, limit: number, kidIds?: string[]): Promise<string[]> {
  const fee = await giftWrapCentsNow();
  const rows = await WishListItem.aggregate<{ _id: unknown }>([
    { $match: { status: "active", seasonYear, wrapOfCents: { $ne: fee }, ...(kidIds ? { kidId: { $in: kidIds.map(toObjectId) } } : {}) } },
    { $group: { _id: "$kidId" } },
    { $limit: limit },
  ]);
  return rows.map((r) => String(r._id));
}

/**
 * After an admin changed the wrapping fee: bring the unfinished gifts in step NOW, as far as the time budget goes
 * (the daily sweep continues the rest). Only gifts that are not yet fully funded change; a funded gift is never read.
 * A gift whose amount went DOWN releases the extra Magic by the existing rule (and may become fully funded).
 * `kidIds` limits it (E2E on a shared dev database).
 */
export async function resyncWrapFees(now = new Date(), { timeBudgetMs = 15_000, kidIds }: { timeBudgetMs?: number; kidIds?: string[] } = {}): Promise<{ kids: number; failed: number; left: boolean }> {
  await connectDb();
  const seasonYear = await fundingSeason(now);
  if (seasonYear === null) return { kids: 0, failed: 0, left: false };
  const started = Date.now();
  const ids = await staleWrapKidIds(seasonYear, WRAP_SWEEP_KIDS, kidIds);
  let done = 0;
  let failed = 0;
  for (const id of ids) {
    if (Date.now() - started > timeBudgetMs) return { kids: done, failed, left: true };
    try {
      await withTransaction((session) => allocateForKid(id, session, now));
      done++;
    } catch (err) {
      failed++;
      console.error("[wishlist] wrap fee sync failed for a kid:", err instanceof Error ? err.name : "unknown");
    }
  }
  return { kids: done, failed, left: ids.length === WRAP_SWEEP_KIDS };
}

/**
 * Daily safety net (and right after a donation split): any kid with available points AND
 * unfunded items gets them allocated. One transaction per kid; one failure doesn't stop the rest.
 */
export async function sweepAllocations(
  now = new Date(),
): Promise<{ kids: number; moved: number; failed: number }> {
  await connectDb();
  const seasonYear = await fundingSeason(now);
  if (seasonYear === null) return { kids: 0, moved: 0, failed: 0 };
  // Kids with spare points (few: allocation is eager), then only those with an unfunded item.
  const withPoints = await Kid.find({
    availableCentipoints: trusted({ $gt: 0 }),
    archivedAt: null,
  })
    .select("_id")
    .limit(5000)
    .lean();
  const funded: { _id: unknown }[] = [];
  // Soft prices: every child with an Elf Shop gift still collecting or waiting for its price check, spare Magic or
  // not (a missed settle after a price check is repaired here). Few rows: the small partial index serves it.
  const softKids = new Set(((await WishListItem.distinct("kidId", { soft: true, status: "active", seasonYear })) as unknown[]).map(String));
  for (const id of softKids) funded.push({ _id: id });
  // Gift wrapping: children whose unfinished gifts still carry an older fee (allocateForKid syncs them).
  for (const id of await staleWrapKidIds(seasonYear, WRAP_SWEEP_KIDS)) {
    if (softKids.has(id)) continue;
    softKids.add(id); // the set = "already queued" for the loop below
    funded.push({ _id: id });
  }
  for (const k of withPoints)
    if (
      !softKids.has(String(k._id)) &&
      await WishListItem.exists({
        kidId: String(k._id),
        seasonYear,
        status: "active",
      })
    )
      funded.push(k);
  let moved = 0;
  let failed = 0;
  for (const k of funded) {
    try {
      moved += await withTransaction((session) =>
        allocateForKid(String(k._id), session, now),
      );
    } catch (err) {
      failed++;
      console.error(
        "[wishlist] sweep failed for a kid:",
        err instanceof Error ? err.name : "unknown",
      );
    }
  }
  return { kids: funded.length, moved, failed };
}
