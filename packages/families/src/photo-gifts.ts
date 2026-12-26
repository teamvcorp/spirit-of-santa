/**
 * Snap a Gift, family side (docs/plans/snap-simple.md). SERVER-ONLY.
 *
 *  - Parent (behind the PIN; the CALLER checks the unlock): per-child opt-in (the consent record) and optional max price.
 *  - Child (own page, no PIN, same signed-in family session as every kid page): `submitSnap` = one barcode number.
 *    The other way, a link to the present's page, is ./page-requests.ts and uses the same rules from here.
 *  - Reads for the pages: `snapStatus` (link + snap page), `kidSnapTiles` (fixed tiles), `parentSnapView`.
 *
 * Rules (owner 2026-12-05), all re-checked on the server: kill switch on (PlatformSettings) · child opted in · season
 * open and on/before the last snap day, OR the early window (owner 2026-12-25: Dec 26 until the season opens; the snap
 * then belongs to NEXT Christmas and nothing is added before the season is open). ONE pure rule decides both the
 * window and the season year: snapSeason (@repo/lib/photo-gifts) · a free wish-list slot IN THAT SEASON (gifts +
 * waiting requests < cap) · fewer than PHOTO_GIFT_MAX_OPEN_PER_KID waiting · daily limits.
 * Backed Christmas Magic is NOT needed to snap (the tile says "Needs N more Christmas Magic" instead).
 *
 * Owner 2026-12-26: "search our db, then upc, then request url from browser addon". Pictures and their AI calls are gone.
 */
import "server-only";
import { z } from "zod";
import { ownFamilyId, type Parent } from "@repo/auth/family-owner";
import { ipKey, rateLimitCount, takeRateLimit } from "@repo/auth/rate-limit";
import { AuditLog, connectDb, ensureLock, Item, Kid, PageRequest, PhotoGiftRequest, takeLock, trusted, withTransaction, type DbSession } from "@repo/db";
import { normalizeObjectId } from "@repo/lib/ids";
import {
  PAGE_REQUEST_RETENTION_DAYS,
  PHOTO_GIFT_MAX_OPEN_PER_KID,
  PHOTO_GIFT_PER_FAMILY_DAY,
  PHOTO_GIFT_PER_IP_DAY,
  PHOTO_GIFT_PER_KID_DAY,
  PHOTO_GIFT_RETENTION_DAYS,
} from "@repo/lib/limits";
import {
  checkedBarcode,
  barcodeOnlyName,
  hasCurrentSnapConsent,
  MAX_ONLINE_COST_CENTS,
  PHOTO_GIFT_OPEN_STATUSES,
  PHOTO_GIFT_QUIET_REJECT_REASONS,
  PHOTO_GIFTS_CONSENT_VERSION,
  snapConsentIsStale,
  snapSeason,
  snapSeasonPending,
  type SnapConsentRecord,
  type SnapSeason,
} from "@repo/lib/photo-gifts";
import { pageRequestsLock } from "@repo/lib/page-requests";
import { neededCentipoints } from "@repo/lib/gift-cost";
import { DAY_MS } from "@repo/lib/time";
import { photoGiftsSwitchOn } from "@repo/payments/settings";
import { getSeasonState } from "@repo/stores/season";
import { fakeVisionAllowed } from "@repo/vision";
import { identifyUpc } from "./upc-identify.ts";
import { fakeLookupUpc, lookupUpc, type UpcLookup } from "./upc-lookup.ts";
import { alreadyAsked, tryBarcodeMatch, type SnapMatch } from "./snap-match.ts";
import { backedAvailableCentipoints } from "@repo/wishlists/backing";
import { wrapForFamily } from "@repo/wishlists/wrap";
import { slotUse } from "@repo/wishlists/slots";

const DAY_SECONDS = 24 * 3600;
const OPEN = () => trusted({ $in: [...PHOTO_GIFT_OPEN_STATUSES] });

type KidLite = { _id: unknown; firstName: string; itemCap?: number | null; photoGifts?: SnapConsentRecord; photoGiftMaxCents?: number | null };

/** The parent's own REGISTERED, not archived child (other families' children look missing). */
export async function ownKid(parent: Parent, rawKidId: string, session?: DbSession): Promise<{ kid: KidLite; fid: string; kidId: string } | null> {
  const kidId = normalizeObjectId(rawKidId);
  const fid = await ownFamilyId(parent);
  if (!kidId || !fid) return null;
  await connectDb();
  const q = Kid.findOne({ _id: kidId, familyId: fid, archivedAt: null, "registration.status": "registered" }).select("firstName itemCap photoGifts photoGiftMaxCents");
  const kid = await (session ? q.session(session) : q).lean<KidLite>();
  return kid ? { kid, fid, kidId } : null;
}

export type SnapBlock = "off" | "closed" | "full" | "tooMany";

export type SnapStatus = {
  /** The child page shows the "Snap a gift" link only when this is true (switch on + opted in + window open). */
  linkVisible: boolean;
  /** Why a snap can't be sent right now (null = it can). */
  block: SnapBlock | null;
  /** This season's last snap day. Not shown while `early` (the snap is for next Christmas). */
  lastDay: string;
  /**
   * Early window (owner 2026-12-25: Dec 26 until the new season is open): a snap sent now is for NEXT Christmas and
   * goes on the list only after the season opens. The pages use it for their words; the family site's closed-week gate
   * uses `early && linkVisible` as its allow-list test (apps/family/components/season-gate.tsx).
   */
  early: boolean;
  /**
   * How many more pictures this child may send today (the smaller of the child's and the family's daily rest; refused
   * pictures count, owner rule). For display only ("you can send N more today"): submitSnap enforces the limit.
   */
  leftToday: number;
};

/** Pure order of the checks (the page and submitSnap agree on it). */
function blockFor(s: { switchOn: boolean; optedIn: boolean; windowOpen: boolean; used: number; cap: number; waiting: number }): SnapBlock | null {
  if (!s.switchOn || !s.optedIn) return "off";
  if (!s.windowOpen) return "closed";
  if (s.waiting >= PHOTO_GIFT_MAX_OPEN_PER_KID) return "tooMany";
  if (s.used >= s.cap) return "full";
  return null;
}

/** The same rules INSIDE a save transaction (barcode or approved link): may one more request take a place right now? */
export async function snapBlock(kid: KidLite, win: SnapSeason, use: { gifts: number; waiting: number }, session: DbSession): Promise<SnapBlock | null> {
  return blockFor({ switchOn: await photoGiftsSwitchOn(session), optedIn: hasCurrentSnapConsent(kid.photoGifts), windowOpen: win.open, used: use.gifts + use.waiting, cap: kid.itemCap ?? 5, waiting: use.waiting });
}

/** For the child's page (link) and the snap page. null = not this family's registered child. */
export async function snapStatus(parent: Parent, rawKidId: string, now = new Date()): Promise<SnapStatus | null> {
  const own = await ownKid(parent, rawKidId);
  if (!own) return null;
  const [switchOn, season] = [await photoGiftsSwitchOn(), await getSeasonState(now)];
  const win = snapSeason(season, now);
  // Slots are counted in the season the snap BELONGS to: in the closed week that is next Christmas's (empty) list, so
  // last season's gifts never block an early snap, and an early snap takes one of next year's slots.
  const { gifts, waiting } = await slotUse(own.kidId, win.seasonYear);
  // Only consent to the CURRENT wording counts (S4 review): a bumped PHOTO_GIFTS_CONSENT_VERSION hides the link.
  const optedIn = hasCurrentSnapConsent(own.kid.photoGifts);
  // Same keys and window as submitSnap's reservation, read-only. The FAMILY's daily limit counts too (review): with
  // it used up, a child would otherwise read "3 more" beside a camera button that always answers "enough for today".
  const [kidUsed, familyUsed] = [await rateLimitCount(`snap:kid:${own.kidId}`, DAY_SECONDS), await rateLimitCount(`snap:family:${own.fid}`, DAY_SECONDS)];
  return {
    leftToday: Math.max(0, Math.min(PHOTO_GIFT_PER_KID_DAY - kidUsed, PHOTO_GIFT_PER_FAMILY_DAY - familyUsed)),
    linkVisible: switchOn && optedIn && win.open,
    block: blockFor({ switchOn, optedIn, windowOpen: win.open, used: gifts + waiting, cap: own.kid.itemCap ?? 5, waiting }),
    lastDay: win.lastDay,
    early: win.early,
  };
}

/**
 * For the family site's "closed" card and banner (owner 2026-12-25): this family's children who may snap RIGHT NOW in
 * the early window. Empty unless the window is the early one, the kill switch is on and the child has the parent's
 * current opt-in, so the "Snap a Gift is open for next Christmas" line never shows to a family that can't use it.
 * First names only (the same the family's own home page shows); the caller must pass the SIGNED-IN family.
 */
export async function earlySnapKids(parent: Parent, now = new Date()): Promise<{ id: string; firstName: string }[]> {
  const fid = await ownFamilyId(parent);
  if (!fid) return [];
  await connectDb();
  const win = snapSeason(await getSeasonState(now), now);
  if (!win.early || !win.open || !(await photoGiftsSwitchOn())) return [];
  const kids = await Kid.find({ familyId: fid, archivedAt: null, "registration.status": "registered" }).sort({ createdAt: 1 }).select("firstName photoGifts").lean<KidLite[]>();
  return kids.filter((k) => hasCurrentSnapConsent(k.photoGifts)).map((k) => ({ id: String(k._id), firstName: k.firstName }));
}

/**
 * What the CHILD sees for a waiting request: fixed words only (never the AI's text). "nextChristmas" (owner
 * 2026-12-25) = an early snap the elves already priced: it can go on the list once the season is open.
 */
export type SnapTile = { id: string; kind: "checking" | "grownUp" | "needsMagic" | "nextChristmas"; needCentipoints: number };

/**
 * Tiles for the child's wish list. Rejected / expired / cancelled requests show NOTHING (owner); an added one is a
 * normal wish row by then. "needsMagic" (S5 sets ready_needs_magic) = admin price − backed Christmas Magic now, shown
 * ONLY while that is more than 0. S5 review: a covered request can still wait (kill switch, consent, the next daily
 * try); "Needs 0 more" would mislead, so it says "checking". Soft prices rule 8 (2026-12-25): an OLD price no longer
 * turns the tile into "checking": the child sees what the gift needs at the item's current price.
 */
export async function kidSnapTiles(parent: Parent, rawKidId: string, now = new Date()): Promise<SnapTile[]> {
  const own = await ownKid(parent, rawKidId);
  if (!own) return [];
  // The season a snap sent NOW belongs to (next Christmas in the closed week), so the early page shows the early
  // requests and never last season's leftovers.
  const win = snapSeason(await getSeasonState(now), now);
  const rows = await PhotoGiftRequest.find({ kidId: own.kidId, seasonYear: win.seasonYear, status: OPEN() })
    .sort({ createdAt: 1 })
    .limit(10)
    .select("status itemId listing.priceCents")
    .lean<{ _id: unknown; status: string; itemId?: unknown; listing?: { priceCents?: number | null } | null }[]>();
  // Soft prices: what the gift needs is the item's CURRENT price (it may have moved since the elves priced it).
  const ready = rows.filter((r) => r.status === "ready_needs_magic" && r.itemId).map((r) => String(r.itemId));
  const priceNow = new Map(
    ready.length === 0 ? [] : (await Item.find({ _id: trusted({ $in: ready }), privateForKidId: own.kidId }).select("priceCents").lean<{ _id: unknown; priceCents?: number | null }[]>()).map((i) => [String(i._id), i.priceCents ?? 0] as const),
  );
  let backed: number | null = null;
  // What the gift NEEDS is price + the family's wrapping part: the engine's own sum (@repo/lib/gift-cost). Review
  // 2026-12-26: with the price alone, a child with enough for the price but not for price + wrapping read "checking"
  // for ever, because the engine (rightly) would not add the gift.
  let wrapCents: number | null = null;
  const tiles: SnapTile[] = [];
  for (const r of rows) {
    // Early window: NEVER "Needs N more Christmas Magic". The magic on the account is LAST season's (it resets on
    // Jan 1), so any number here would be wrong. Fixed words instead: it goes on the list after the season opens.
    if (win.early && r.status === "ready_needs_magic") tiles.push({ id: String(r._id), kind: "nextChristmas", needCentipoints: 0 });
    else if (r.status === "ready_needs_magic" && r.listing?.priceCents) {
      // Read-only transaction: backedAvailableCentipoints reads the ledger + payments as one snapshot.
      backed ??= await withTransaction((s) => backedAvailableCentipoints(own.kidId, s, now));
      wrapCents ??= (await wrapForFamily(own.fid)).wrapCents;
      const need = neededCentipoints(priceNow.get(String(r.itemId)) || r.listing.priceCents, wrapCents) - backed;
      tiles.push(need > 0 ? { id: String(r._id), kind: "needsMagic", needCentipoints: need } : { id: String(r._id), kind: "checking", needCentipoints: 0 });
    } else tiles.push({ id: String(r._id), kind: r.status === "pending_parent" ? "grownUp" : "checking", needCentipoints: 0 });
  }
  // Links that wait for the parent's yes or no (./page-requests.ts). They take no place on the list yet.
  const links = await PageRequest.find({ kidId: own.kidId, seasonYear: win.seasonYear, status: "waiting" }).sort({ createdAt: 1 }).limit(10).select("_id").lean<{ _id: unknown }[]>();
  return [...tiles, ...links.map((l): SnapTile => ({ id: String(l._id), kind: "grownUp", needCentipoints: 0 }))];
}

/**
 * `optedIn` = consent to the CURRENT wording (snapping works). `needsReconsent` = an opt-in to OLDER wording exists:
 * snapping is off until the parent reads the new notice and confirms; turning it off still works (S4 review).
 */
export type ParentSnapKid = { id: string; firstName: string; optedIn: boolean; needsReconsent: boolean; since: Date | null; maxCents: number | null };
export type ParentSnapNote = { id: string; kidName: string; brand: string; productName: string; at: Date };
/** S5: a CLOSE match the elves found, waiting for the parent's Yes or No (title + price typed/computed by an admin). */
export type ParentSnapConfirm = { id: string; kidName: string; brand: string; productName: string; title: string; titleEs: string; /** The PRICE part. What a "Yes" takes is priceCents + the view's wrapCents (shown as one amount + the wrapping note). */ priceCents: number };
/**
 * S5 review: a priced gift (ready_needs_magic) that is NOT on the list yet, so the parent area always shows where a
 * "Yes" (or an exact match) ended up. Title + price were set by an admin; the elves add it once Christmas Magic covers it.
 */
export type ParentSnapWaiting = {
  id: string;
  kidName: string;
  title: string;
  titleEs: string;
  priceCents: number;
  /** Owner 2026-12-25: an early snap whose season is not open yet (it goes on the list after January 1 at the earliest). */
  early: boolean;
};

/**
 * The parent area: is the feature on, each child's opt-in + max, "We couldn't get this one" notes (rejected or expired
 * requests, except the ones the parent declined; the TTL removes them PHOTO_GIFT_RETENTION_DAYS after closing) and
 * (S5) the close matches waiting for the parent's Yes/No. AI text is shown to the PARENT only.
 */
export async function parentSnapView(
  parent: Parent,
  now = new Date(),
): Promise<{
  switchOn: boolean;
  kids: ParentSnapKid[];
  notes: ParentSnapNote[];
  confirm: ParentSnapConfirm[];
  waiting: ParentSnapWaiting[];
  /**
   * The family's wrapping part of ONE gift right now, cents (0 = wrapping off or not offered). Every amount the parent
   * is shown for a snapped gift is price + this, the sum the engine will really take (review 2026-12-26: the parent
   * said Yes to the price and was charged price + wrapping).
   */
  wrapCents: number;
}> {
  const fid = await ownFamilyId(parent);
  if (!fid) return { switchOn: false, kids: [], notes: [], confirm: [], waiting: [], wrapCents: 0 };
  await connectDb();
  const switchOn = await photoGiftsSwitchOn();
  const kids = await Kid.find({ familyId: fid, archivedAt: null, "registration.status": "registered" })
    .sort({ createdAt: 1 })
    .select("firstName photoGifts photoGiftMaxCents")
    .lean<KidLite[]>();
  const names = new Map(kids.map((k) => [String(k._id), k.firstName]));
  const rejected = await PhotoGiftRequest.find({ familyId: fid, status: trusted({ $in: ["rejected", "expired"] }), rejectReason: trusted({ $nin: [...PHOTO_GIFT_QUIET_REJECT_REASONS] }) })
    .sort({ closedAt: -1 })
    .limit(20)
    .select("kidId ai.brand ai.productName closedAt updatedAt")
    .lean<{ _id: unknown; kidId: unknown; ai?: { brand?: string; productName?: string }; closedAt?: Date; updatedAt?: Date }[]>();
  const asking = await PhotoGiftRequest.find({ familyId: fid, status: "pending_parent" })
    .sort({ createdAt: 1 })
    .limit(10)
    .select("kidId ai.brand ai.productName listing.displayName listing.displayNameEs listing.priceCents")
    .lean<{ _id: unknown; kidId: unknown; ai?: { brand?: string; productName?: string }; listing?: { displayName?: string; displayNameEs?: string; priceCents?: number } }[]>();
  const ready = await PhotoGiftRequest.find({ familyId: fid, status: "ready_needs_magic" })
    .sort({ createdAt: 1 })
    .limit(10)
    .select("kidId seasonYear listing.displayName listing.displayNameEs listing.priceCents")
    .lean<{ _id: unknown; kidId: unknown; seasonYear: number; listing?: { displayName?: string; displayNameEs?: string; priceCents?: number } }[]>();
  // Only read when something is waiting (most families: nothing): is that request's season still to open?
  const season = ready.length > 0 ? await getSeasonState(now) : null;
  // Only read when an amount is shown (most families: nothing waiting).
  const wrapCents = ready.length + asking.length > 0 ? (await wrapForFamily(fid)).wrapCents : 0;
  return {
    switchOn,
    wrapCents,
    kids: kids.map((k) => ({
      id: String(k._id),
      firstName: k.firstName,
      optedIn: hasCurrentSnapConsent(k.photoGifts),
      needsReconsent: snapConsentIsStale(k.photoGifts),
      since: k.photoGifts?.enabledAt ?? null,
      maxCents: k.photoGiftMaxCents ?? null,
    })),
    notes: rejected
      .filter((r) => names.has(String(r.kidId)))
      .map((r) => ({ id: String(r._id), kidName: names.get(String(r.kidId))!, brand: r.ai?.brand ?? "", productName: r.ai?.productName ?? "", at: r.closedAt ?? r.updatedAt ?? new Date(0) })),
    waiting: ready
      .filter((r) => names.has(String(r.kidId)) && (r.listing?.priceCents ?? 0) > 0)
      .map((r) => ({
        id: String(r._id),
        kidName: names.get(String(r.kidId))!,
        title: r.listing?.displayName ?? "",
        titleEs: r.listing?.displayNameEs ?? "",
        priceCents: r.listing!.priceCents!,
        early: !!season && snapSeasonPending(r.seasonYear, season),
      })),
    confirm: asking
      .filter((r) => names.has(String(r.kidId)) && (r.listing?.priceCents ?? 0) > 0)
      .map((r) => ({
        id: String(r._id),
        kidName: names.get(String(r.kidId))!,
        brand: r.ai?.brand ?? "",
        productName: r.ai?.productName ?? "",
        title: r.listing?.displayName ?? "",
        titleEs: r.listing?.displayNameEs ?? "",
        priceCents: r.listing!.priceCents!,
      })),
  };
}

export type ParentSnapResult = { ok: true } | { ok: false; error: "notFound" | "off" | "changed" | "invalid" };

/**
 * Parent turns Snap a Gift on/off for one child (CALLER checks the PIN). ON = the consent record: when, which parent,
 * which wording (PHOTO_GIFTS_CONSENT_VERSION); only while the kill switch is on. ON also REPLACES an opt-in to older
 * wording (re-consent; waiting requests stay), audited with the version it replaces. OFF always works: it removes the
 * record and CANCELS the child's waiting requests (they close and are purged later), in one audited transaction.
 * Compare-and-set on the current state, so a double click or two tabs can't write twice.
 */
export async function setSnapOptIn(parent: Parent, rawKidId: string, on: boolean, now = new Date()): Promise<ParentSnapResult> {
  const own = await ownKid(parent, rawKidId);
  if (!own) return { ok: false, error: "notFound" };
  if (on && !(await photoGiftsSwitchOn())) return { ok: false, error: "off" };
  const { kidId, fid } = own;
  await ensureLock(pageRequestsLock(fid));
  return withTransaction(async (session): Promise<ParentSnapResult> => {
    if (on) {
      // Compare-and-set: write ONLY if there is no consent to the CURRENT wording. `$ne` on the nested field matches
      // "no record at all" (missing/null) AND "record for older wording" (S4 review: a bumped version must be
      // re-consentable without turning off first, which would cancel the child's waiting requests).
      // returnDocument "before" gives the replaced wording for the audit row.
      const before = await Kid.findOneAndUpdate(
        { _id: kidId, familyId: fid, archivedAt: null, "photoGifts.consentVersion": trusted({ $ne: PHOTO_GIFTS_CONSENT_VERSION }) },
        { $set: { photoGifts: { enabledAt: now, consentVersion: PHOTO_GIFTS_CONSENT_VERSION, byUserId: parent.id } } },
        { session, runValidators: true, returnDocument: "before", projection: { "photoGifts.consentVersion": 1 } },
      ).lean<{ photoGifts?: { consentVersion?: string } | null }>();
      if (!before) return { ok: true }; // already on for this wording (another tab): nothing to record twice
      await AuditLog.create(
        [
          {
            actorUserId: parent.id,
            action: "photo_gift.optin",
            targetType: "kid",
            targetId: kidId,
            details: { consentVersion: PHOTO_GIFTS_CONSENT_VERSION, replaces: before.photoGifts?.consentVersion ?? null },
          },
        ],
        { session },
      );
      return { ok: true };
    }
    const r = await Kid.updateOne({ _id: kidId, familyId: fid, photoGifts: trusted({ $ne: null }) }, { $unset: { photoGifts: 1 } }, { session });
    if (r.modifiedCount !== 1) return { ok: true }; // already off
    // Links still waiting for this parent go too (same lock as every link that is being saved).
    await takeLock(pageRequestsLock(fid), session);
    await PageRequest.updateMany({ kidId, familyId: fid, status: "waiting" }, { $set: { status: "cancelled", closedAt: now, purgeAt: new Date(now.getTime() + PAGE_REQUEST_RETENTION_DAYS * DAY_MS) } }, { session });
    // S5 review: an approved-but-not-added request owns a live PRIVATE item in the house store. Read the open
    // requests' items first (same transaction), cancel the requests, then archive exactly those items: an open request's
    // item is never on a list (an added request isn't open), so nothing a family already has is touched.
    const open = await PhotoGiftRequest.find({ kidId, status: OPEN() }).select("itemId").session(session).lean<{ itemId?: unknown }[]>();
    const itemIds = open.flatMap((o) => (o.itemId ? [String(o.itemId)] : []));
    const cancelled = await PhotoGiftRequest.updateMany(
      { kidId, status: OPEN() },
      { $set: { status: "cancelled", closedAt: now, purgeAt: new Date(now.getTime() + PHOTO_GIFT_RETENTION_DAYS * DAY_MS) } },
      { session },
    );
    const archived = itemIds.length
      ? (await Item.updateMany({ _id: trusted({ $in: itemIds }), privateForKidId: kidId, status: "active" }, { $set: { status: "archived" } }, { session })).modifiedCount
      : 0;
    await AuditLog.create([{ actorUserId: parent.id, action: "photo_gift.optout", targetType: "kid", targetId: kidId, details: { cancelled: cancelled.modifiedCount, archivedItems: archived } }], { session });
    return { ok: true };
  });
}

/** Whole cents, ≥ 1, at most MAX_ONLINE_COST_CENTS (a typo guard; there is NO platform maximum by owner rule). */
export const photoGiftMaxSchema = z.number().int().min(1).max(MAX_ONLINE_COST_CENTS).nullable();

/** Parent's optional highest price for this child's photo gifts (null = no cap). Audited with from → to. */
export async function setPhotoGiftMax(parent: Parent, rawKidId: string, rawCents: number | null): Promise<ParentSnapResult> {
  const parsed = photoGiftMaxSchema.safeParse(rawCents);
  if (!parsed.success) return { ok: false, error: "invalid" };
  const own = await ownKid(parent, rawKidId);
  if (!own) return { ok: false, error: "notFound" };
  const from = own.kid.photoGiftMaxCents ?? null;
  const to = parsed.data;
  if (from === to) return { ok: true };
  return withTransaction(async (session): Promise<ParentSnapResult> => {
    // Compare-and-set on the value we read: a change from another tab in between → "changed" (reload and retry).
    const r = await Kid.updateOne(
      { _id: own.kidId, familyId: own.fid, photoGiftMaxCents: from },
      to === null ? { $unset: { photoGiftMaxCents: 1 } } : { $set: { photoGiftMaxCents: to } },
      { session, runValidators: true },
    );
    if (r.modifiedCount !== 1) return { ok: false, error: "changed" };
    await AuditLog.create([{ actorUserId: parent.id, action: "photo_gift.max_price", targetType: "kid", targetId: own.kidId, details: { from, to } }], { session });
    return { ok: true };
  });
}

/** needLink = nobody knows this barcode: ask for the present's page instead, NOW, while the child still wants it. */
export type SnapError = "notFound" | SnapBlock | "limit" | "badBarcode" | "needLink";
/**
 * ok without `match` = a request was saved and the elves will check it.
 * ok WITH `match` = we know this barcode already: NO request was saved (see ./snap-match.ts `SnapMatch`).
 */
export type SnapResult = { ok: true; match?: SnapMatch } | { ok: false; error: SnapError; /** needLink: the checked number, to send along with the link */ upc?: string };
export type { SnapMatch } from "./snap-match.ts";

/**
 * The child's barcode, read on the phone (or typed). Cheapest answer first, and it stops at the first one that knows:
 *  1. a toy in our Elf Shop → straight onto the list (./snap-match.ts); already asked for → says so;
 *  2. an earlier request, then the barcode database (./upc-identify.ts) → a request for the elves;
 *  3. nobody → "needLink". Nothing is saved: we could never find out later what it was.
 * No picture and no AI anywhere. `ip` = rate limit only, never stored. `lookup` = a test double for the database.
 */
export async function submitSnap(
  parent: Parent,
  rawKidId: string,
  rawUpc: unknown,
  { ip, now = new Date(), lookup }: { ip: string; now?: Date; lookup?: (upc: string) => Promise<UpcLookup> },
): Promise<SnapResult> {
  // 1. Cheap checks first (nothing counted yet).
  const own = await ownKid(parent, rawKidId);
  if (!own) return { ok: false, error: "notFound" };
  const { kidId, fid } = own;
  const status = await snapStatus(parent, kidId, now);
  if (!status) return { ok: false, error: "notFound" };
  if (status.block) return { ok: false, error: status.block };
  const upc = checkedBarcode(rawUpc);
  if (!upc) return { ok: false, error: "badBarcode" };

  // 2. Daily limits, RESERVED before the lookup (parallel tries can't slip past). Any one over → give all back.
  const taken: { undo: () => Promise<void> }[] = [];
  for (const [key, limit] of [
    [`snap:kid:${kidId}`, PHOTO_GIFT_PER_KID_DAY],
    [`snap:family:${fid}`, PHOTO_GIFT_PER_FAMILY_DAY],
    [`snap:ip:${ipKey(ip)}`, PHOTO_GIFT_PER_IP_DAY],
  ] as const) {
    const t = await takeRateLimit(key, limit, DAY_SECONDS);
    taken.push(t);
    if (!t.ok) {
      for (const u of taken) await u.undo();
      return { ok: false, error: "limit" };
    }
  }
  const giveBack = () => taken[0]!.undo(); // the CHILD's own try; the family's counter keeps the hit

  // 3. In our Elf Shop, or already asked for? A non-null answer ends here; null = no, or any doubt.
  const match = await tryBarcodeMatch(parent, { kidId, upc, now });
  if (match) {
    if (match.kind === "inShop" && match.listFull) await giveBack();
    return { ok: true, match };
  }
  const askedYear = snapSeason(await getSeasonState(now), now).seasonYear;
  // …or sent as a link that still waits for the parent (same barcode).
  if ((await alreadyAsked(kidId, askedYear, upc)) || (await PageRequest.exists({ kidId, seasonYear: askedYear, status: "waiting", "page.upc": upc }))) {
    await giveBack();
    return { ok: true, match: { kind: "listed" } };
  }

  // 4. What is it? Asked now, while the child still has the box in front of them.
  const known = await identifyUpc(upc, lookup ?? (fakeVisionAllowed() ? fakeLookupUpc : lookupUpc), now);
  if (!known) {
    await giveBack(); // not the child's mistake
    return { ok: false, error: "needLink", upc };
  }

  // 5. Save the request, re-checking everything in ONE transaction (the switch, the opt-in or the list may have
  // changed during the lookup). Writing the kid document makes a concurrent wish-list add (engine) conflict and
  // retry, so the slot count can't be passed twice.
  const saved = await withTransaction(async (session): Promise<SnapResult> => {
    const again = await ownKid(parent, kidId, session);
    if (!again) return { ok: false, error: "notFound" };
    await Kid.updateOne({ _id: kidId }, { $set: { wishListChangedAt: now } }, { session });
    // ONE rule for the window AND the year (snapSeason): in the early window the request is stored for NEXT Christmas
    // and its slot is counted there. Read again here, so a snap that straddles midnight is judged by one instant.
    const win = snapSeason(await getSeasonState(now), now);
    const block = await snapBlock(again.kid, win, await slotUse(kidId, win.seasonYear, { session }), session);
    if (block) return { ok: false, error: block };
    // The first fields are fixed neutral words: a barcode says nothing else, and the admin finds out and decides.
    const [req] = await PhotoGiftRequest.create(
      [{ familyId: fid, kidId, seasonYear: win.seasonYear, status: "pending_admin", ai: { category: "other", screenPhoto: false, brand: "", productName: barcodeOnlyName(upc), visibleIdentifiers: [], upc, ageGrade: "unknown", confidence: "high", ...known } }],
      { session },
    );
    // `early` + the year in the audit row: an admin can later see WHY a December request carries next year's number.
    await AuditLog.create(
      [{ actorUserId: parent.id, action: "photo_gift.submit", targetType: "photo_gift_request", targetId: String(req!._id), details: { kidId, seasonYear: win.seasonYear, barcode: true, ...(win.early ? { early: true } : {}) } }],
      { session },
    );
    return { ok: true };
  });
  if (!saved.ok && (saved.error === "full" || saved.error === "tooMany")) await giveBack();
  return saved;
}
