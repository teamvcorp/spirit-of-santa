/**
 * Elf Shop SOFT PRICES, server side (docs/plans/soft-prices.md, owner 2026-12-25). SERVER-ONLY.
 *
 * What lives here:
 *  - reading an item's retailer OFFERS (new shape, or an OLD one-link item read as one offer: no data migration);
 *  - the PRICE CHECK job: read every offer's page (paid AI lookups, NEVER inside a database transaction), apply the
 *    pure rules of @repo/lib/soft-price (highest validated offer + the admin's buffer; at most 20% from the last
 *    ADMIN-confirmed price without a human; otherwise hide + flag), audit every change;
 *  - the admin's offer actions (add / remove a retailer offer) and the review of a flagged item (accept / keep).
 *
 * The callers check the role: every admin function takes `adminId` and MUST only be reached after
 * requireRole("admin") (the page AND each Server Action). Every state change = compare-and-set + an audit row.
 *
 * Scope: HOUSE-store items only (public Kids' favorites and one-child photo gifts). Every query here starts from the
 * house store's id, so a partner store's item can never be read, checked or re-priced by this file.
 *
 * Cost rule (owner: "we would lose our ass"): paid lookups scale with ITEMS, never with children.
 *  - one check covers everyone who wants that item (it is stored on the item);
 *  - an item checked within SOFT_PRICE_FUNDING_FRESH_HOURS is not checked again, however many children fund it;
 *  - a child's private copy of a product BORROWS a fresh check of the same product (same productKey) for free;
 *  - one cap per run in page reads (SOFT_PRICE_LOOKUPS_PER_RUN) and a time budget.
 */
import "server-only";
import { z } from "zod";
import { hitRateLimit } from "@repo/auth/rate-limit";
import { AuditLog, connectDb, Item, PhotoGiftRequest, trusted, WishListItem, withTransaction } from "@repo/db";
import type { ITEM_STATUSES } from "@repo/db";
import { normalizeObjectId } from "@repo/lib/ids";
import {
  FAVORITE_RECHECK_DAYS,
  FAVORITE_RECHECK_MAX_FAILS,
  FAVORITE_RECHECK_PER_RUN,
  FAVORITE_STOCK,
  SOFT_PRICE_AUTO_MOVE_BPS,
  SOFT_PRICE_FUNDING_FRESH_HOURS,
  SOFT_PRICE_INLINE_CHECKS_PER_DAY,
  ORDER_CHECK_PARALLEL,
  ORDER_CHECK_RETRY_HOURS,
  SOFT_PRICE_LOOKUPS_PER_RUN,
  SOFT_PRICE_MAX_OFFERS,
} from "@repo/lib/limits";
import { isRetailerProductUrl, MAX_ONLINE_COST_CENTS, PRODUCT_URL_MAX, productKey as productKeyOf, RETAILER_IDS, UNREADABLE_RETAILERS, type FavoriteFlagReason, type RetailerId } from "@repo/lib/photo-gifts";
import { orderCheckSince } from "@repo/lib/order-reminder";
import { checkOutcome, isCheckFresh, offersOfItem, softPrice, verdictFromReading, type CheckOutcome, type OfferIgnoredReason, type OfferRow, type OfferVerdict, type PriceBuffer, type SoftOffer } from "@repo/lib/soft-price";
import { DAY_MS } from "@repo/lib/time";
import { getPriceBuffer, photoGiftsSwitchOn } from "@repo/payments/settings";
import { getHouseStoreId, platformStoreIds } from "@repo/stores/house-store";
import { isDateFrozen } from "@repo/lib/season";
import { getSeasonState } from "@repo/stores/season";
import { recheckListing, type VisionMessagesClient } from "@repo/vision";
import { settleItemRows } from "@repo/wishlists/engine";
import { toBuyFilter } from "@repo/wishlists/order-list";

const HOUR_MS = 3_600_000;
export const FUNDING_FRESH_MS = SOFT_PRICE_FUNDING_FRESH_HOURS * HOUR_MS;
/** A running check's claim is ignored after this long (the run died): another run may then take the item. */
const CLAIM_MS = 10 * 60_000;

// ── Reading an item's offers (new shape, or the old one-link shape) ──────────────────────────────────────────────

export type { OfferRow };

/** The fields of an Item the soft-price code reads (select SOFT_FIELDS). */
export type SoftItem = {
  _id: unknown;
  name: string;
  status: (typeof ITEM_STATUSES)[number];
  seasonYear: number;
  priceCents?: number | null;
  retailer?: string | null;
  productUrl?: string | null;
  productKey?: string | null;
  privateForKidId?: unknown;
  photoRequestId?: unknown;
  favorite?: { source?: string; checkedAt?: Date | null; listPriceCents?: number | null; taxShipCents?: number | null; flagReason?: string | null } | null;
  offers?: { retailer: string; url: string; key: string; listPriceCents?: number | null; taxShipCents?: number | null; checkedAt?: Date | null; verdict: string; lastSeenCents?: number | null; addedBy?: unknown }[] | null;
  soft?: { confirmedCents?: number | null; confirmedAt?: Date | null; checkedAt?: Date | null; priorityAt?: Date | null; pendingCents?: number | null; flagReason?: string | null; partialAt?: Date | null; triedAt?: Date | null; flaggedAt?: Date | null; failCount?: number | null; checkingAt?: Date | null } | null;
};
export const SOFT_FIELDS = "name status seasonYear priceCents retailer productUrl productKey privateForKidId photoRequestId favorite offers soft";

const isPublicItem = (it: Pick<SoftItem, "privateForKidId" | "favorite">) => it.privateForKidId == null && !!it.favorite?.source;

/** The last ADMIN-confirmed price (the 20% limit's base). An old item never stored one: its price IS admin-typed. */
export const confirmedCentsOf = (it: Pick<SoftItem, "soft" | "priceCents">): number => it.soft?.confirmedCents ?? it.priceCents ?? 0;
/** When the item's price was last validated as a whole (rule 7 reads this). Old items: the S6 check date. */
export const checkedAtOf = (it: Pick<SoftItem, "soft" | "favorite">): Date | null => it.soft?.checkedAt ?? it.favorite?.checkedAt ?? null;
/** Why it waits for the admin, or null. */
export const flagOf = (it: Pick<SoftItem, "soft" | "favorite">): FavoriteFlagReason | null => ((it.soft?.flagReason ?? it.favorite?.flagReason) as FavoriteFlagReason | undefined) ?? null;

/**
 * The offers of a house item. New items store them. An OLD item (made before soft prices) has ONE link and ONE price:
 * it is read as one offer, so it keeps working with no data script:
 *  - a public listing kept its admin-typed retail + tax/shipping in `favorite`;
 *  - a child's private photo gift kept them on its request's listing (looked up here by Item.photoRequestId);
 *  - if neither is known the offer is "unchecked": it can't be validated (we would not know the tax/shipping part), so
 *    its first check hides the item for the admin instead of guessing a price. Fail closed.
 */
export async function itemOffers(it: SoftItem): Promise<OfferRow[]> {
  const offers = offersOfItem(it); // the ONE reader of both shapes (pure, @repo/lib/soft-price)
  const only = offers[0];
  if (offers.length !== 1 || !only || only.verdict !== "unchecked" || !it.photoRequestId) return offers;
  const req = await PhotoGiftRequest.findById(String(it.photoRequestId)).select("itemId listing.listPriceCents listing.taxShipCents listing.capturedAt").lean<{ itemId?: unknown; listing?: { listPriceCents?: number; taxShipCents?: number; capturedAt?: Date } | null }>();
  // Only when the request still points at THIS item (a re-price made a new item with a new listing).
  if (!req?.listing?.listPriceCents || String(req.itemId ?? "") !== String(it._id)) return offers;
  return [{ ...only, listPriceCents: req.listing.listPriceCents, taxShipCents: req.listing.taxShipCents ?? 0, checkedAt: req.listing.capturedAt ?? null, verdict: "ok" }];
}

/** A brand-new offer the admin typed while looking at the retailer's page (a human validation: verdict "ok", now). */
export function adminOffer(v: { retailer: RetailerId; url: string; listPriceCents: number; taxShipCents: number }, adminId: string, now: Date): OfferRow | null {
  const key = productKeyOf(v.url);
  if (!key || !isRetailerProductUrl(v.url, v.retailer)) return null;
  return { retailer: v.retailer, url: v.url, key, listPriceCents: v.listPriceCents, taxShipCents: v.taxShipCents, checkedAt: now, verdict: "ok", lastSeenCents: v.listPriceCents, addedBy: adminId };
}

/**
 * The price of a set of offers an ADMIN just confirmed (approve, Add to shop, re-price, add/remove an offer): highest
 * validated + the buffer from PlatformSettings. No age limit on the reads: a human is looking at the pages now.
 * null = no validated offer (the caller refuses the action).
 */
export function adminPrice(offers: readonly SoftOffer[], buffer: PriceBuffer, now: Date): { priceCents: number; listPriceCents: number; taxShipCents: number } | null {
  const r = softPrice(offers, { buffer, now });
  if (!r.ok) return null;
  const w = offers[r.winner]!;
  return { priceCents: r.priceCents, listPriceCents: w.listPriceCents ?? 0, taxShipCents: w.taxShipCents };
}

/** The `soft` state an admin-confirmed price starts with (fresh: a human just checked it). */
export const adminSoft = (priceCents: number, now: Date) => ({ confirmedCents: priceCents, confirmedAt: now, checkedAt: now, failCount: 0 });

// ── The price check ──────────────────────────────────────────────────────────────────────────────────────────────

export type PriceCheckTotals = {
  skipped?: "seasonNotOpen" | "switchOff";
  /** Items looked at (paid or borrowed). */
  checked: number;
  /** Of those, the ones a child was waiting on (rule 7 priority). */
  priority: number;
  /** Page reads paid for in this run. */
  lookups: number;
  /** Items that reused a fresh check of the same product (no page read). */
  borrowed: number;
  /** Price unchanged / moved up / moved down (within the limit). */
  same: number;
  up: number;
  down: number;
  /** Hidden for the admin (beyond the limit, no validated offer, repeated failures). */
  flagged: number;
  retry: number;
  /** Lost a compare-and-set (an admin changed the item meanwhile) or another run holds it. */
  changed: number;
  /** Something broke on our side while checking (database, code): the gift is untouched, the others go on. */
  errors: number;
  /** The AI service was busy or refused (nothing changed; many in one run = look at the AI account). */
  aiBusy: number;
  /** Still due when the cap or the time budget ran out (next run). */
  left: number;
};

/** Total time one run may spend (the daily cron has 300 s for everything; the money steps come first). */
const CHECK_TIME_BUDGET_MS = 90_000;
/** Don't START an item with less time than this left (a page read takes ~10-30 s; a cut-short read "fails"). */
const CHECK_MIN_START_MS = 20_000;
/** The nightly job has time and more runs: it only starts an item that can surely finish (our own time limit would look like a failed page). */
const ORDER_MIN_START_MS = 60_000;
/** This many "AI busy" answers in one run = stop the run. */
const AI_BUSY_STOP = 5;

type Reading = { verdict: OfferVerdict; listPriceCents: number | null; seenCents: number | null; at: Date };
export type ItemCheckResult = { outcome: CheckOutcome["kind"] | "changed" | "busy" | "noOffers"; lookups: number; borrowed: boolean; /** nothing was decided because the AI service was busy or refused */ aiBusy?: true; priceCents?: number; moved?: "same" | "up" | "down" };

/**
 * May a check RAISE an item's price by itself right now? While the season is OPEN, and during an admin's emergency
 * force-freeze of an open season (the engine keeps its open-season rules then; review 2). Not in the December
 * freeze (review 2026-12-26, the FROZEN RULE: from the freeze DATE the amount an existing unfinished gift needs
 * never goes up), and not once the season is closed.
 * While frozen a rise is flagged for the admin instead (checkOutcome): the stored price stays. Whatever the admin
 * then decides only counts for gifts added later / next season: the engine (allocateForKid) never raises an existing
 * active gift while the season is frozen, so a parent who is paying, or has paid, the amount the pay-up page showed
 * always completes the gift. Our buffer and the buying-day limit carry the difference.
 */
export async function risesAllowed(now: Date): Promise<boolean> {
  const s = await getSeasonState(now);
  return s.phase === "open" || (s.phase === "frozen" && !isDateFrozen(s));
}

/**
 * Check ONE house item now: claim it, read (or borrow) every offer, decide, write + audit. Never called inside a
 * transaction (page reads are network calls that take seconds); only the final write is one.
 *  - `maxLookups`: page reads this call may pay for. Not enough for all its offers → nothing is read ("busy").
 *  - Compare-and-set on the price + status we read: an admin's change in between wins (outcome "changed").
 * Returns what happened; the CALLER settles the children waiting on this item (P2: settleItemRows).
 */
export async function checkItemPrice(
  rawItemId: string,
  { now = new Date(), client, maxLookups = SOFT_PRICE_MAX_OFFERS, timeoutMs = CHECK_TIME_BUDGET_MS, buffer, allowUp, houseId }: { now?: Date; client?: VisionMessagesClient; maxLookups?: number; timeoutMs?: number; buffer?: PriceBuffer; allowUp?: boolean; houseId?: string } = {},
): Promise<ItemCheckResult> {
  const id = normalizeObjectId(rawItemId);
  const none: ItemCheckResult = { outcome: "noOffers", lookups: 0, borrowed: false };
  if (!id) return none;
  await connectDb();
  const house = houseId ?? (await getHouseStoreId());
  if (!house) return none;
  // The claim: one run at a time per item (two cron runs, or the cron and a parent's pay-up check, never pay twice).
  const claimAt = new Date();
  const it = await Item.findOneAndUpdate(
    { _id: id, storeId: house, status: "active", "soft.checkingAt": trusted({ $not: { $gt: new Date(claimAt.getTime() - CLAIM_MS) } }) },
    { $set: { "soft.checkingAt": claimAt } },
    { returnDocument: "before", projection: SOFT_FIELDS },
  ).lean<SoftItem>();
  if (!it) return { ...none, outcome: "busy" };
  const release = () => Item.updateOne({ _id: id, "soft.checkingAt": claimAt }, { $unset: { "soft.checkingAt": "" } }).catch(() => undefined);
  if (!it.priceCents || it.priceCents < 1) {
    await release();
    return none;
  }
  const offers = await itemOffers(it);
  const priority = !!it.soft?.priorityAt;
  const useBuffer = buffer ?? (await getPriceBuffer());
  const up = allowUp ?? (await risesAllowed(now));

  // 1. The readings: borrowed from a fresh check of the SAME product when there is one, else paid page reads.
  const readings = new Map<string, Reading>();
  let lookups = 0;
  let borrowed = false;
  // An "unchecked" offer has no known tax/shipping: reading its page could not validate it, so we don't pay for it.
  const readable = offers.filter((o) => o.verdict !== "unchecked" || o.listPriceCents !== null);
  if (readable.length > 0 && it.productKey) {
    const sibling = await Item.findOne({ storeId: house, productKey: it.productKey, _id: trusted({ $ne: id }), "soft.checkedAt": trusted({ $gte: new Date(now.getTime() - FUNDING_FRESH_MS) }), "soft.flagReason": null })
      .sort({ "soft.checkedAt": -1 })
      .select("offers")
      .lean<Pick<SoftItem, "offers">>();
    const theirs = new Map((sibling?.offers ?? []).map((o) => [o.key, o]));
    // Only when that check read EVERY page this item needs (same links), within the freshness window.
    if (readable.every((o) => isCheckFresh(theirs.get(o.key)?.checkedAt, now, FUNDING_FRESH_MS))) {
      for (const o of readable) {
        const s = theirs.get(o.key)!;
        readings.set(o.key, { verdict: s.verdict as OfferVerdict, listPriceCents: s.listPriceCents ?? null, seenCents: s.lastSeenCents ?? null, at: new Date(s.checkedAt!) });
      }
      borrowed = true;
    }
  }
  // Review 2, L7: the run before this one ended in "try again" (a page did not load). The pages that DID load then
  // were saved with their read date (step 3) and the item remembers that date (soft.partialAt), so we don't pay to
  // read them a second time: an offer read at EXACTLY that moment, with a definitive verdict and still inside the
  // freshness window, counts as read. Nothing else is ever reused (not an older reading, not an admin's new offer).
  // The item's check date stays honest: it is the OLDEST read used.
  const partialAt = it.soft?.partialAt ? new Date(it.soft.partialAt).getTime() : 0;
  if (!borrowed && partialAt > 0 && (it.soft?.failCount ?? 0) > 0) {
    for (const o of readable) {
      if (o.verdict === "fetch_failed" || o.verdict === "unchecked" || !o.checkedAt) continue;
      if (new Date(o.checkedAt).getTime() === partialAt && isCheckFresh(o.checkedAt, now, FUNDING_FRESH_MS))
        readings.set(o.key, { verdict: o.verdict as OfferVerdict, listPriceCents: o.listPriceCents ?? null, seenCents: o.lastSeenCents ?? null, at: new Date(o.checkedAt) });
    }
  }
  const toRead = borrowed ? [] : readable.filter((o) => !readings.has(o.key));
  if (toRead.length > 0) {
    if (toRead.length > maxLookups) {
      await release();
      return { ...none, outcome: "busy" };
    }
    // All of this item's pages at once: the wait is one page's time, not the sum. Outside any transaction.
    const read = await Promise.all(toRead.map((o) => recheckListing({ retailer: o.retailer, url: o.url, title: it.name }, { client, totalTimeoutMs: timeoutMs })));
    lookups = toRead.length;
    // Our AI service was busy: nothing is known about the pages. Leave the gift exactly as it was; a later run asks again.
    if (read.some((r) => r.kind === "failed" && r.busy)) {
      await release();
      return { outcome: "busy", lookups, borrowed: false, aiBusy: true };
    }
    toRead.forEach((o, i) => {
      const r = read[i]!;
      const verdict = verdictFromReading(r);
      const seen = r.kind === "read" ? r.priceCents : null;
      readings.set(o.key, { verdict, listPriceCents: verdict === "ok" ? seen : o.listPriceCents, seenCents: seen, at: now });
    });
  }

  // 2. The offers as they are after this check, and the decision (pure rules).
  const after: OfferRow[] = offers.map((o) => {
    const r = readings.get(o.key);
    if (!r) return o;
    // A page that could not be loaded keeps its last read date: "we looked" must not make an old price look fresh.
    return { ...o, verdict: r.verdict, listPriceCents: r.listPriceCents, lastSeenCents: r.seenCents ?? o.lastSeenCents ?? null, checkedAt: r.verdict === "fetch_failed" ? o.checkedAt : r.at };
  });
  const result = softPrice(after, { buffer: useBuffer, now, maxAgeMs: FUNDING_FRESH_MS });
  const confirmed = confirmedCentsOf(it);
  // Two failed checks on the SAME day (the nightly job, the morning job, the admin's button) count as one: a store that
  // is down for a few hours must not hide a gift.
  const sameDay = !!it.soft?.triedAt && now.getTime() - new Date(it.soft.triedAt).getTime() < ORDER_CHECK_RETRY_HOURS * HOUR_MS;
  const failsBefore = Math.max(0, (it.soft?.failCount ?? 0) - (sameDay ? 1 : 0));
  // currentCents: with a page that did not load, the price never moves DOWN in this check (the failed offer may be the dearest one).
  const outcome = checkOutcome({ confirmedCents: confirmed, result, failsBefore, maxFails: FAVORITE_RECHECK_MAX_FAILS, limitBps: SOFT_PRICE_AUTO_MOVE_BPS, allowUp: up, currentCents: it.priceCents });
  // The item is only as fresh as its OLDEST validated read (a borrowed check is not "now").
  const checkedAt = new Date(Math.min(now.getTime(), ...after.flatMap((o) => (o.verdict === "ok" && o.checkedAt ? [new Date(o.checkedAt).getTime()] : []))));
  const pub = isPublicItem(it);
  const winner = result.ok ? after[result.winner]! : null;

  // 3. The write (one short transaction) + audit. Compare-and-set on what we read.
  const set: Record<string, unknown> = { "soft.confirmedCents": confirmed, "soft.triedAt": now };
  // partialAt is cleared by every check that reaches a decision, and set again below when this one does not.
  const unset: Record<string, ""> = { "soft.checkingAt": "", "soft.partialAt": "" };
  if (outcome.kind === "retry") {
    set["soft.failCount"] = failsBefore + 1;
    // Pages paid for in THIS run that loaded (their offers get read date `now` below): remember the date.
    if (toRead.some((o) => readings.get(o.key)?.verdict !== "fetch_failed")) {
      set["soft.partialAt"] = now;
      delete unset["soft.partialAt"];
    }
    // Keep what the pages that DID load said (L7); an offer whose page failed stays exactly as it was stored. The
    // item's price and check date are not touched: nothing is decided on half a reading.
    set.offers = offers.map((o, i) => (readings.has(o.key) && readings.get(o.key)!.verdict !== "fetch_failed" ? after[i]! : o));
  } else {
    set.offers = after;
    if (outcome.kind === "price") {
      set.priceCents = outcome.priceCents;
      set["soft.checkedAt"] = checkedAt;
      set["soft.failCount"] = 0;
      Object.assign(unset, { "soft.priorityAt": "", "soft.flagReason": "", "soft.flaggedAt": "", "soft.pendingCents": "" });
      if (pub) {
        // The older S6 fields stay in step (the admin list, the Jan 1 copy and old readers use them).
        set["favorite.checkedAt"] = checkedAt;
        set["favorite.failCount"] = 0;
        set["favorite.bufferBps"] = useBuffer.bps;
        if (winner) Object.assign(set, { "favorite.listPriceCents": winner.listPriceCents, "favorite.taxShipCents": winner.taxShipCents, "favorite.lastSeenCents": winner.lastSeenCents ?? winner.listPriceCents });
      }
    } else {
      // Flag: the stored price is NOT changed (rule 4). A public listing leaves the gift browser (status hidden); a
      // child's private copy stays "active" so their own page still shows it, but it can't fund while flagged.
      set["soft.flagReason"] = outcome.reason;
      set["soft.flaggedAt"] = now;
      set["soft.failCount"] = outcome.reason === "fetch_failed" ? failsBefore + 1 : failsBefore;
      if (outcome.pendingCents) set["soft.pendingCents"] = outcome.pendingCents;
      else unset["soft.pendingCents"] = "";
      unset["soft.priorityAt"] = "";
      if (pub) Object.assign(set, { status: "hidden", "favorite.flagReason": outcome.reason, "favorite.flaggedAt": now });
    }
  }
  const done = await withTransaction(async (session) => {
    const r = await Item.updateOne({ _id: id, storeId: house, status: "active", priceCents: it.priceCents, "soft.checkingAt": claimAt }, { $set: set, $unset: unset }, { session, runValidators: true });
    if (r.modifiedCount !== 1) return false;
    await AuditLog.create(
      [
        {
          action: "shop.recheck",
          targetType: "item",
          targetId: id,
          // Old/new cents and counts only: no links (rule 4), nothing about any child.
          details: {
            outcome: outcome.kind,
            ...(outcome.kind === "price" ? { from: it.priceCents, to: outcome.priceCents, moved: outcome.moved } : {}),
            ...(outcome.kind === "flag" ? { reason: outcome.reason, priceCents: it.priceCents, pendingCents: outcome.pendingCents ?? null } : {}),
            confirmedCents: confirmed,
            offers: after.length,
            valid: after.length - result.ignored.length,
            ignored: result.ignored.map((i) => i.reason),
            lookups,
            borrowed,
            priority,
            public: pub,
          },
        },
      ],
      { session },
    );
    return true;
  });
  if (!done) {
    await release();
    return { outcome: "changed", lookups, borrowed };
  }
  return { outcome: outcome.kind, lookups, borrowed, ...(outcome.kind === "price" ? { priceCents: outcome.priceCents, moved: outcome.moved } : {}) };
}

/**
 * Run after an item's check or an admin's price action changed something: the children with an ACTIVE gift of that
 * item are settled (engine settleItemRows): a waiting gift locks at the validated price, or needs a little more, or
 * gets Magic back. Never throws: the price itself is already saved, and the daily sweep settles whoever this missed.
 */
export async function priceChanged(itemId: string, now: Date): Promise<void> {
  try {
    await settleItemRows(itemId, now);
  } catch (e) {
    // The price itself is saved; the daily sweep settles whoever this missed.
    console.error("[soft-price] settling waiting gifts failed (the daily job retries):", e instanceof Error ? e.name : "unknown");
  }
}

/**
 * THE price-check job (family daily cron; also the admin's "Check prices now").
 *  1. PRIORITY: items a child is waiting on (Item.soft.priorityAt, oldest first). While the season is open or frozen.
 *     (While FROZEN no gift waits for a check any more: the engine secures a covered gift at its stored amount. A
 *     check that still runs then can only lower an amount or flag a rise for the admin.)
 *  The Snap a Gift switch OFF = no page reads at all (that is what the switch is for). Gifts that already exist are
 *  not harmed by it: in the open season a covered Elf Shop gift waits, visibly ("checking the price"), with its
 *  Christmas Magic on it; from the freeze on it is secured at its stored amount and an unfinished one can be paid up.
 *  2. EVERY WEEK, WHAT WE ARE ABOUT TO BUY (owner 2026-12-26): each gift on the order list is read about once a week
 *     (its own nightly job, /api/cron/prices), so Fulfilment and the monthly email know today's price. Never gifts with
 *     an offer of UNREADABLE_RETAILERS: those pages always fail, and two failures hide a gift. Never flagged gifts: they
 *     wait for the admin. Both are marked "check price" on the order list instead (@repo/wishlists/order-list).
 *     The rest of the shop is not re-read: a gift's price is checked when a child is ready to fund it (1).
 * One cap for both, in page reads (`lookups`), priority served first, and one time budget.
 * `itemIds` limits it (E2E on a shared dev database).
 */
export async function runPriceChecks(
  now = new Date(),
  { client, itemIds, lookups = SOFT_PRICE_LOOKUPS_PER_RUN, routineItems = FAVORITE_RECHECK_PER_RUN, timeBudgetMs = CHECK_TIME_BUDGET_MS, routine: mode = "order", only, parallel = 1 }: { client?: VisionMessagesClient; itemIds?: string[]; lookups?: number; routineItems?: number; timeBudgetMs?: number; /** "shop" = every shared gift older than FAVORITE_RECHECK_DAYS (no job asks for it; scripts/e2e do) */ routine?: "order" | "shop"; /** just one of the two steps (each cron job does its own) */ only?: "funding" | "order"; /** items checked at the same time */ parallel?: number } = {},
): Promise<PriceCheckTotals> {
  const totals: PriceCheckTotals = { checked: 0, priority: 0, lookups: 0, borrowed: 0, same: 0, up: 0, down: 0, flagged: 0, retry: 0, changed: 0, errors: 0, aiBusy: 0, left: 0 };
  await connectDb();
  const season = await getSeasonState(now);
  if (season.phase !== "open" && season.phase !== "frozen") return { ...totals, skipped: "seasonNotOpen" };
  if (!(await photoGiftsSwitchOn())) return { ...totals, skipped: "switchOff" };
  const houseId = await getHouseStoreId();
  if (!houseId) return totals;
  const cap = Math.max(0, Math.min(Math.floor(lookups) || 0, SOFT_PRICE_LOOKUPS_PER_RUN));
  // A zero budget must mean NO page reads (each costs an API call).
  if (cap === 0) return totals;
  const scope = itemIds ? { _id: trusted({ $in: itemIds }) } : {};
  const base = { storeId: houseId, seasonYear: season.year, status: "active" as const, ...scope };
  // Priority: `$gt: epoch` (not `$ne: null`) so the small partial index on soft.priorityAt can serve it.
  const waiting = only === "order" ? [] : await Item.find({ ...base, "soft.priorityAt": trusted({ $gt: new Date(0) }) })
    .sort({ "soft.priorityAt": 1, _id: 1 })
    .limit(500)
    .select("_id")
    .lean<{ _id: unknown }[]>();
  const routineCap = only === "funding" ? 0 : Math.max(0, Math.min(Math.floor(routineItems) || 0, FAVORITE_RECHECK_PER_RUN));
  const since = mode === "order" ? orderCheckSince(now, season.dates) : null;
  const toBuy = since && routineCap > 0 ? await WishListItem.distinct("itemId", toBuyFilter(await platformStoreIds())) : [];
  const due =
    since && toBuy.length > 0
      ? await Item.find({
          $and: [
            base,
            { _id: trusted({ $in: toBuy }) },
            { $or: [{ "soft.checkedAt": trusted({ $lt: since }) }, { "soft.checkedAt": null }] },
            { $or: [{ "soft.triedAt": trusted({ $lt: new Date(now.getTime() - ORDER_CHECK_RETRY_HOURS * HOUR_MS) }) }, { "soft.triedAt": null }] },
          ],
          "soft.flagReason": null,
          retailer: trusted({ $nin: [...UNREADABLE_RETAILERS] }),
          "offers.retailer": trusted({ $nin: [...UNREADABLE_RETAILERS] }),
        })
          .sort({ "soft.checkedAt": 1, _id: 1 })
          .limit(500)
          .select("productKey")
          .lean<{ _id: unknown; productKey?: string }[]>()
      : [];
  // Ten children's own copies of one toy: read it once, then the other nine borrow that reading for free. So every
  // product goes first; its copies only start when all of those are finished (`copyIds` below).
  const products = new Set<string>();
  const copies: typeof due = [];
  const firsts = due.filter((d) => {
    if (!d.productKey || !products.has(d.productKey)) return products.add(d.productKey ?? String(d._id));
    copies.push(d);
    return false;
  });
  const routine: { _id: unknown }[] =
    mode === "order"
      ? [...firsts, ...copies]
      : season.phase === "open" && routineCap > 0
      ? await Item.find({ ...base, privateForKidId: null, "favorite.source": trusted({ $exists: true }), "favorite.checkedAt": trusted({ $lt: new Date(now.getTime() - FAVORITE_RECHECK_DAYS * DAY_MS) }) })
          .sort({ "favorite.checkedAt": 1, _id: 1 })
          .limit(routineCap)
          .select("_id")
          .lean<{ _id: unknown }[]>()
      : [];
  // (Review 2026-12-26: no extra "pay-up" checks any more. Under the frozen rule a parent pays the STORED amount and
  // the gift is secured at it, so reading pages for gifts in pay-up would be paid lookups that change nothing.)
  const copyIds = new Set(copies.map((c) => String(c._id)));
  const seen = new Set<string>();
  const queue: { id: string; priority: boolean }[] = [];
  for (const [rows, priority] of [[waiting, true], [routine, false]] as const)
    for (const r of rows) {
      const id = String(r._id);
      if (!seen.has(id)) queue.push({ id, priority });
      seen.add(id);
    }
  const [buffer, allowUp] = [await getPriceBuffer(), await risesAllowed(now)];
  const started = Date.now();
  let next = 0;
  let reserved = 0; // page reads the running checks may still pay for, so parallel checks can't pass the cap together
  const worker = async (until: number) => {
    while (next < until) {
      const remaining = timeBudgetMs - (Date.now() - started);
      const lookupsLeft = Math.min(cap - totals.lookups - reserved, SOFT_PRICE_MAX_OFFERS);
      // The budget bounds the WHOLE step; an item is not started with too little time left (it would "fail" unfairly).
      if (remaining <= 0 || remaining < Math.min(only === "order" ? ORDER_MIN_START_MS : CHECK_MIN_START_MS, timeBudgetMs / 2) || lookupsLeft <= 0) return;
      // The AI service keeps refusing: stop asking, the next run tries again.
      if (totals.aiBusy >= AI_BUSY_STOP) return;
      const q = queue[next++]!;
      reserved += lookupsLeft;
      // Gifts we are about to buy may follow a rise even in the December pay-up days: hiding them would only hide today's
      // price from Fulfilment. No child pays more: the engine never raises an existing gift once the season is frozen.
      const r = await checkItemPrice(q.id, { now, client, maxLookups: lookupsLeft, timeoutMs: remaining, buffer, allowUp: allowUp || (!q.priority && mode === "order"), houseId })
        // One broken item must not stop the others, or throw away the pages they are reading (and paying for) right now.
        .catch((e: unknown) => {
          console.error("[soft-price] check failed:", e instanceof Error ? e.name : "unknown");
          return null;
        })
        .finally(() => (reserved -= lookupsLeft));
      if (!r) {
        totals.errors += 1;
        continue;
      }
      totals.lookups += r.lookups;
      if (r.outcome === "noOffers") continue;
      if (r.aiBusy) {
        totals.aiBusy += 1;
        continue;
      }
      if (r.outcome === "busy" || r.outcome === "changed") {
        totals.changed += 1;
        continue;
      }
      totals.checked += 1;
      if (q.priority) totals.priority += 1;
      if (r.borrowed) totals.borrowed += 1;
      if (r.outcome === "retry") totals.retry += 1;
      else if (r.outcome === "flag") totals.flagged += 1;
      else totals[r.moved ?? "same"] += 1;
      if (r.outcome === "price" || r.outcome === "flag") await priceChanged(q.id, now);
    }
  };
  // Copies are the end of the queue: a second round, so the reading they borrow is already saved.
  const firstCopy = queue.findIndex((q) => !q.priority && copyIds.has(q.id));
  for (const until of firstCopy < 0 ? [queue.length] : [firstCopy, queue.length])
    await Promise.all(Array.from({ length: Math.max(1, Math.min(Math.floor(parallel) || 1, ORDER_CHECK_PARALLEL)) }, () => worker(until)));
  totals.left = queue.length - next;
  return totals;
}

// ── Admin: offers ────────────────────────────────────────────────────────────────────────────────────────────────

export type OfferChangeResult = { ok: true; priceCents: number } | { ok: false; error: "invalid" | "notFound" | "changed" | "exists" | "tooMany" | "lastOffer" | "limit" };

export const addOfferSchema = z
  .object({
    retailer: z.enum(RETAILER_IDS),
    productUrl: z.string().trim().max(PRODUCT_URL_MAX),
    listPriceCents: z.number().int().min(1).max(MAX_ONLINE_COST_CENTS),
    taxShipCents: z.number().int().min(0).max(MAX_ONLINE_COST_CENTS),
    /** The price the admin's page showed: compare-and-set, a stale tab changes nothing. */
    seenPriceCents: z.number().int().min(1).max(MAX_ONLINE_COST_CENTS * 2),
    /** The admin looked at the page: this exact product, in stock, sold by the retailer itself. */
    sameProduct: z.literal(true),
    inStock: z.literal(true),
  })
  .superRefine((v, ctx) => {
    if (!isRetailerProductUrl(v.productUrl, v.retailer)) ctx.addIssue({ code: "custom", path: ["productUrl"], message: "not this retailer's product link" });
  });

const houseItemFilter = (id: string, houseId: string) => ({ _id: id, storeId: houseId, privateForKidId: null, "favorite.source": trusted({ $exists: true }) });

/** Write an admin-confirmed set of offers + its price. Compare-and-set on the price and status the admin saw. */
async function saveAdminOffers(
  admin: string,
  id: string,
  houseId: string,
  it: SoftItem,
  offers: OfferRow[],
  buffer: PriceBuffer,
  now: Date,
  audit: Record<string, unknown>,
): Promise<OfferChangeResult> {
  const priced = adminPrice(offers, buffer, now);
  if (!priced) return { ok: false, error: "lastOffer" };
  const r = await withTransaction(async (session) => {
    const w = await Item.updateOne(
      { ...houseItemFilter(id, houseId), status: it.status, priceCents: it.priceCents },
      {
        $set: {
          offers,
          priceCents: priced.priceCents,
          inventory: FAVORITE_STOCK,
          "soft.confirmedCents": priced.priceCents,
          "soft.confirmedAt": now,
          "favorite.listPriceCents": priced.listPriceCents,
          "favorite.taxShipCents": priced.taxShipCents,
          "favorite.bufferBps": buffer.bps,
        },
      },
      { session, runValidators: true },
    );
    if (w.modifiedCount !== 1) return false;
    await AuditLog.create([{ actorUserId: admin, action: "shop.offer", targetType: "item", targetId: id, details: { ...audit, from: it.priceCents, to: priced.priceCents, offers: offers.length } }], { session });
    return true;
  });
  if (!r) return { ok: false, error: "changed" };
  await priceChanged(id, now);
  return { ok: true, priceCents: priced.priceCents };
}

/**
 * Admin adds ONE more retailer offer to a public Elf Shop item (rule 1). The admin typed its retail price and
 * tax/shipping while looking at the page (a human validation), so the price is recomputed at once: highest validated
 * offer + buffer, and that price is the new ADMIN-confirmed base. A product link already on the item → "exists".
 */
export async function addOffer(adminId: string, rawItemId: string, raw: unknown, now = new Date()): Promise<OfferChangeResult> {
  const admin = normalizeObjectId(adminId);
  const id = normalizeObjectId(rawItemId);
  const parsed = addOfferSchema.safeParse(raw);
  if (!admin || !id || !parsed.success) return { ok: false, error: "invalid" };
  const v = parsed.data;
  const offer = adminOffer({ retailer: v.retailer, url: v.productUrl, listPriceCents: v.listPriceCents, taxShipCents: v.taxShipCents }, admin, now);
  if (!offer) return { ok: false, error: "invalid" };
  await connectDb();
  const houseId = await getHouseStoreId();
  if (!houseId) return { ok: false, error: "notFound" };
  const it = await Item.findOne(houseItemFilter(id, houseId)).select(SOFT_FIELDS).lean<SoftItem>();
  if (!it) return { ok: false, error: "notFound" };
  if (it.priceCents !== v.seenPriceCents) return { ok: false, error: "changed" };
  const offers = await itemOffers(it);
  if (offers.some((o) => o.key === offer.key)) return { ok: false, error: "exists" };
  if (offers.length >= SOFT_PRICE_MAX_OFFERS) return { ok: false, error: "tooMany" };
  return saveAdminOffers(admin, id, houseId, it, [...offers, offer], await getPriceBuffer(), now, { op: "add", retailer: v.retailer, listPriceCents: v.listPriceCents, taxShipCents: v.taxShipCents });
}

const removeOfferSchema = z.object({ key: z.string().min(3).max(600), seenPriceCents: z.number().int().min(1).max(MAX_ONLINE_COST_CENTS * 2) });

/**
 * Admin removes an offer. At least one VALIDATED offer must remain ("lastOffer": stop sharing the item instead).
 * The price is recomputed from the offers that stay (it may go down: a human decision, audited).
 */
export async function removeOffer(adminId: string, rawItemId: string, raw: unknown, now = new Date()): Promise<OfferChangeResult> {
  const admin = normalizeObjectId(adminId);
  const id = normalizeObjectId(rawItemId);
  const parsed = removeOfferSchema.safeParse(raw);
  if (!admin || !id || !parsed.success) return { ok: false, error: "invalid" };
  await connectDb();
  const houseId = await getHouseStoreId();
  if (!houseId) return { ok: false, error: "notFound" };
  const it = await Item.findOne(houseItemFilter(id, houseId)).select(SOFT_FIELDS).lean<SoftItem>();
  if (!it) return { ok: false, error: "notFound" };
  if (it.priceCents !== parsed.data.seenPriceCents) return { ok: false, error: "changed" };
  const offers = await itemOffers(it);
  const gone = offers.find((o) => o.key === parsed.data.key);
  if (!gone) return { ok: false, error: "changed" };
  return saveAdminOffers(admin, id, houseId, it, offers.filter((o) => o !== gone), await getPriceBuffer(), now, { op: "remove", retailer: gone.retailer });
}

// ── Admin: review of a flagged item, and "check now" ─────────────────────────────────────────────────────────────

export type ReviewResult = { ok: true; priceCents: number } | { ok: false; error: "invalid" | "notFound" | "changed" | "noPending" };
const reviewSchema = z.object({ decision: z.enum(["accept", "keep"]), seenPriceCents: z.number().int().min(1).max(MAX_ONLINE_COST_CENTS * 2), /** 0 = the flag carries no found price (only "keep" is possible). */ seenPendingCents: z.number().int().min(0).max(MAX_ONLINE_COST_CENTS * 2) });

/**
 * The admin's answer to a FLAGGED item (rule 4 / rule 10), for a public listing OR a child's private photo gift:
 *  - "accept": the price the check found becomes the price (and the new ADMIN-confirmed base). Only a "price_jump"
 *              flag carries such a price. That price was READ ON THE FLAG DAY, so the item counts as checked THEN, not
 *              now (review 2026-12-26: an old reading must not look fresh): when that is too old for a gift to be
 *              secured on, a priority check is queued and gifts wait for it;
 *  - "keep":   the old price stays and is confirmed again (the admin looked at the retailer pages: the reading was
 *              wrong, or we take it). Possible for EVERY flag reason, so a child waiting on a flagged item always has
 *              a way forward that a human decided.
 * Either way the item is shown again. "keep" counts as freshly checked (a human just looked). The third choice, "stop
 * sharing", is the existing share switch.
 * While the season is FROZEN an accepted higher price only counts for gifts added later / next season: the engine
 * never raises an existing unfinished gift then (the frozen rule), so this action can not strand a paid gift. Compare-and-set on the price AND the pending price the admin saw.
 * Teaching note: "keep" on a real rise means Spirit of Santa pays the difference on buying day. That is why it is a
 * human decision with an audit row, never an automatic one.
 */
export async function reviewFlaggedPrice(adminId: string, rawItemId: string, raw: unknown, now = new Date()): Promise<ReviewResult> {
  const admin = normalizeObjectId(adminId);
  const id = normalizeObjectId(rawItemId);
  const parsed = reviewSchema.safeParse(raw);
  if (!admin || !id || !parsed.success) return { ok: false, error: "invalid" };
  const v = parsed.data;
  await connectDb();
  const houseId = await getHouseStoreId();
  if (!houseId) return { ok: false, error: "notFound" };
  const it = await Item.findOne({ _id: id, storeId: houseId, status: trusted({ $in: ["active", "hidden"] }) }).select(SOFT_FIELDS).lean<SoftItem>();
  if (!it || !it.priceCents) return { ok: false, error: "notFound" };
  const flag = flagOf(it);
  const pending = it.soft?.flagReason === "price_jump" ? (it.soft.pendingCents ?? 0) : 0;
  if (!flag || (v.decision === "accept" && pending < 1)) return { ok: false, error: "noPending" };
  if (it.priceCents !== v.seenPriceCents || pending !== v.seenPendingCents) return { ok: false, error: "changed" };
  const to = v.decision === "accept" ? pending : it.priceCents;
  const pub = isPublicItem(it);
  // When was the price we are about to store actually read? keep = now (the admin looked); accept = the flag day.
  const readAt = v.decision === "accept" ? new Date(it.soft?.flaggedAt ?? checkedAtOf(it) ?? 0) : now;
  const queueCheck = !isCheckFresh(readAt, now, FUNDING_FRESH_MS);
  const done = await withTransaction(async (session) => {
    const w = await Item.updateOne(
      { _id: id, storeId: houseId, status: it.status, priceCents: it.priceCents, "soft.pendingCents": pending > 0 ? pending : null, "soft.flagReason": (it.soft?.flagReason ?? null) as FavoriteFlagReason | null },
      {
        $set: { priceCents: to, status: "active", "soft.confirmedCents": to, "soft.confirmedAt": now, "soft.checkedAt": readAt, "soft.failCount": 0, ...(queueCheck ? { "soft.priorityAt": now } : {}), ...(pub ? { "favorite.checkedAt": readAt, "favorite.failCount": 0 } : {}) },
        $unset: { "soft.flagReason": "", "soft.flaggedAt": "", "soft.pendingCents": "", ...(queueCheck ? {} : { "soft.priorityAt": "" }), ...(pub ? { "favorite.flagReason": "", "favorite.flaggedAt": "" } : {}) },
      },
      { session, runValidators: true },
    );
    if (w.modifiedCount !== 1) return false;
    await AuditLog.create([{ actorUserId: admin, action: "shop.review", targetType: "item", targetId: id, details: { decision: v.decision, reason: flag, from: it.priceCents, to, pendingCents: pending || null, public: pub } }], { session });
    return true;
  });
  if (!done) return { ok: false, error: "changed" };
  await priceChanged(id, now);
  return { ok: true, priceCents: to };
}

export type CheckNowResult = { ok: true; outcome: ItemCheckResult["outcome"]; priceCents?: number } | { ok: false; error: "invalid" | "notFound" | "limit" | "off" };

/**
 * "Check prices now" for one item (the admin's button). Pay-up no longer calls it (review 2026-12-26: a parent pays
 * the stored amount; see startPayUp).
 * Counted against one whole-site daily limit BEFORE any page is read (each check is up to SOFT_PRICE_MAX_OFFERS paid
 * lookups). Reads nothing if the item was validated inside `freshMs` (default: the funding window).
 */
export async function checkPriceNow(rawItemId: string, { now = new Date(), client, freshMs = FUNDING_FRESH_MS, actorId = null }: { now?: Date; client?: VisionMessagesClient; freshMs?: number; actorId?: string | null } = {}): Promise<CheckNowResult> {
  const id = normalizeObjectId(rawItemId);
  if (!id) return { ok: false, error: "invalid" };
  await connectDb();
  if (!(await photoGiftsSwitchOn())) return { ok: false, error: "off" };
  const houseId = await getHouseStoreId();
  if (!houseId) return { ok: false, error: "notFound" };
  const it = await Item.findOne({ _id: id, storeId: houseId, status: "active" }).select(SOFT_FIELDS).lean<SoftItem>();
  if (!it) return { ok: false, error: "notFound" };
  // Already fresh: no lookup, whoever asks and however often (cost scales with items, not with people).
  if (!flagOf(it) && isCheckFresh(checkedAtOf(it), now, freshMs)) return { ok: true, outcome: "price", priceCents: it.priceCents ?? 0 };
  if (!(await hitRateLimit("softcheck:all", SOFT_PRICE_INLINE_CHECKS_PER_DAY, 24 * 3600))) return { ok: false, error: "limit" };
  const r = await checkItemPrice(id, { now, client, houseId });
  if (actorId) await AuditLog.create({ actorUserId: actorId, action: "shop.recheck", targetType: "item", targetId: id, details: { via: "check_now", outcome: r.outcome, lookups: r.lookups } });
  if (r.outcome === "price" || r.outcome === "flag") await priceChanged(id, now);
  return { ok: true, outcome: r.outcome, ...(r.priceCents !== undefined ? { priceCents: r.priceCents } : {}) };
}

/** Why each offer does not count right now, for the admin's item form (same rule as the price). */
export function offerNotes(offers: readonly OfferRow[], now: Date): (OfferIgnoredReason | null)[] {
  const r = softPrice(offers, { buffer: { bps: 0, minCents: 0 }, now });
  const by = new Map(r.ignored.map((i) => [i.index, i.reason]));
  return offers.map((_, i) => by.get(i) ?? null);
}
