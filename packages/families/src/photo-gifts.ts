/**
 * Snap a Gift, family side (S4, docs/plans/photo-gifts.md). SERVER-ONLY.
 *
 *  - Parent (behind the PIN; the CALLER checks the unlock): per-child opt-in (the consent record) and optional max price.
 *  - Child (own page, no PIN, same signed-in family session as every kid page): `submitSnap` = photo → AI → request.
 *  - Reads for the pages: `snapStatus` (link + snap page), `kidSnapTiles` (fixed tiles, NO AI text), `parentSnapView`.
 *
 * Rules (owner 2026-12-05), all re-checked on the server: kill switch on (PlatformSettings) · child opted in · season
 * open and on/before the last snap day, OR the early window (owner 2026-12-25: Dec 26 until the season opens; the snap
 * then belongs to NEXT Christmas and nothing is added before the season is open). ONE pure rule decides both the
 * window and the season year: snapSeason (@repo/lib/photo-gifts) · a free wish-list slot IN THAT SEASON (gifts +
 * waiting requests < cap) · fewer
 * than PHOTO_GIFT_MAX_OPEN_PER_KID waiting · daily limits (kid 3, family 10, IP 20, whole site 200 AI calls).
 * Backed Christmas Magic is NOT needed to snap (the tile says "Needs N more Christmas Magic" instead).
 *
 * BARCODE MATCH (docs/plans/upc-match.md Part B, owner 2026-12-25): a snapped BARCODE that is already saved on a toy
 * in the Elf Shop is not a request at all. That toy goes on the wish list like the child's own "Add" tap on a Kids'
 * favorite (same Christmas Magic, slot, parent-maximum, price and secure rules; no admin step), or the child is told
 * it is already there / shown the toy's page. See ./snap-match.ts. Only in an OPEN season, never for an early snap,
 * never for the "picture of the present" button. No match, or any doubt → the request below, unchanged.
 *
 * The photo: size check → server re-encode (sharp, in memory, EXIF gone) → ONE AI call → dropped. It is never written
 * anywhere. A reject or "busy" stores NOTHING about the photo (a reject leaves one anonymous audit row: kid id + reason).
 */
import "server-only";
import { z } from "zod";
import { ownFamilyId, type Parent } from "@repo/auth/family-owner";
import { ipKey, rateLimitCount, takeRateLimit } from "@repo/auth/rate-limit";
import { AuditLog, connectDb, Item, Kid, PhotoGiftRequest, trusted, withTransaction, type DbSession } from "@repo/db";
import { normalizeObjectId } from "@repo/lib/ids";
import {
  PHOTO_GIFT_AI_CALLS_PER_DAY,
  PHOTO_GIFT_MAX_BYTES,
  PHOTO_GIFT_MAX_EDGE_PX,
  PHOTO_GIFT_MAX_OPEN_PER_KID,
  PHOTO_GIFT_PER_FAMILY_DAY,
  PHOTO_GIFT_PER_IP_DAY,
  PHOTO_GIFT_PER_KID_DAY,
  PHOTO_GIFT_RETENTION_DAYS,
} from "@repo/lib/limits";
import {
  checkedBarcode,
  barcodeOnlyUpc,
  hasCurrentSnapConsent,
  MAX_ONLINE_COST_CENTS,
  PHOTO_GIFT_OPEN_STATUSES,
  PHOTO_GIFT_QUIET_REJECT_REASONS,
  PHOTO_GIFTS_CONSENT_VERSION,
  snapConsentIsStale,
  snapSeason,
  snapSeasonPending,
  type SnapConsentRecord,
  type SnapHint,
  type SnapRejectReason,
} from "@repo/lib/photo-gifts";
import { neededCentipoints } from "@repo/lib/gift-cost";
import { DAY_MS } from "@repo/lib/time";
import { photoGiftsSwitchOn } from "@repo/payments/settings";
import { ImageUploadError, processVisionPhoto } from "@repo/storage/images";
import { getSeasonState } from "@repo/stores/season";
import { decideBarcode, fakeVisionAllowed, identifyProduct, type VisionMessagesClient } from "@repo/vision";
import { identifyUpc, type KnownUpc } from "./upc-identify.ts";
import { fakeLookupUpc, lookupUpc, type UpcLookup } from "./upc-lookup.ts";
import type { SnapMode } from "@repo/lib/photo-gifts";
import { tryBarcodeMatch, type SnapMatch } from "./snap-match.ts";
import { backedAvailableCentipoints } from "@repo/wishlists/backing";
import { wrapForFamily } from "@repo/wishlists/wrap";
import { slotUse } from "@repo/wishlists/slots";

const DAY_SECONDS = 24 * 3600;
const OPEN = () => trusted({ $in: [...PHOTO_GIFT_OPEN_STATUSES] });

type KidLite = { _id: unknown; firstName: string; itemCap?: number | null; photoGifts?: SnapConsentRecord; photoGiftMaxCents?: number | null };

/** The parent's own REGISTERED, not archived child (other families' children look missing). */
async function ownKid(parent: Parent, rawKidId: string, session?: DbSession): Promise<{ kid: KidLite; fid: string; kidId: string } | null> {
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
  return tiles;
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

/** needPicture = the barcode was read, but nobody knows what it is: ask for a picture of the present NOW. */
export type SnapError = "notFound" | SnapBlock | "limit" | "badPhoto" | "busy" | "reject" | "needPicture";
/**
 * ok without `match` = today's answer: a request was saved and the elves will check it.
 * ok WITH `match` = the barcode match: NO request was saved (see ./snap-match.ts `SnapMatch` for the three kinds).
 */
export type SnapResult = { ok: true; match?: SnapMatch; /** the saved request (server only: the store search starts from it) */ requestId?: string } | { ok: false; error: SnapError; reason?: SnapRejectReason; /** what to fix in the next picture */ hint?: SnapHint; /** needPicture: the number to send along with the picture */ upc?: string };
export type { SnapMatch } from "./snap-match.ts";

/**
 * The child's snap. `photo` = the upload (the browser already shrank it; we never trust that). `ip` = the request's
 * client IP (rate limit only; never stored or sent to the AI). `client` = injected vision client (tests); default =
 * @repo/vision's own choice (the real API, or the dev-only fake when SOS_FAKE_VISION=1 outside production).
 * `mode` = which camera button. It is written to the audit row AND it gates the barcode match: only "barcode" may
 * take the shortcut. It is a client value; @repo/lib/photo-gifts SNAP_MODES explains why trusting it is safe (a lie
 * can only choose the careful path, or gain nothing).
 * LIVE SCANNER (2026-12-26): instead of a picture the caller may pass `{ scanned: "<number>" }`, read on the phone. The
 * check digit is verified here, there is no picture and NO AI call; every other rule below is the same.
 * UNKNOWN BARCODE (owner 2026-12-26): a number nobody can identify is NOT saved (we could never verify it later). The
 * answer is "needPicture"; the caller sends a picture of the present with `upc` = that number, and the request then
 * holds both. `upc` comes back from the browser, so it is checked again; a made-up one only misleads an admin hint.
 */
export async function submitSnap(
  parent: Parent,
  rawKidId: string,
  photo: Blob | { scanned: string },
  { ip, now = new Date(), client, mode = "product", upc: withUpc, lookup }: { upc?: string; lookup?: (upc: string) => Promise<UpcLookup>; ip: string; now?: Date; client?: VisionMessagesClient; /** which camera button (audit row + the barcode match: only "barcode" may take the shortcut) */ mode?: SnapMode },
): Promise<SnapResult> {
  // 1. Cheap checks first (nothing counted yet).
  const own = await ownKid(parent, rawKidId);
  if (!own) return { ok: false, error: "notFound" };
  const { kidId, fid } = own;
  const status = await snapStatus(parent, kidId, now);
  if (!status) return { ok: false, error: "notFound" };
  if (status.block) return { ok: false, error: status.block };
  const read = "scanned" in photo ? decideBarcode(photo.scanned, "phone-scanner") : null;
  if (read && read.kind !== "ok") return { ok: false, error: "badPhoto" };
  if (!("scanned" in photo) && (photo.size === 0 || photo.size > PHOTO_GIFT_MAX_BYTES)) return { ok: false, error: "badPhoto" };

  // 2. Daily limits, RESERVED before the AI call (parallel snaps can't slip past). Any one over → give all back.
  const taken: { undo: () => Promise<void> }[] = [];
  const undoAll = async (list = taken) => {
    for (const t of list) await t.undo();
  };
  for (const [key, limit] of [
    [`snap:kid:${kidId}`, PHOTO_GIFT_PER_KID_DAY],
    [`snap:family:${fid}`, PHOTO_GIFT_PER_FAMILY_DAY],
    [`snap:ip:${ipKey(ip)}`, PHOTO_GIFT_PER_IP_DAY],
    // The whole-site cap guards the AI bill: a scanned number costs nothing, so it doesn't use it up.
    ...(read ? [] : [[`snap:ai:all`, PHOTO_GIFT_AI_CALLS_PER_DAY] as const]),
  ] as const) {
    const t = await takeRateLimit(key, limit, DAY_SECONDS);
    taken.push(t);
    if (!t.ok) {
      await undoAll();
      return { ok: false, error: "limit" };
    }
  }
  const [kidHit, familyHit] = taken;

  // 3. Re-encode in memory (EXIF/GPS gone, ≤1568 px JPEG). A broken file isn't the child's daily try.
  let jpeg: Buffer | null = null;
  try {
    if (!("scanned" in photo)) jpeg = await processVisionPhoto(photo, { maxBytes: PHOTO_GIFT_MAX_BYTES, maxEdgePx: PHOTO_GIFT_MAX_EDGE_PX });
  } catch (e) {
    await undoAll();
    if (e instanceof ImageUploadError) return { ok: false, error: "badPhoto" };
    throw e;
  }

  // 4. ONE AI call, then the photo is DROPPED: `jpeg` is cleared and never stored, logged or returned.
  const result = read ?? (await identifyProduct(jpeg!, { client, mode }));
  jpeg = null;
  if (result.kind === "busy") {
    // Owner rule: an outage never uses up the child's (or family's) snaps. The IP and whole-site counters keep the
    // hit: they guard cost and abuse, and a retry loop during an outage must still stop.
    await undoAll([kidHit!, familyHit!]);
    return { ok: false, error: "busy" };
  }
  if (result.kind === "reject") {
    // Anonymous: the child's id + the reason enum. Nothing about the photo.
    await AuditLog.create({ actorUserId: parent.id, action: "photo_gift.ai_reject", targetType: "kid", targetId: kidId, details: { reason: result.reason, ...(result.hint ? { hint: result.hint } : {}) } });
    // We told the child what to fix, so trying again must be possible: their own daily try comes back. The FAMILY
    // counter keeps the hit (a real, paid AI call), so retries stay bounded by PHOTO_GIFT_PER_FAMILY_DAY.
    if (result.hint) await undoAll([kidHit!]);
    return { ok: false, error: "reject", reason: result.reason, hint: result.hint };
  }

  // 4b. BARCODE MATCH (docs/plans/upc-match.md Part B). The barcode button + an open season + a checked number that
  // sits on exactly ONE Elf Shop toy on sale → that toy is added like the child's own "Add" tap (the wish-list engine
  // decides, with every money and slot rule), and NO request is saved. A non-null answer ends the snap here.
  // null = no match, or anything went wrong before the add → step 5 below, exactly as before.
  // The daily counters keep their hit: a real, paid AI call happened (same as a saved request). One exception below.
  // Only the checked number travels on; the AI's words about the picture are dropped with `result` for a match.
  const match = await tryBarcodeMatch(parent, { kidId, mode, upc: result.fields.upc, now });
  if (match) {
    // Review 2026-12-26: the list filled up during the AI call. The normal path gives the child's daily try back for
    // exactly this (see the end of step 5), so the match path does too.
    if (match.kind === "inShop" && match.listFull) await undoAll([kidHit!]);
    return { ok: true, match };
  }

  // 4c. Do we know what this barcode is? Asked now, while the child still has the box in front of them.
  // (An injected AI client means a test: then the lookup is the test double too, never the real site.)
  let ai: typeof result.fields & KnownUpc = result.fields;
  const bare = mode === "barcode" ? barcodeOnlyUpc(ai.productName) : null;
  if (bare) {
    const known = await identifyUpc(bare, lookup ?? (client || fakeVisionAllowed() ? fakeLookupUpc : lookupUpc), now);
    if (!known) {
      await AuditLog.create({ actorUserId: parent.id, action: "photo_gift.ai_reject", targetType: "kid", targetId: kidId, details: { reason: "unknown_barcode" } });
      // Not the child's mistake: their try comes back. The family's counter keeps it (a lookup was used).
      await undoAll([kidHit!]);
      return { ok: false, error: "needPicture", upc: bare };
    }
    ai = { ...ai, ...known };
  } else if (!ai.upc) {
    // The picture asked for in "needPicture". A number the AI read in the picture itself wins: it belongs to that name.
    const scanned = checkedBarcode(withUpc);
    if (scanned) ai = { ...ai, upc: scanned };
  }

  // 5. Save the request, re-checking everything in ONE transaction (the switch, the opt-in or the slots may have
  // changed during the AI call). Writing the kid document makes a concurrent wish-list add (engine) conflict and
  // retry, so the slot count can't be passed twice.
  const saved = await withTransaction(async (session): Promise<SnapResult> => {
    const again = await ownKid(parent, kidId, session);
    if (!again) return { ok: false, error: "notFound" };
    await Kid.updateOne({ _id: kidId }, { $set: { wishListChangedAt: now } }, { session });
    // ONE rule for the window AND the year (snapSeason): in the early window the request is stored for NEXT Christmas
    // and its slot is counted there. Read again here, so a snap that straddles a midnight (Dec 25 → 26, Dec 31 → Jan 1)
    // is judged, counted and stored by the SAME instant's rule.
    const win = snapSeason(await getSeasonState(now), now);
    const { gifts, waiting } = await slotUse(kidId, win.seasonYear, { session });
    const block = blockFor({
      switchOn: await photoGiftsSwitchOn(session),
      optedIn: hasCurrentSnapConsent(again.kid.photoGifts),
      windowOpen: win.open,
      used: gifts + waiting,
      cap: again.kid.itemCap ?? 5,
      waiting,
    });
    if (block) return { ok: false, error: block };
    const [req] = await PhotoGiftRequest.create([{ familyId: fid, kidId, seasonYear: win.seasonYear, status: "pending_admin", ai }], { session });
    // `early` + the year in the audit row: an admin can later see WHY a December request carries next year's number.
    await AuditLog.create(
      [{ actorUserId: parent.id, action: "photo_gift.submit", targetType: "photo_gift_request", targetId: String(req!._id), details: { kidId, category: result.fields.category, seasonYear: win.seasonYear, mode, ...(read ? { scanned: true } : {}), barcode: Boolean(ai.upc), ...(win.early ? { early: true } : {}) } }],
      { session },
    );
    return { ok: true, requestId: String(req!._id) };
  });
  // Something changed during the AI call, so nothing was saved. A REAL, PAID AI call happened, so the FAMILY counter
  // always keeps the hit (S4 review): otherwise a parent could opt out (or fill the list) mid-call on purpose, get
  // the family's daily snaps back and push one family past PHOTO_GIFT_PER_FAMILY_DAY toward the site-wide budget.
  // The CHILD's own try comes back only when their list filled up meanwhile (full / tooMany: not their doing); never
  // for off / notFound / closed, which a parent (or the calendar) controls. The family cap still bounds any race.
  if (!saved.ok && (saved.error === "full" || saved.error === "tooMany")) await undoAll([kidHit!]);
  return saved;
}
