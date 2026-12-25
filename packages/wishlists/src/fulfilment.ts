/**
 * Gift fulfilment (Phase 6 slice 3). SERVER-ONLY.
 *
 *   fully_funded ──(next daily job; engine.lockFundedItems)──▶ locked (HELD by the store)
 *   locked + ship window open ──(store marks shipped: markShipped)──▶ shipped ──(admin: received)──▶ shipped+receivedAt
 *   ──(admin: sent to family + parent emailed)──▶ delivered                         [admin part: slice 3b]
 *   needsSubstitute ──(admin: substitute arranged with the store)──▶ back in the store's queue
 *
 * HOUSE-store gifts (Snap a Gift S3; Spirit of Santa buys them online itself, no partner store, no payout):
 *   locked ──(admin "Mark bought": markBoughtOnline, order carries only SoS-<ref>)──▶ shipped + orderedOnline
 *   ──(admin: received, NO payoutOwedCents)──▶ shipped+receivedAt ──(HELD at the warehouse until its December
 *   ship window: canShipGift, same rule as partner stores)──▶ (sent to family)──▶ delivered
 *   A house gift whose family deleted its account is never bought (nothing was spent on it yet; S3 review default).
 *
 * Year-round season (owner 2026-11-07): fully funded = SECURED. The store keeps one aside ("held for
 * December") and ships it only when its ship window is open: canShipGift() in @repo/lib/season, decided
 * PER GIFT (this season's gifts from the freeze date; an older season's gift always, so a gift locked on
 * Dec 26 is never held another year). The family is emailed only when the admin sends the gift on.
 *
 * Privacy (kids are minors; COPPA): stores see ONLY the item, a reference code and Spirit of Santa's
 * address. Never a child's or family's name, and never which family a gift is for.
 *
 * Stores are told by a DAILY DIGEST (sendStoreDigests, from the family app's money cron) instead
 * of an email per gift: fewer emails, and nothing is sent from inside a money transaction.
 * A gift is marked as "told" only AFTER its store's email went out, so a failed send is retried
 * the next day.
 */
import "server-only";
import { createHash } from "node:crypto";
import { AuditLog, connectDb, Family, Item, Kid, PlatformSettings, Store, trusted, User, WishListItem, withTransaction, type DbSession } from "@repo/db";
import { sendEmail } from "@repo/email";
import { giftReadsWrap, pricePartCents } from "@repo/lib/gift-cost";
import { normalizeObjectId } from "@repo/lib/ids";
import { localizePath } from "@repo/i18n/paths";
import { DEFAULT_LOCALE, isLocale } from "@repo/lib/locales";
import { DAY_MS } from "@repo/lib/time";
import { LOCKED_NOT_BOUGHT_ALERT_DAYS } from "@repo/lib/limits";
import { getSeasonState } from "@repo/stores/season";
import { canShipGift, newestShippableYear, shipLate, startOfDayInZone } from "@repo/lib/season";
import { formatLongDate } from "@repo/lib/format";
import { memberStore, type StoreActor } from "@repo/stores/owner";
import { partnerStoreIdFilter, platformStoreIds } from "@repo/stores/house-store";
import { isRetailerProductUrl, maxOnlineCostCents, orderOnlineInputSchema, withinAbsorbLimit } from "@repo/lib/photo-gifts";
import { familyAppOrigin, storeAppOrigin } from "@repo/stores/urls";
import { unsealJson } from "@repo/auth/sealed";
import { addressLines, deliveryAddressSchema, type DeliveryAddress } from "@repo/lib/address";
import { giftRef, legacyOrderRef } from "@repo/lib/gift-ref";
import { compareSortLabels } from "./label-sort.ts";
import { hitRateLimit, overRateLimit } from "@repo/auth/rate-limit";
import { ADDRESS_KEY, clearAddress, deletionContactAad, familyAwaitingDelivery, type DeletionContact } from "./delivery.ts";
import { owedForGift } from "./payout-amount.ts";

/**
 * The OLD reference (last 6 hex of the id). Kept as an export only for older E2E scripts that seed gifts without a
 * stored ref. Anything shown to a person uses giftRef() from @repo/lib/gift-ref (numbered ref, or this as fallback).
 */
export const orderRef = legacyOrderRef;

/**
 * Spirit of Santa's shipping address (admin Settings). Read from the model directly because
 * @repo/payments (which owns the settings service) imports this package: no import cycle.
 */
export async function shippingAddress(): Promise<string> {
  await connectDb();
  const s = await PlatformSettings.findOne({ key: "platform" }).select("shippingAddress").lean();
  return s?.shippingAddress ?? "";
}

// ── Store side ─────────────────────────────────────────────────────────────────────────

export type OrderRow = {
  id: string;
  ref: string;
  itemName: string;
  fullyFundedAt: Date | null;
  lockedAt: Date | null;
  shippedAt: Date | null;
  trackingNote: string;
};
export type StoreOrders = {
  /** Secured (fully funded or locked) but its ship window isn't open: keep one aside, don't ship yet. */
  setAside: OrderRow[];
  /** Locked AND its ship window is open: ship now. */
  ready: OrderRow[];
  /** Funded but the store had none left: Spirit of Santa arranges a substitute (admin). */
  outOfStock: OrderRow[];
  /** Shipped in the last 60 days (newest first). */
  shipped: OrderRow[];
  shippingAddress: string;
  /** THIS season's December ship window ("YYYY-MM-DD"): set-aside gifts become "ready" on `from`. */
  shipping: { open: boolean; from: string; by: string };
  /** Ready gifts are late: ask for "as soon as possible" instead of "by {shipBy}" (shipLate). */
  late: boolean;
};

const SHIPPED_HISTORY_DAYS = 60;
/** Open orders (set aside / ready / out of stock) and shipped history are capped SEPARATELY. */
const MAX_OPEN_ROWS = 1000;
const MAX_SHIPPED_ROWS = 200;

type RawWish = {
  _id: unknown;
  itemId: unknown;
  status: string;
  seasonYear: number;
  needsSubstitute?: boolean | null;
  fullyFundedAt?: Date | null;
  lockedAt?: Date | null;
  shippedAt?: Date | null;
  trackingNote?: string | null;
  /** Numbered ref ("26-0042"); missing on gifts funded before 2026-12-15 (giftRef falls back to the old code). */
  ref?: string | null;
};

/** Item names by id (one query). */
async function itemNames(ids: unknown[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.map(String))];
  if (unique.length === 0) return new Map();
  const items = await Item.find({ _id: trusted({ $in: unique }) }).select("name").lean<{ _id: unknown; name: string }[]>();
  return new Map(items.map((i) => [String(i._id), i.name]));
}

/** The signed-in owner's / rep's orders (membership re-checked in the DB). null = no store. */
export async function storeOrders(actor: StoreActor, now = new Date()): Promise<StoreOrders | null> {
  const store = await memberStore(actor);
  if (!store) return null;
  const since = new Date(now.getTime() - SHIPPED_HISTORY_DAYS * DAY_MS);
  const fields = "itemId status seasonYear needsSubstitute fullyFundedAt lockedAt shippedAt trackingNote ref";
  const season = await getSeasonState(now);
  // Two queries so a long shipped history can never push open orders off the page.
  const [open, shipped] = await Promise.all([
    WishListItem.find({ storeId: store._id, status: trusted({ $in: ["fully_funded", "locked"] }) })
      .select(fields)
      .sort({ fullyFundedAt: 1, _id: 1 })
      .limit(MAX_OPEN_ROWS)
      .lean<RawWish[]>(),
    WishListItem.find({ storeId: store._id, status: "shipped", shippedAt: trusted({ $gte: since }) })
      .select(fields)
      .sort({ shippedAt: -1, _id: 1 })
      .limit(MAX_SHIPPED_ROWS)
      .lean<RawWish[]>(),
  ]);
  const rows = [...open, ...shipped];
  const names = await itemNames(rows.map((r) => r.itemId));
  const toRow = (r: RawWish): OrderRow => ({
    id: String(r._id),
    ref: giftRef(r),
    itemName: names.get(String(r.itemId)) ?? "",
    fullyFundedAt: r.fullyFundedAt ?? null,
    lockedAt: r.lockedAt ?? null,
    shippedAt: r.shippedAt ?? null,
    trackingNote: r.trackingNote ?? "",
  });
  const out: StoreOrders = { setAside: [], ready: [], outOfStock: [], shipped: [], shippingAddress: await shippingAddress(), shipping: season.shipping, late: shipLate(season, now) };
  for (const r of rows) {
    if (r.status === "shipped") out.shipped.push(toRow(r));
    else if (r.needsSubstitute) out.outOfStock.push(toRow(r));
    else if (r.status === "locked" && canShipGift(r.seasonYear, season)) out.ready.push(toRow(r));
    else out.setAside.push(toRow(r)); // fully funded (locks tonight) or held for December
  }
  return out;
}

/**
 * Just the two numbers for the dashboard overview alert (cheap counts).
 * `storeId` MUST come from memberStore() (the caller's own store), never from user input.
 */
export async function orderCounts(storeId: unknown, now = new Date()): Promise<{ ready: number; setAside: number }> {
  await connectDb();
  const base = { storeId: String(storeId), needsSubstitute: trusted({ $ne: true }) };
  // Same split as storeOrders (canShipGift): seasonYear <= newestShippableYear ⇔ shippable now.
  const newest = newestShippableYear(await getSeasonState(now));
  const [ready, secured] = await Promise.all([
    WishListItem.countDocuments({ ...base, status: "locked", seasonYear: trusted({ $lte: newest }) }),
    WishListItem.countDocuments({ ...base, status: trusted({ $in: ["fully_funded", "locked"] }) }),
  ]);
  // Two separate reads: a gift shipped between them could make the difference -1 for a moment.
  return { ready, setAside: Math.max(0, secured - ready) };
}

export type ShipResult = { ok: true } | { ok: false; error: "notFound" | "notReady" | "notYet" };

/**
 * Store marks one gift shipped to Spirit of Santa. Only LOCKED gifts of the actor's OWN store that
 * don't wait for a substitute AND whose ship window is open (canShipGift, checked in the filter itself:
 * a crafted request can't ship a held gift early → "notYet"). Shipping after Dec 10 is still allowed
 * (a late gift beats none). Compare-and-set on the status, so a double click ships once.
 */
export async function markShipped(actor: StoreActor, rawWishId: string, trackingNote: string, now = new Date()): Promise<ShipResult> {
  const id = normalizeObjectId(rawWishId);
  const store = await memberStore(actor);
  if (!id || !store) return { ok: false, error: "notFound" };
  const newest = newestShippableYear(await getSeasonState(now));
  return withTransaction(async (session): Promise<ShipResult> => {
    const res = await WishListItem.updateOne(
      { _id: id, storeId: store._id, status: "locked", needsSubstitute: trusted({ $ne: true }), seasonYear: trusted({ $lte: newest }) },
      { $set: { status: "shipped", shippedAt: now, shippedByUserId: actor.id, ...(trackingNote ? { trackingNote } : {}) } },
      { session, runValidators: true },
    );
    if (res.modifiedCount !== 1) {
      const w = await WishListItem.findOne({ _id: id, storeId: store._id }).select("status seasonYear needsSubstitute").session(session).lean<{ status: string; seasonYear: number; needsSubstitute?: boolean }>();
      if (!w) return { ok: false, error: "notFound" };
      const held = w.status === "locked" && !w.needsSubstitute && w.seasonYear > newest;
      return { ok: false, error: held ? "notYet" : "notReady" };
    }
    await AuditLog.create(
      [{ actorUserId: actor.id, action: "wish.ship", targetType: "wish_list_item", targetId: id, details: { storeId: String(store._id), tracking: Boolean(trackingNote) } }],
      { session },
    );
    return { ok: true };
  });
}

// ── Daily store digest ─────────────────────────────────────────────────────────────────

type DigestWish = { _id: unknown; storeId: unknown; itemId: unknown; status: string; seasonYear: number; ref?: string | null };

/** "2 × Bike (refs AB12CD, EF34GH)" lines, one per item; "-" when empty. */
function listLines(rows: DigestWish[], names: Map<string, string>): string {
  if (rows.length === 0) return "-";
  const byItem = new Map<string, string[]>();
  for (const r of rows) byItem.set(String(r.itemId), [...(byItem.get(String(r.itemId)) ?? []), giftRef(r)]);
  return [...byItem.entries()].map(([itemId, refs]) => `${refs.length} × ${names.get(itemId) ?? "?"} (${refs.join(", ")})`).join("\n");
}

export type DigestResult = {
  stores: number;
  emails: number;
  /** Stores whose email couldn't go out at all (retried next run). */
  failed: number;
  /** Single recipients that failed while others of the same store got it (not retried). */
  failedRecipients: number;
  /** Stores left for the next run because this run's time budget ran out. */
  deferred: number;
  /** Gifts not even read this run (query cap, e.g. Dec 1 when months of held gifts become "ship now"). */
  remaining: number;
  skipped?: "noAddress";
};

/** Gifts read per run (the rest go out on the next run; `remaining` reports them). */
const DIGEST_ROW_CAP = 5000;
/** Resend's default limit is 2 requests/second: stay under it. */
const SEND_GAP_MS = 600;
/** Leave the rest of the daily job (5 min max) its time: unsent stores go out on the next run. */
const DIGEST_BUDGET_MS = 150_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Email each store its NEW gifts to set aside and gifts now ready to ship (owner + active reps).
 *  - Gift NOT shippable yet (this season, before the December window): reported once as "held for
 *    December" and ONLY setAsideNotifiedAt is set. Never readyNotifiedAt, or the Dec 1 "ship now" email
 *    would find nothing (year-round critique).
 *  - Gift shippable (canShipGift): fully funded → "set aside" (it locks tonight); locked → "ship now".
 *  So on the freeze date every held gift is announced once more as "ship now, by {shipBy}".
 * Waits (sends nothing) until the admin has saved Spirit of Santa's shipping address.
 * Gifts waiting for a substitute are left out (the admin deals with them; once a substitute is
 * arranged they appear in the next digest).
 */
export async function sendStoreDigests(now = new Date()): Promise<DigestResult> {
  const started = Date.now();
  await connectDb();
  const empty = { stores: 0, emails: 0, failed: 0, failedRecipients: 0, deferred: 0, remaining: 0 };
  const address = await shippingAddress();
  if (!address) return { ...empty, skipped: "noAddress" };
  // This season and LAST season only (last season's late gifts still ship in January); anything older
  // (e.g. before this feature existed) is never re-announced.
  const season = await getSeasonState(now);
  const { year } = season;
  const newest = newestShippableYear(season);
  const shippableNews = [
    { status: "fully_funded" as const, setAsideNotifiedAt: null },
    { status: "locked" as const, readyNotifiedAt: null },
  ];
  const filter = {
    needsSubstitute: trusted({ $ne: true }),
    // Partner stores only (Snap a Gift S1): the house store has nobody to email (admins buy those gifts online), and
    // without this its gifts would count as a "failed" digest on every run.
    ...(await partnerStoreIdFilter()),
    $or: [
      // Shippable seasons: the usual set-aside / ready news.
      { seasonYear: trusted({ $gte: year - 1, $lte: newest }), $or: shippableNews },
      // Held seasons (this season before its window): "held for December", told once.
      ...(newest < year ? [{ seasonYear: year, status: trusted({ $in: ["fully_funded", "locked"] as ("fully_funded" | "locked")[] }), setAsideNotifiedAt: null }] : []),
    ],
  };
  const pending = await WishListItem.find(filter)
    .select("storeId itemId status seasonYear ref")
    .sort({ _id: 1 })
    .limit(DIGEST_ROW_CAP)
    .lean<DigestWish[]>();
  if (pending.length === 0) return empty;
  const remaining = pending.length === DIGEST_ROW_CAP ? Math.max(0, (await WishListItem.countDocuments(filter)) - pending.length) : 0;
  const names = await itemNames(pending.map((p) => p.itemId));
  const byStore = new Map<string, DigestWish[]>();
  for (const p of pending) byStore.set(String(p.storeId), [...(byStore.get(String(p.storeId)) ?? []), p]);
  const link = `${storeAppOrigin()}/dashboard/orders`;

  const r: DigestResult = { ...empty, stores: byStore.size, remaining };
  const shipByDay = startOfDayInZone(season.shipping.by);
  const late = shipLate(season, now) ? "yes" : "no"; // "by {shipBy}" or "as soon as possible"
  const shipFromDay = startOfDayInZone(season.shipping.from);
  for (const [storeId, rows] of byStore) {
    if (Date.now() - started > DIGEST_BUDGET_MS) {
      r.deferred += 1; // stays pending: next run
      continue;
    }
    try {
      const store = await Store.findById(storeId).select("name ownerUserId repUserIds").lean<{ name: string; ownerUserId?: unknown; repUserIds?: unknown[] }>();
      const memberIds = store ? [store.ownerUserId, ...(store.repUserIds ?? [])].filter(Boolean).map(String) : [];
      const people = memberIds.length ? await User.find({ _id: trusted({ $in: memberIds }), status: "active" }).select("email locale").lean<{ _id: unknown; email: string; locale?: string }[]>() : [];
      if (!store || people.length === 0) {
        // Gifts are owed but nobody can be told: count it so the job reports a failure (admin follows up).
        r.failed += 1;
        console.error("[fulfilment] store has funded gifts but no active owner/rep to email:", storeId);
        continue;
      }
      // ONE rule (canShipGift): locked + shippable = ready; everything else is set aside / held.
      const isReady = (w: DigestWish) => w.status === "locked" && canShipGift(w.seasonYear, season);
      const setAside = rows.filter((w) => !isReady(w));
      const ready = rows.filter(isReady);
      // open = this season's window is open: then the set-aside rows are fully funded gifts that lock (and become
      // ready) at the next run, not "held until December" (review 2026-11-07).
      const open = season.shipping.open ? "yes" : "no";
      const values = { link, storeName: store.name, setAside: listLines(setAside, names), readyToShip: listLines(ready, names), address, late, open };
      // Key = the exact email CONTENT (gift ids + statuses + ship/hold + address): same news is never sent
      // twice, different news never collides with an old key (a gift held in March and the same gift
      // "ship now" in December are different news).
      const batch = createHash("sha256")
        .update(rows.map((w) => `${String(w._id)}:${w.status}:${isReady(w) ? "ship" : "hold"}`).sort().join(","))
        .update(`|${late}|${open}`)
        .update(`|${address}`)
        .digest("base64url")
        .slice(0, 16);
      let sent = 0;
      for (const person of people) {
        try {
          const locale = person.locale ?? DEFAULT_LOCALE;
          const dates = { shipBy: formatLongDate(shipByDay, locale), shipFrom: formatLongDate(shipFromDay, locale) };
          await sendEmail({ to: person.email, locale, template: "storeOrders", values: { ...values, ...dates }, idempotencyKey: `store-orders/${storeId}/${batch}/${String(person._id)}` });
          sent += 1;
          r.emails += 1;
        } catch (err) {
          r.failedRecipients += 1;
          console.error("[fulfilment] store digest recipient failed:", err instanceof Error ? err.name : "unknown");
        }
        await sleep(SEND_GAP_MS);
      }
      // Nobody got it → retry next run. At least one person got it → done (no daily repeats for
      // the others because of one bad address; the Orders page always shows everything).
      if (sent === 0) {
        r.failed += 1;
        continue;
      }
      const at = new Date();
      // Held / set-aside rows: ONLY setAsideNotifiedAt (so the window's "ship now" news still goes out).
      // Ready-to-ship also counts as "told to set aside".
      await WishListItem.updateMany({ _id: trusted({ $in: setAside.map((w) => w._id) }) }, { $set: { setAsideNotifiedAt: at } });
      await WishListItem.updateMany({ _id: trusted({ $in: ready.map((w) => w._id) }) }, { $set: { readyNotifiedAt: at, setAsideNotifiedAt: at } });
    } catch (err) {
      r.failed += 1;
      console.error("[fulfilment] store digest failed:", err instanceof Error ? err.name : "unknown");
    }
  }
  return r;
}

// ── Admin side (slice 3b) ──────────────────────────────────────────────────────────────
// CALLERS MUST be admins (requireRole "admin" in the page AND the Server Action). These functions
// trust the caller's role, but still check every state transition (compare-and-set) and audit it.
// Admins see who a gift is for (child's first name, family, parent email): they deliver it.

/** Missed "on its way" emails are retried by the daily job for this long after delivery. */
export const FAMILY_NOTICE_RETRY_DAYS = 14;

/**
 * Parent email state of a delivered gift (admin page):
 * emailed · pending (retried daily) · failed (retries over: contact the parent) · none (child or
 * family deleted, nobody to tell).
 */
export type FamilyNotice = "emailed" | "pending" | "failed" | "none";

export type AdminFulfilmentRow = {
  id: string;
  ref: string;
  itemName: string;
  /** A parent's surprise (2026-11-08): the team keeps it wrapped / unlabelled for the child. */
  surprise: boolean;
  /**
   * Gift wrapping (owner 2026-12-25): the family's choice as SNAPSHOTTED when the gift became fully funded
   * (WishListItem.wrap). true = wrap it; false = no wrap (also every gift funded before the feature: no fee was paid).
   * A parent's surprise is ALWAYS true (@repo/lib/gift-cost giftReadsWrap).
   */
  wrap: boolean;
  storeName: string;
  storeEmail: string;
  status: string;
  fullyFundedAt: Date | null;
  shippedAt: Date | null;
  trackingNote: string;
  receivedAt: Date | null;
  deliveredAt: Date | null;
  /** The family deleted its account: Spirit of Santa keeps this gift ("Keep" closes the row, no email). */
  familyDeletedAt: Date | null;
  /** "Deliver, then delete": the family's account is closing; send it before this date or Spirit of Santa keeps it. */
  closingBy?: Date | null;
  /** Only for gifts Spirit of Santa has (received / delivered): who it goes to. */
  kidName?: string;
  familyName?: string;
  parentEmail?: string;
  familyNotice?: FamilyNotice;
  /**
   * "To send" only: the family's delivery address as label lines (decrypted for this admin view and
   * audited), "missing" (the parent hasn't entered one yet) or "unreadable" (key changed/corrupted).
   */
  address?: string[] | "missing" | "unreadable";
  /**
   * Snap a Gift S3, "To buy online" rows only (house-store gift, locked = Christmas Magic spent): what to buy and
   * the most Spirit of Santa pays for it. productUrl is null when the stored link fails the allowlist check
   * (re-checked here so hand-made data can never become a clickable bad link).
   */
  toBuy?: {
    retailer: string;
    productUrl: string | null;
    /** What the gift was FUNDED at (its price part; fixed when it became fully funded). */
    priceCents: number;
    maxCostCents: number;
    lockedAt: Date | null;
    /** Whole days since it was secured (margin: the longer it waits, the further the retailer's price can drift). */
    daysLocked: number;
    /**
     * Soft prices: the item's CURRENT price if a price check validated it AFTER this gift was secured, else null.
     * Higher than priceCents = the retailer got dearer since: buy this one first (the list is sorted that way).
     */
    nowPriceCents: number | null;
  };
  /** A house-store gift already bought online (in transit / to send): vendor + order number to match the package. */
  boughtOnline?: { vendor: string; vendorOrderRef: string; actualCostCents: number };
};
/** Each list is the OLDEST `ADMIN_LIMIT` rows (work in order); `total` is the real count. */
export type AdminList = { rows: AdminFulfilmentRow[]; total: number };
export type AdminFulfilment = {
  /** Snap a Gift S3: house-store gifts whose Christmas Magic is spent (locked): Spirit of Santa buys them online. */
  toBuyOnline: AdminList;
  /** Funded, store had none left: arrange a substitute with the store. */
  substitutes: AdminList;
  /** Store shipped, not received yet. */
  inTransit: AdminList;
  /** Received, to send on to the family (its ship window is open, or the family is gone and the row is just closed). */
  toSend: AdminList;
  /**
   * S3 review: house-store gifts received at the warehouse BEFORE their December ship window. Read-only (no address
   * is decrypted, no button): they move to `toSend` by themselves once canShipGift says so.
   */
  heldAtWarehouse: AdminList;
  /** First day this season's gifts may go out (start of the freeze day): the "held" list says so. */
  sendFrom: Date;
  /** Sent to families in the last 30 days (newest first). */
  delivered: AdminList;
  limit: number;
};

type AdminRaw = RawWish & {
  storeId: unknown;
  kidId: unknown;
  familyId: unknown;
  receivedAt?: Date | null;
  deliveredAt?: Date | null;
  familyNotifiedAt?: Date | null;
  familyNoticeSkippedAt?: Date | null;
  familyDeletedAt?: Date | null;
  surprise?: boolean;
  orderedOnline?: { vendor: string; vendorOrderRef: string; actualCostCents: number } | null;
  costCentipoints?: number;
  priceCents?: number | null;
  wrapCents?: number | null;
  wrap?: boolean | null;
};
export const ADMIN_LIMIT = 300;

/**
 * S3 review: which received gifts may go to the family NOW (an `$or` for WishListItem filters; operators wrapped in
 * trusted() for sanitizeFilter). The SAME season rule partner gifts already follow at markShipped (canShipGift ⇔
 * seasonYear <= newestShippableYear), applied to house-store gifts here because markBoughtOnline moves them to
 * "shipped" at any time of year:
 *  - a partner-store gift: always (it only became "shipped" after passing canShipGift, and that never closes again);
 *  - a house-store gift whose ship window is open;
 *  - a gift of a deleted family: "Keep" only closes the row (nothing is sent, no email), so it never waits.
 * ONE rule for the admin list (adminFulfilment) and the compare-and-set (markSentToFamily).
 */
type HouseIds = Awaited<ReturnType<typeof platformStoreIds>>;
function sendableNow(house: HouseIds, newest: number) {
  return [{ storeId: trusted({ $nin: house }) }, { seasonYear: trusted({ $lte: newest }) }, { familyDeletedAt: trusted({ $ne: null }) }];
}
/** The complement of sendableNow among received gifts: house gifts kept at the warehouse until December. */
function heldAtWarehouseFilter(house: HouseIds, newest: number) {
  return { storeId: trusted({ $in: house }), status: "shipped" as const, receivedAt: trusted({ $ne: null }), seasonYear: trusted({ $gt: newest }), familyDeletedAt: null };
}

/** Who a gift is for, loaded in bulk (a handful of queries for any number of gifts). */
async function recipients(rows: { kidId: unknown; familyId: unknown }[]) {
  const [kids, families] = await Promise.all([
    Kid.find({ _id: trusted({ $in: [...new Set(rows.map((r) => String(r.kidId)))] }) }).select("firstName").lean<{ _id: unknown; firstName: string }[]>(),
    Family.find({ _id: trusted({ $in: [...new Set(rows.map((r) => String(r.familyId)))] }) })
      .select("familyName ownerUserId deletionRequestedAt deletionDeadline +deletionContactEnc")
      .lean<{ _id: unknown; familyName: string; ownerUserId: unknown; deletionRequestedAt?: Date; deletionDeadline?: Date; deletionContactEnc?: string }[]>(),
  ]);
  const owners = await User.find({ _id: trusted({ $in: families.map((f) => String(f.ownerUserId)) }) })
    .select("email locale status")
    .lean<{ _id: unknown; email: string; locale?: string; status: string }[]>();
  const kidBy = new Map(kids.map((k) => [String(k._id), k.firstName]));
  const famBy = new Map(families.map((f) => [String(f._id), f]));
  const ownerBy = new Map(owners.map((u) => [String(u._id), u]));
  return (r: { kidId: unknown; familyId: unknown }) => {
    const fam = famBy.get(String(r.familyId));
    // "Deliver, then delete" (Phase 8): the account and children are gone; only an encrypted contact remains.
    const closing = fam?.deletionRequestedAt
      ? { by: fam.deletionDeadline ?? null, contact: fam.deletionContactEnc ? unsealJson<DeletionContact>(fam.deletionContactEnc, deletionContactAad(String(fam._id)), ADDRESS_KEY) : null }
      : null;
    return { kidName: kidBy.get(String(r.kidId)), familyName: fam?.familyName, parent: fam ? ownerBy.get(String(fam.ownerUserId)) : undefined, closing };
  };
}

/**
 * `adminId` = the admin looking: decrypting a family's address is recorded in the audit log
 * ("family.address_view", one row per family shown, never the address itself).
 */
export async function adminFulfilment(adminId: string, now = new Date()): Promise<AdminFulfilment> {
  await connectDb();
  const fields = "itemId storeId kidId familyId status needsSubstitute fullyFundedAt lockedAt shippedAt trackingNote receivedAt deliveredAt familyNotifiedAt familyNoticeSkippedAt familyDeletedAt surprise costCentipoints priceCents wrapCents wrap orderedOnline ref";
  // Snap a Gift S3: the house store's ids (none before the seed script ran → `$in: []` matches nothing).
  const house = await platformStoreIds();
  const season = await getSeasonState(now);
  const newest = newestShippableYear(season);
  const filters = {
    // Locked = the daily job spent the Christmas Magic (final), so buying now can never lose money. Any season: a gift
    // locked in March is bought and kept at the warehouse until the December send-out. A gift waiting for a
    // substitute is in "substitutes" instead. S3 review: NOT a deleted family's gift: unlike a partner gift (already
    // set aside by its store), nothing has been bought yet, so buying it would spend new money on a gift nobody gets.
    toBuyOnline: { storeId: trusted({ $in: house }), status: "locked", needsSubstitute: trusted({ $ne: true }), familyDeletedAt: null },
    substitutes: { needsSubstitute: true, status: trusted({ $in: ["fully_funded", "locked"] }) },
    inTransit: { status: "shipped", receivedAt: null },
    // S3 review: only what may go out NOW. Early house gifts are "held" instead, so they never show a family's
    // address months ahead, never get a "Sent" button, and never push December partner gifts past ADMIN_LIMIT.
    toSend: { status: "shipped", receivedAt: trusted({ $ne: null }), $or: sendableNow(house, newest) },
    heldAtWarehouse: heldAtWarehouseFilter(house, newest),
    delivered: { status: "delivered", deliveredAt: trusted({ $gte: new Date(now.getTime() - 30 * DAY_MS) }) },
  };
  const q = (filter: Record<string, unknown>, sort: Record<string, 1 | -1>) =>
    Promise.all([WishListItem.find(filter).select(fields).sort(sort).limit(ADMIN_LIMIT).lean<AdminRaw[]>(), WishListItem.countDocuments(filter)]);
  const [toBuyOnline, substitutes, inTransit, toSend, held, delivered] = await Promise.all([
    q(filters.toBuyOnline, { lockedAt: 1, _id: 1 }),
    q(filters.substitutes, { fullyFundedAt: 1, _id: 1 }),
    q(filters.inTransit, { shippedAt: 1, _id: 1 }),
    q(filters.toSend, { receivedAt: 1, _id: 1 }),
    q(filters.heldAtWarehouse, { receivedAt: 1, _id: 1 }),
    q(filters.delivered, { deliveredAt: -1, _id: 1 }),
  ]);
  const all = [...toBuyOnline[0], ...substitutes[0], ...inTransit[0], ...toSend[0], ...held[0], ...delivered[0]];
  const [names, stores, whoFor, addresses, listings] = await Promise.all([
    itemNames(all.map((r) => r.itemId)),
    Store.find({ _id: trusted({ $in: [...new Set(all.map((r) => String(r.storeId)))] }) }).select("name contact.email").lean<{ _id: unknown; name: string; contact?: { email?: string } }[]>(),
    // To buy online: the family name + child's first name go on the internal sort label (owner default). NO address is
    // decrypted for buying (the retailer ships to Spirit of Santa's own address), nor for held gifts (not sent yet).
    recipients([...toBuyOnline[0], ...toSend[0], ...held[0], ...delivered[0]]),
    deliveryAddresses(adminId, toSend[0].map((r) => String(r.familyId))),
    onlineListings(toBuyOnline[0].map((r) => r.itemId)),
  ]);
  const storeBy = new Map(stores.map((x) => [String(x._id), x]));
  /** One "To buy online" row's buying facts. Gift price = the cost snapshot (1 centipoint = 1 retail cent). */
  const toBuy = (r: AdminRaw): NonNullable<AdminFulfilmentRow["toBuy"]> => {
    const l = listings.get(String(r.itemId));
    // The PRICE part only (never the wrapping fee: that is ours and has nothing to do with what the retailer may cost).
    const priceCents = pricePartCents({ priceCents: r.priceCents, costCentipoints: r.costCentipoints ?? 0, wrapCents: r.wrapCents });
    const securedAt = r.fullyFundedAt ?? r.lockedAt ?? null;
    const validatedLater = !!l?.checkedAt && !!securedAt && new Date(l.checkedAt).getTime() > new Date(securedAt).getTime();
    return {
      retailer: l?.retailer ?? "",
      productUrl: l?.productUrl && isRetailerProductUrl(l.productUrl) ? l.productUrl : null,
      priceCents,
      maxCostCents: maxOnlineCostCents(priceCents),
      lockedAt: r.lockedAt ?? null,
      daysLocked: r.lockedAt ? Math.max(0, Math.floor((now.getTime() - new Date(r.lockedAt).getTime()) / DAY_MS)) : 0,
      nowPriceCents: validatedLater && l?.priceCents ? l.priceCents : null,
    };
  };
  const retryUntil = (d: Date | null | undefined) => (d ? new Date(d).getTime() + FAMILY_NOTICE_RETRY_DAYS * DAY_MS : 0);
  const notice = (r: AdminRaw): FamilyNotice =>
    r.familyNotifiedAt ? "emailed" : r.familyNoticeSkippedAt ? "none" : retryUntil(r.deliveredAt) > now.getTime() ? "pending" : "failed";
  /** `withAddress`: only "To send" rows carry the (decrypted, audited) address; nothing else ever needs it. */
  const toRow = (r: AdminRaw, who: boolean, withAddress = false): AdminFulfilmentRow => {
    const st = storeBy.get(String(r.storeId));
    const w = who ? whoFor(r) : null;
    return {
      id: String(r._id),
      ref: giftRef(r),
      itemName: names.get(String(r.itemId)) ?? "",
      surprise: Boolean(r.surprise),
      wrap: giftReadsWrap(r), // a surprise ALWAYS reads WRAP (owner 2026-12-25)
      storeName: st?.name ?? "",
      storeEmail: st?.contact?.email ?? "",
      status: r.status,
      fullyFundedAt: r.fullyFundedAt ?? null,
      shippedAt: r.shippedAt ?? null,
      trackingNote: r.trackingNote ?? "",
      receivedAt: r.receivedAt ?? null,
      deliveredAt: r.deliveredAt ?? null,
      familyDeletedAt: r.familyDeletedAt ?? null,
      ...(w ? { kidName: w.kidName ?? "", familyName: w.familyName ?? "", parentEmail: w.parent?.email ?? "", familyNotice: notice(r), ...(w.closing ? { closingBy: w.closing.by } : {}) } : {}),
      ...(withAddress && r.status === "shipped" && r.receivedAt && !r.familyDeletedAt ? { address: addressView(addresses.get(String(r.familyId))) } : {}),
      ...(r.orderedOnline ? { boughtOnline: { vendor: r.orderedOnline.vendor, vendorOrderRef: r.orderedOnline.vendorOrderRef, actualCostCents: r.orderedOnline.actualCostCents } } : {}),
    };
  };
  const list = ([rows, total]: [AdminRaw[], number], who: boolean, withAddress = false): AdminList => ({ rows: rows.map((r) => toRow(r, who, withAddress)), total });
  // Owner 2026-12-25 (margin): most-drifted first (the retailer's price rose the most since the gift was secured),
  // then the oldest. The database already returned the OLDEST ADMIN_LIMIT rows; this only reorders those.
  const drift = (r: AdminFulfilmentRow) => Math.max(0, (r.toBuy?.nowPriceCents ?? 0) - (r.toBuy?.priceCents ?? 0));
  const buyRows = toBuyOnline[0].map((r) => ({ ...toRow(r, true), toBuy: toBuy(r) })).sort((a, b) => drift(b) - drift(a));
  const buyList: AdminList = { rows: buyRows, total: toBuyOnline[1] };
  return {
    toBuyOnline: buyList,
    substitutes: list(substitutes, false),
    inTransit: list(inTransit, false),
    toSend: list(toSend, true, true),
    heldAtWarehouse: list(held, true),
    sendFrom: startOfDayInZone(season.shipping.from),
    delivered: list(delivered, true),
    limit: ADMIN_LIMIT,
  };
}

/** Admin-only buying facts of house-store items (one query). Never sent to a family page. */
async function onlineListings(ids: unknown[]): Promise<Map<string, { retailer?: string; productUrl?: string; priceCents?: number; checkedAt?: Date | null }>> {
  const unique = [...new Set(ids.map(String))];
  if (unique.length === 0) return new Map();
  const items = await Item.find({ _id: trusted({ $in: unique }) })
    .select("retailer productUrl priceCents soft.checkedAt soft.flagReason")
    .lean<{ _id: unknown; retailer?: string; productUrl?: string; priceCents?: number; soft?: { checkedAt?: Date | null; flagReason?: string | null } }[]>();
  // A flagged item's stored price is the OLD one (rule 4), so it says nothing about "now": no current price then.
  return new Map(items.map((i) => [String(i._id), { retailer: i.retailer, productUrl: i.productUrl, priceCents: i.priceCents, checkedAt: i.soft?.flagReason ? null : (i.soft?.checkedAt ?? null) }]));
}

/**
 * Owner 2026-12-25 (margin protection): Elf Shop gifts whose Christmas Magic is SPENT (locked) but that nobody has
 * bought yet for more than LOCKED_NOT_BOUGHT_ALERT_DAYS. The longer a secured gift waits, the more the retailer's
 * price can drift above what the family paid, and a locked gift is never reopened or charged again: the only cure is
 * to buy it. A count only (the daily job logs it loudly): no personal data.
 */
export async function lockedNotBoughtCount(now = new Date()): Promise<{ count: number; days: number }> {
  await connectDb();
  const house = await platformStoreIds();
  const count =
    house.length === 0
      ? 0
      : await WishListItem.countDocuments({ storeId: trusted({ $in: house }), status: "locked", needsSubstitute: trusted({ $ne: true }), familyDeletedAt: null, lockedAt: trusted({ $lt: new Date(now.getTime() - LOCKED_NOT_BOUGHT_ALERT_DAYS * DAY_MS) }) });
  return { count, days: LOCKED_NOT_BOUGHT_ALERT_DAYS };
}

export type AdminStepResult = { ok: true } | { ok: false; error: "notFound" | "changed" };

/** One audited compare-and-set step on an ALREADY-normalised id. Anything not in `from` = "changed". */
async function adminStep(
  adminId: string,
  id: string,
  from: Record<string, unknown>,
  set: Record<string, unknown> | ((session: DbSession) => Promise<Record<string, unknown>>),
  unset: Record<string, 1>,
  action: "wish.substitute" | "wish.receive" | "wish.deliver" | "wish.order_online",
  details: Record<string, unknown>,
): Promise<AdminStepResult> {
  await connectDb();
  return withTransaction(async (session): Promise<AdminStepResult> => {
    // A function = values read INSIDE this transaction (e.g. the store discount for the amount owed).
    const fields = typeof set === "function" ? await set(session) : set;
    const res = await WishListItem.updateOne({ _id: id, ...from }, { $set: fields, ...(Object.keys(unset).length ? { $unset: unset } : {}) }, { session, runValidators: true });
    if (res.modifiedCount !== 1) return { ok: false, error: (await WishListItem.exists({ _id: id }).session(session)) ? "changed" : "notFound" };
    await AuditLog.create([{ actorUserId: adminId, action, targetType: "wish_list_item", targetId: id, details }], { session });
    return { ok: true };
  });
}
const notFound: AdminStepResult = { ok: false, error: "notFound" };

/**
 * The admin agreed a substitute with the store (note says what, e.g. "red bike instead of blue").
 * Clears needsSubstitute, so the gift returns to the store's Orders page and the next daily email.
 */
export function arrangeSubstitute(adminId: string, rawId: string, note: string, now = new Date()): Promise<AdminStepResult> {
  const id = normalizeObjectId(rawId);
  if (!id) return Promise.resolve(notFound);
  return adminStep(
    adminId,
    id,
    { needsSubstitute: true, status: trusted({ $in: ["fully_funded", "locked"] }) },
    { substituteArrangedAt: now, substituteNote: note, setAsideNotifiedAt: null, readyNotifiedAt: null },
    { needsSubstitute: 1 },
    "wish.substitute",
    { noteLength: note.length },
  );
}

/**
 * Spirit of Santa received the store's package. From now on the store is OWED for it (slice 5): the
 * amount is fixed here (payoutOwedCents) so a later discount change never rewrites the debt.
 * Snap a Gift S3: a HOUSE-store gift (bought online by Spirit of Santa itself) owes nobody anything: no
 * payoutOwedCents is ever set, so it can never reach a store payout. Its cost is the "Bought online" line instead.
 */
export async function markReceived(adminId: string, rawId: string, now = new Date()): Promise<AdminStepResult> {
  const id = normalizeObjectId(rawId);
  if (!id) return notFound;
  return adminStep(
    adminId,
    id,
    { status: "shipped", receivedAt: null },
    async (session) => {
      const w = await WishListItem.findById(id).select("storeId costCentipoints priceCents wrapCents").session(session).lean<{ storeId: unknown; costCentipoints: number; priceCents?: number | null; wrapCents?: number | null }>();
      // Explicit skip (owedForGift would also answer null today because the house store has no discount, but that
      // is an accident of data: an admin setting one by mistake must still never create a debt to ourselves).
      const house = w ? (await platformStoreIds(session)).some((h) => String(h) === String(w.storeId)) : false;
      // The store is owed wholesale on the PRICE part only: the gift-wrapping fee is Spirit of Santa's own service
      // fee and never part of a store payout (owner 2026-12-25).
      const owed = w && !house ? await owedForGift(w.storeId, pricePartCents(w), session) : null;
      return { receivedAt: now, receivedByUserId: adminId, ...(owed !== null ? { payoutOwedCents: owed } : {}) };
    },
    {},
    "wish.receive",
    {},
  );
}

export type SendResult = AdminStepResult | { ok: false; error: "notYet" };

/**
 * Sent on to the family → "delivered", then the parent is emailed right away (best effort: a
 * failed email is retried by the daily job; the delivery itself stands either way).
 * S3 review: the season gate (sendableNow) is IN the compare-and-set filter, so a crafted POST can't send a house
 * gift held at the warehouse before December → "notYet" (like markShipped's "notYet" for partner stores).
 */
export async function markSentToFamily(adminId: string, rawId: string, now = new Date()): Promise<SendResult> {
  const id = normalizeObjectId(rawId);
  if (!id) return notFound;
  await connectDb();
  const house = await platformStoreIds();
  const newest = newestShippableYear(await getSeasonState(now));
  const r = await adminStep(
    adminId,
    id,
    { status: "shipped", receivedAt: trusted({ $ne: null }), $or: sendableNow(house, newest) },
    { status: "delivered", deliveredAt: now, deliveredByUserId: adminId },
    {},
    "wish.deliver",
    {},
  );
  // Refused: say WHY when it's the season gate (the admin should wait, not reload). Read after the transaction: a
  // gift that changed in between only gets a different message, never a different outcome.
  if (!r.ok && r.error === "changed" && (await WishListItem.exists({ _id: id, ...heldAtWarehouseFilter(house, newest) }))) return { ok: false, error: "notYet" };
  if (r.ok) {
    await notifyFamilies([id]);
    await deleteAddressIfDone(adminId, id);
  }
  return r;
}

// ── Buying online (Snap a Gift S3, docs/plans/photo-gifts.md "Buying") ─────────────────────────────────────────────

export type OrderOnlineResult =
  | AdminStepResult
  | { ok: false; error: "invalid"; field?: string }
  /** Actual cost above price + PHOTO_GIFT_ABSORB_CENTS: not bought here (substitute flow, a later slice). */
  | { ok: false; error: "overLimit"; maxCents: number };

/**
 * An admin bought a house-store gift online (Spirit of Santa's business account, shipped to our own address, the
 * order carrying only `SoS-<ref>`): locked → "shipped" (= bought, on its way to the warehouse), with the vendor, its
 * order number and what we really paid. Then it follows the normal path: markReceived (no payout) → markSentToFamily.
 *
 *  - `raw` is re-checked with Zod HERE too (callers are Server Actions, but the rule lives with the data).
 *  - Only a HOUSE-store gift: a partner store ships its own gifts (markShipped); anything else → notFound.
 *  - Price rise rule (owner default): we absorb up to PHOTO_GIFT_ABSORB_CENTS above the gift price (the Christmas
 *    Magic already spent). Above that → "overLimit" and NOTHING changes.
 *  - Compare-and-set inside adminStep: still locked, still the house store's, not waiting for a substitute, family
 *    not deleted (S3 review), same cost as when the limit was checked; else "changed" (two admins, double click). Audited ("wish.order_online": ids, enum
 *    and cents only, never the vendor's order number).
 */
export async function markBoughtOnline(adminId: string, rawId: string, raw: unknown, now = new Date()): Promise<OrderOnlineResult> {
  const id = normalizeObjectId(rawId);
  if (!id) return notFound;
  const parsed = orderOnlineInputSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "invalid", field: String(parsed.error.issues[0]?.path[0] ?? "") };
  const v = parsed.data;
  await connectDb();
  const house = await platformStoreIds();
  const w = await WishListItem.findOne({ _id: id, storeId: trusted({ $in: house }) })
    .select("status needsSubstitute costCentipoints priceCents wrapCents familyDeletedAt")
    .lean<{ status: string; needsSubstitute?: boolean; costCentipoints: number; priceCents?: number | null; wrapCents?: number | null; familyDeletedAt?: Date | null }>();
  if (!w) return notFound;
  // Already bought / not locked yet / family deleted its account (S3 review: nobody to give it to, so nothing is
  // bought; the gift is no longer on the list): say so before judging the price (reload, don't re-type a cost).
  if (w.status !== "locked" || w.needsSubstitute || w.familyDeletedAt) return { ok: false, error: "changed" };
  // The PRICE part (1 centipoint = 1 retail cent), never the wrapping fee: the most we pay the retailer is measured
  // against what the gift itself was funded at.
  const priceCents = pricePartCents(w);
  if (!withinAbsorbLimit(priceCents, v.actualCostCents)) return { ok: false, error: "overLimit", maxCents: maxOnlineCostCents(priceCents) };
  return adminStep(
    adminId,
    id,
    // familyDeletedAt: null too: a family deleting its account between the read above and this write is still refused.
    { storeId: trusted({ $in: house }), status: "locked", needsSubstitute: trusted({ $ne: true }), costCentipoints: w.costCentipoints, familyDeletedAt: null },
    {
      status: "shipped",
      shippedAt: now,
      shippedByUserId: adminId,
      orderedOnline: { at: now, byUserId: adminId, vendor: v.vendor, vendorOrderRef: v.vendorOrderRef, actualCostCents: v.actualCostCents },
    },
    {},
    "wish.order_online",
    { vendor: v.vendor, actualCostCents: v.actualCostCents, priceCents, absorbedCents: Math.max(0, v.actualCostCents - priceCents) },
  );
}

export type SortLabel = {
  id: string;
  ref: string;
  itemName: string;
  kidName: string;
  familyName: string;
  /** A parent's surprise: the team keeps it wrapped for the child. */
  surprise: boolean;
  /** Gift wrapping: the family's choice as snapshotted at full funding (WRAP / NO WRAP on the label); a surprise is always WRAP. */
  wrap: boolean;
  /** "bought" = on its way from the retailer; "received" = at the warehouse, waiting for the December send-out. */
  stage: "bought" | "received";
  /** The family deleted its account: Spirit of Santa keeps the gift. */
  familyDeleted: boolean;
  /**
   * Owner 2026-12-15: the FULL delivery address as label lines (decrypted for this admin, audited), "missing" (the
   * parent hasn't given one yet), "unreadable" (key changed / data damaged: ask the parent), or null when the family
   * deleted its account (nothing is decrypted: nobody to ship to).
   */
  address: string[] | "missing" | "unreadable" | null;
  /** The address's state ("TX"), the first sort key; null without a readable address. */
  state: string | null;
  /**
   * When the parent last saved the address (review 2026-12-15): gifts wait months, so the label says "Address as of
   * {date}" and the page points to "To send" (always fresh) before shipping. null = no readable address, or an old
   * record without the date (the page then prints "Printed {today}").
   */
  addressAsOf: Date | null;
  /** Tie-break after the family NAME (review 2026-12-15): two "Garcia" families never interleave on the sheet. */
  familyId: string;
};

/**
 * Most labels one page shows. The sort needs the DECRYPTED state, so it can't happen in the database query: we read
 * up to this many gifts (oldest bought first), decrypt their families' addresses, and sort in memory. 1,000 is far
 * above the house store's expected volume (a few hundred Snap a Gift purchases a season) and still one quick page.
 * If there are ever more, the page says "showing N of M" and the sort covers the N shown (the oldest), so a state can
 * be split across two printings: print, send some gifts on, reload (owner told in the plan + report).
 */
export const LABELS_LIMIT = 1000;

/**
 * Internal warehouse sort labels for house-store gifts that are bought or received but not yet sent ("shipped").
 * Each label: ref + SoS- note, family name, child's first name, the item, the FULL delivery address, surprise /
 * account-deleted notes. Sorted by state, family, child, ref (label-sort.ts), families without an address last.
 *
 * `adminId` = the admin looking: addresses are decrypted ONLY through deliveryAddresses(), which writes the
 * "family.address_view" audit row (once per admin, family and day) and never logs an address.
 * Admin-only: CALLERS MUST requireRole("admin"). The retailer never sees any of this (its order says only SoS-<ref>).
 */
export async function houseSortLabels(adminId: string): Promise<{ labels: SortLabel[]; total: number; limit: number }> {
  await connectDb();
  const filter = { storeId: trusted({ $in: await platformStoreIds() }), status: "shipped" as const };
  const [rows, total] = await Promise.all([
    WishListItem.find(filter)
      .select("itemId kidId familyId receivedAt familyDeletedAt surprise wrap ref")
      .sort({ shippedAt: 1, _id: 1 })
      .limit(LABELS_LIMIT)
      .lean<{ _id: unknown; itemId: unknown; kidId: unknown; familyId: unknown; receivedAt?: Date | null; familyDeletedAt?: Date | null; surprise?: boolean; wrap?: boolean | null; ref?: string | null }[]>(),
    WishListItem.countDocuments(filter),
  ]);
  // A deleted family's gift is kept by Spirit of Santa: its address (if any is left) is never decrypted.
  const shipTo = rows.filter((r) => !r.familyDeletedAt).map((r) => String(r.familyId));
  const [names, whoFor, addresses] = await Promise.all([itemNames(rows.map((r) => r.itemId)), recipients(rows), deliveryAddresses(adminId, shipTo)]);
  const labels = rows.map((r): SortLabel => {
    const w = whoFor(r);
    const a = r.familyDeletedAt ? null : addresses.get(String(r.familyId));
    return {
      id: String(r._id),
      ref: giftRef(r),
      itemName: names.get(String(r.itemId)) ?? "",
      kidName: w.kidName ?? "",
      familyName: w.familyName ?? "",
      surprise: Boolean(r.surprise),
      wrap: giftReadsWrap(r), // a surprise ALWAYS reads WRAP (owner 2026-12-25)
      stage: r.receivedAt ? "received" : "bought",
      familyDeleted: Boolean(r.familyDeletedAt),
      address: r.familyDeletedAt ? null : addressView(a ?? undefined),
      state: a && a !== "unreadable" ? a.state : null,
      addressAsOf: a && a !== "unreadable" ? a.updatedAt : null,
      familyId: String(r.familyId),
    };
  });
  /** The pure sort's view of a label (a deleted family's null address counts as "missing"; its group wins anyway). */
  const key = (l: SortLabel) => ({
    state: l.state,
    address: Array.isArray(l.address) ? ("ok" as const) : l.address === "unreadable" ? ("unreadable" as const) : ("missing" as const),
    familyDeleted: l.familyDeleted,
    familyName: l.familyName,
    familyId: l.familyId,
    kidName: l.kidName,
    ref: l.ref,
  });
  labels.sort((x, y) => compareSortLabels(key(x), key(y)));
  return { labels, total, limit: LABELS_LIMIT };
}

// ── Delivery addresses (slice 4b) ─────────────────────────────────────────────────────

/** One family's decrypted address: label lines, the state (sort key for warehouse labels), when it was saved. */
type ReadAddress = { lines: string[]; state: string; updatedAt: Date | null };

/** What a page shows for one family: its lines, "unreadable", or "missing" (no address stored). */
function addressView(a: ReadAddress | "unreadable" | undefined): string[] | "unreadable" | "missing" {
  return a === undefined ? "missing" : a === "unreadable" ? "unreadable" : a.lines;
}

/** Audit rate-limit checks run this many at a time (1,000 labels = 1,000 families must not mean 1,000 serial trips). */
const AUDIT_CHECK_CHUNK = 25;

/**
 * Decrypt the addresses of these families for an admin. Each view is audited ("family.address_view",
 * never the address), at most ONCE per admin, family and day: refreshing the queue after every
 * "Sent" click must not flood the append-only audit log.
 * The decrypted value is re-checked with the same Zod schema the parent's form used: anything that doesn't fit
 * (damaged or hand-edited data) is "unreadable" rather than half a label.
 */
async function deliveryAddresses(adminId: string, familyIds: string[]): Promise<Map<string, ReadAddress | "unreadable">> {
  const ids = [...new Set(familyIds)];
  if (ids.length === 0) return new Map();
  const fams = await Family.find({ _id: trusted({ $in: ids }), deliveryAddressEnc: trusted({ $exists: true }) })
    .select("+deliveryAddressEnc deliveryAddressUpdatedAt")
    .lean<{ _id: unknown; deliveryAddressEnc: string; deliveryAddressUpdatedAt?: Date | null }[]>();
  const out = new Map<string, ReadAddress | "unreadable">();
  for (const f of fams) {
    const parsed = deliveryAddressSchema.safeParse(unsealJson<DeliveryAddress>(f.deliveryAddressEnc, String(f._id), ADDRESS_KEY));
    out.set(String(f._id), parsed.success ? { lines: addressLines(parsed.data), state: parsed.data.state, updatedAt: f.deliveryAddressUpdatedAt ?? null } : "unreadable");
  }
  // Audit BEFORE anything is returned, and mark the "once a day" slot only AFTER the audit row is written (review
  // 2026-12-15): if the insert fails, this throws (the page shows an error, no address) and no slot is used, so the
  // next view audits again. Order: read-only check → write audit rows → mark the slots. Two views at the very same
  // moment may both write a row: an extra audit row is harmless, a missing one is not.
  const key = (fid: string) => `address-view-audit:${adminId}:${fid}`;
  const toAudit: string[] = [];
  const fids = [...out.keys()];
  for (let i = 0; i < fids.length; i += AUDIT_CHECK_CHUNK) {
    const chunk = fids.slice(i, i + AUDIT_CHECK_CHUNK);
    const seen = await Promise.all(chunk.map((fid) => overRateLimit(key(fid), 1, 86_400)));
    chunk.forEach((fid, j) => !seen[j] && toAudit.push(fid));
  }
  if (toAudit.length > 0) {
    await AuditLog.insertMany(toAudit.map((fid) => ({ actorUserId: adminId, action: "family.address_view", targetType: "family", targetId: fid, details: {} })));
    for (let i = 0; i < toAudit.length; i += AUDIT_CHECK_CHUNK) {
      await Promise.all(toAudit.slice(i, i + AUDIT_CHECK_CHUNK).map((fid) => hitRateLimit(key(fid), 1, 86_400)));
    }
  }
  return out;
}

/** After a gift goes out: no gift left on its way to that family → its address is deleted. */
async function deleteAddressIfDone(adminId: string, wishId: string): Promise<void> {
  try {
    const w = await WishListItem.findById(wishId).select("familyId").lean<{ familyId: unknown }>();
    if (!w) return;
    const fid = String(w.familyId);
    const fam = await Family.findById(fid).select("deliveryAddressUpdatedAt").lean<{ deliveryAddressUpdatedAt?: Date | null }>();
    if (await familyAwaitingDelivery(fid)) return;
    await clearAddress(fid, "delivered", adminId, fam?.deliveryAddressUpdatedAt ?? null);
  } catch (err) {
    // The daily purge catches anything missed here.
    console.error("[fulfilment] address cleanup failed (daily job retries):", err instanceof Error ? err.name : "unknown");
  }
}

/** Daily safety net (money cron). Lives in delivery.ts (the ONE place); re-exported for the cron. */
export { purgeUnneededAddresses } from "./delivery.ts";

type NoticeTotals = { sent: number; failed: number; none: number };

/**
 * Email parents that these delivered gifts are on their way (paced under Resend's limit; all
 * lookups in bulk). familyNotifiedAt is set ONLY when an email really went out. Child or family
 * deleted (COPPA deletion) = nobody to tell → familyNoticeSkippedAt (never retried). A parent
 * account that isn't active right now counts as failed: retried while the retry window lasts.
 * Never throws for one gift; `budgetMs` stops early (the rest waits for the next run).
 */
async function notifyFamilies(ids: string[], budgetMs = Infinity): Promise<NoticeTotals> {
  const started = Date.now();
  const totals: NoticeTotals = { sent: 0, failed: 0, none: 0 };
  const rows = await WishListItem.find({ _id: trusted({ $in: ids }), status: "delivered", familyNotifiedAt: null, familyNoticeSkippedAt: null })
    .select("kidId familyId itemId surprise")
    .lean<{ _id: unknown; kidId: unknown; familyId: unknown; itemId: unknown; surprise?: boolean }[]>();
  if (rows.length === 0) return totals;
  const [names, whoFor] = await Promise.all([itemNames(rows.map((r) => r.itemId)), recipients(rows)]);
  for (const [i, r] of rows.entries()) {
    if (Date.now() - started > budgetMs) break;
    const wishId = String(r._id);
    const w = whoFor(r);
    try {
      if (w.closing) {
        // Closing family: name-less email to the kept contact, no sign-in link (account gone). Counted as sent,
        // never as a daily "failed" (the parent can't come back to fix anything).
        if (!w.closing.contact) {
          await WishListItem.updateOne({ _id: wishId, familyNotifiedAt: null }, { $set: { familyNoticeSkippedAt: new Date() } });
          totals.none += 1;
          continue;
        }
        if (i > 0) await sleep(SEND_GAP_MS);
        const cl = isLocale(w.closing.contact.locale) ? w.closing.contact.locale : DEFAULT_LOCALE;
        await sendEmail({
          to: w.closing.contact.email,
          locale: cl,
          template: "giftOnItsWayClosing",
          values: { link: `${familyAppOrigin()}${localizePath("/", cl)}`, itemName: names.get(String(r.itemId)) ?? "" },
          // Its OWN key: the email provider rejects one key reused with a different body (the normal email may
          // already have been attempted for this gift before the family started closing).
          idempotencyKey: `gift-on-its-way-closing/${wishId}`,
        });
        await WishListItem.updateOne({ _id: wishId, familyNotifiedAt: null }, { $set: { familyNotifiedAt: new Date() } });
        totals.sent += 1;
        continue;
      }
      if (!w.kidName || !w.familyName) {
        await WishListItem.updateOne({ _id: wishId, familyNotifiedAt: null }, { $set: { familyNoticeSkippedAt: new Date() } });
        totals.none += 1;
        continue;
      }
      if (!w.parent || w.parent.status !== "active") {
        totals.failed += 1; // retried tomorrow (the account may be re-activated)
        continue;
      }
      if (i > 0) await sleep(SEND_GAP_MS);
      const locale = isLocale(w.parent.locale) ? w.parent.locale : DEFAULT_LOCALE;
      await sendEmail({
        to: w.parent.email,
        locale,
        // A surprise (2026-11-08) gets its own wording: the subject (seen in any inbox list) never names the gift.
        template: r.surprise ? "surpriseOnItsWay" : "giftOnItsWay",
        values: { link: `${familyAppOrigin()}${localizePath(`/kids/${String(r.kidId)}`, locale)}`, kidName: w.kidName, itemName: names.get(String(r.itemId)) ?? "" },
        idempotencyKey: `gift-on-its-way/${wishId}`,
      });
      await WishListItem.updateOne({ _id: wishId, familyNotifiedAt: null }, { $set: { familyNotifiedAt: new Date() } });
      totals.sent += 1;
    } catch (err) {
      totals.failed += 1;
      console.error("[fulfilment] family notice failed (daily job retries):", err instanceof Error ? err.name : "unknown");
    }
  }
  return totals;
}

const FAMILY_NOTICE_BUDGET_MS = 60_000;

/**
 * Daily retry (money cron) for "on its way" emails that didn't go out, for FAMILY_NOTICE_RETRY_DAYS
 * after delivery. `failed` > 0 makes the cron report a partial failure (so someone is alerted).
 */
export async function sendFamilyNotices(now = new Date()): Promise<NoticeTotals> {
  await connectDb();
  const rows = await WishListItem.find({
    status: "delivered",
    familyNotifiedAt: null,
    familyNoticeSkippedAt: null,
    deliveredAt: trusted({ $gte: new Date(now.getTime() - FAMILY_NOTICE_RETRY_DAYS * DAY_MS) }),
  })
    .select("_id")
    .sort({ deliveredAt: 1 })
    .limit(100)
    .lean<{ _id: unknown }[]>();
  return notifyFamilies(rows.map((r) => String(r._id)), FAMILY_NOTICE_BUDGET_MS);
}
