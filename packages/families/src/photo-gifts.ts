/**
 * Snap a Gift, family side (S4, docs/plans/photo-gifts.md). SERVER-ONLY.
 *
 *  - Parent (behind the PIN; the CALLER checks the unlock): per-child opt-in (the consent record) and optional max price.
 *  - Child (own page, no PIN, same signed-in family session as every kid page): `submitSnap` = photo → AI → request.
 *  - Reads for the pages: `snapStatus` (link + snap page), `kidSnapTiles` (fixed tiles, NO AI text), `parentSnapView`.
 *
 * Rules (owner 2026-12-05), all re-checked on the server: kill switch on (PlatformSettings) · child opted in · season
 * open and on/before the last snap day (snapWindow) · a free wish-list slot (gifts + waiting requests < cap) · fewer
 * than PHOTO_GIFT_MAX_OPEN_PER_KID waiting · daily limits (kid 3, family 10, IP 20, whole site 200 AI calls).
 * Backed Christmas Magic is NOT needed to snap (the tile says "Needs N more Christmas Magic" instead).
 *
 * The photo: size check → server re-encode (sharp, in memory, EXIF gone) → ONE AI call → dropped. It is never written
 * anywhere. A reject or "busy" stores NOTHING about the photo (a reject leaves one anonymous audit row: kid id + reason).
 */
import "server-only";
import { z } from "zod";
import { ownFamilyId, type Parent } from "@repo/auth/family-owner";
import { ipKey, takeRateLimit } from "@repo/auth/rate-limit";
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
  hasCurrentSnapConsent,
  isListingStale,
  MAX_ONLINE_COST_CENTS,
  PHOTO_GIFT_OPEN_STATUSES,
  PHOTO_GIFT_QUIET_REJECT_REASONS,
  PHOTO_GIFTS_CONSENT_VERSION,
  snapConsentIsStale,
  snapWindow,
  type SnapConsentRecord,
  type SnapRejectReason,
} from "@repo/lib/photo-gifts";
import { itemPriceCentsToCentipoints } from "@repo/lib/points";
import { DAY_MS } from "@repo/lib/time";
import { photoGiftsSwitchOn } from "@repo/payments/settings";
import { ImageUploadError, processVisionPhoto } from "@repo/storage/images";
import { getSeasonState } from "@repo/stores/season";
import { identifyProduct, type VisionMessagesClient } from "@repo/vision";
import { backedAvailableCentipoints } from "@repo/wishlists/backing";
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
  lastDay: string;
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
  const win = snapWindow(season, now);
  const { gifts, waiting } = await slotUse(own.kidId, season.year);
  // Only consent to the CURRENT wording counts (S4 review): a bumped PHOTO_GIFTS_CONSENT_VERSION hides the link.
  const optedIn = hasCurrentSnapConsent(own.kid.photoGifts);
  return {
    linkVisible: switchOn && optedIn && win.open,
    block: blockFor({ switchOn, optedIn, windowOpen: win.open, used: gifts + waiting, cap: own.kid.itemCap ?? 5, waiting }),
    lastDay: win.lastDay,
  };
}

/** What the CHILD sees for a waiting request: fixed words only (never the AI's text). */
export type SnapTile = { id: string; kind: "checking" | "grownUp" | "needsMagic"; needCentipoints: number };

/**
 * Tiles for the child's wish list. Rejected / expired / cancelled requests show NOTHING (owner); an added one is a
 * normal wish row by then. "needsMagic" (S5 sets ready_needs_magic) = admin price − backed Christmas Magic now, shown
 * ONLY while that is more than 0 and the price is fresh. S5 review: a covered request can still wait (stale price
 * being re-checked, kill switch, consent, the next daily try); "Needs 0 more" would mislead, so it says "checking".
 */
export async function kidSnapTiles(parent: Parent, rawKidId: string, now = new Date()): Promise<SnapTile[]> {
  const own = await ownKid(parent, rawKidId);
  if (!own) return [];
  const season = await getSeasonState(now);
  const rows = await PhotoGiftRequest.find({ kidId: own.kidId, seasonYear: season.year, status: OPEN() })
    .sort({ createdAt: 1 })
    .limit(10)
    .select("status listing.priceCents listing.capturedAt")
    .lean<{ _id: unknown; status: string; listing?: { priceCents?: number | null; capturedAt?: Date | null } | null }[]>();
  let backed: number | null = null;
  const tiles: SnapTile[] = [];
  for (const r of rows) {
    if (r.status === "ready_needs_magic" && r.listing?.priceCents && !isListingStale(r.listing.capturedAt, now)) {
      // Read-only transaction: backedAvailableCentipoints reads the ledger + payments as one snapshot.
      backed ??= await withTransaction((s) => backedAvailableCentipoints(own.kidId, s, now));
      const need = itemPriceCentsToCentipoints(r.listing.priceCents) - backed;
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
export type ParentSnapConfirm = { id: string; kidName: string; brand: string; productName: string; title: string; titleEs: string; priceCents: number };
/**
 * S5 review: a priced gift (ready_needs_magic) that is NOT on the list yet, so the parent area always shows where a
 * "Yes" (or an exact match) ended up. Title + price were set by an admin; the elves add it once Christmas Magic covers it.
 */
export type ParentSnapWaiting = { id: string; kidName: string; title: string; titleEs: string; priceCents: number };

/**
 * The parent area: is the feature on, each child's opt-in + max, "We couldn't get this one" notes (rejected or expired
 * requests, except the ones the parent declined; the TTL removes them PHOTO_GIFT_RETENTION_DAYS after closing) and
 * (S5) the close matches waiting for the parent's Yes/No. AI text is shown to the PARENT only.
 */
export async function parentSnapView(parent: Parent): Promise<{ switchOn: boolean; kids: ParentSnapKid[]; notes: ParentSnapNote[]; confirm: ParentSnapConfirm[]; waiting: ParentSnapWaiting[] }> {
  const fid = await ownFamilyId(parent);
  if (!fid) return { switchOn: false, kids: [], notes: [], confirm: [], waiting: [] };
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
    .select("kidId listing.displayName listing.displayNameEs listing.priceCents")
    .lean<{ _id: unknown; kidId: unknown; listing?: { displayName?: string; displayNameEs?: string; priceCents?: number } }[]>();
  return {
    switchOn,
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
      .map((r) => ({ id: String(r._id), kidName: names.get(String(r.kidId))!, title: r.listing?.displayName ?? "", titleEs: r.listing?.displayNameEs ?? "", priceCents: r.listing!.priceCents! })),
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

export type SnapError = "notFound" | SnapBlock | "limit" | "badPhoto" | "busy" | "reject";
export type SnapResult = { ok: true } | { ok: false; error: SnapError; reason?: SnapRejectReason };

/**
 * The child's snap. `photo` = the upload (the browser already shrank it; we never trust that). `ip` = the request's
 * client IP (rate limit only; never stored or sent to the AI). `client` = injected vision client (tests); default =
 * @repo/vision's own choice (the real API, or the dev-only fake when SOS_FAKE_VISION=1 outside production).
 */
export async function submitSnap(
  parent: Parent,
  rawKidId: string,
  photo: Blob,
  { ip, now = new Date(), client }: { ip: string; now?: Date; client?: VisionMessagesClient },
): Promise<SnapResult> {
  // 1. Cheap checks first (nothing counted yet).
  const own = await ownKid(parent, rawKidId);
  if (!own) return { ok: false, error: "notFound" };
  const { kidId, fid } = own;
  const status = await snapStatus(parent, kidId, now);
  if (!status) return { ok: false, error: "notFound" };
  if (status.block) return { ok: false, error: status.block };
  if (photo.size === 0 || photo.size > PHOTO_GIFT_MAX_BYTES) return { ok: false, error: "badPhoto" };

  // 2. Daily limits, RESERVED before the AI call (parallel snaps can't slip past). Any one over → give all back.
  const taken: { undo: () => Promise<void> }[] = [];
  const undoAll = async (list = taken) => {
    for (const t of list) await t.undo();
  };
  for (const [key, limit] of [
    [`snap:kid:${kidId}`, PHOTO_GIFT_PER_KID_DAY],
    [`snap:family:${fid}`, PHOTO_GIFT_PER_FAMILY_DAY],
    [`snap:ip:${ipKey(ip)}`, PHOTO_GIFT_PER_IP_DAY],
    [`snap:ai:all`, PHOTO_GIFT_AI_CALLS_PER_DAY],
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
  let jpeg: Buffer | null;
  try {
    jpeg = await processVisionPhoto(photo, { maxBytes: PHOTO_GIFT_MAX_BYTES, maxEdgePx: PHOTO_GIFT_MAX_EDGE_PX });
  } catch (e) {
    await undoAll();
    if (e instanceof ImageUploadError) return { ok: false, error: "badPhoto" };
    throw e;
  }

  // 4. ONE AI call, then the photo is DROPPED: `jpeg` is cleared and never stored, logged or returned.
  const result = await identifyProduct(jpeg, { client });
  jpeg = null;
  if (result.kind === "busy") {
    // Owner rule: an outage never uses up the child's (or family's) snaps. The IP and whole-site counters keep the
    // hit: they guard cost and abuse, and a retry loop during an outage must still stop.
    await undoAll([kidHit!, familyHit!]);
    return { ok: false, error: "busy" };
  }
  if (result.kind === "reject") {
    // Anonymous: the child's id + the reason enum. Nothing about the photo.
    await AuditLog.create({ actorUserId: parent.id, action: "photo_gift.ai_reject", targetType: "kid", targetId: kidId, details: { reason: result.reason } });
    return { ok: false, error: "reject", reason: result.reason };
  }

  // 5. Save the request, re-checking everything in ONE transaction (the switch, the opt-in or the slots may have
  // changed during the AI call). Writing the kid document makes a concurrent wish-list add (engine) conflict and
  // retry, so the slot count can't be passed twice.
  const saved = await withTransaction(async (session): Promise<SnapResult> => {
    const again = await ownKid(parent, kidId, session);
    if (!again) return { ok: false, error: "notFound" };
    await Kid.updateOne({ _id: kidId }, { $set: { wishListChangedAt: now } }, { session });
    const season = await getSeasonState(now);
    const { gifts, waiting } = await slotUse(kidId, season.year, { session });
    const block = blockFor({
      switchOn: await photoGiftsSwitchOn(session),
      optedIn: hasCurrentSnapConsent(again.kid.photoGifts),
      windowOpen: snapWindow(season, now).open,
      used: gifts + waiting,
      cap: again.kid.itemCap ?? 5,
      waiting,
    });
    if (block) return { ok: false, error: block };
    const [req] = await PhotoGiftRequest.create([{ familyId: fid, kidId, seasonYear: season.year, status: "pending_admin", ai: result.fields }], { session });
    await AuditLog.create([{ actorUserId: parent.id, action: "photo_gift.submit", targetType: "photo_gift_request", targetId: String(req!._id), details: { kidId, category: result.fields.category } }], { session });
    return { ok: true };
  });
  // Something changed during the AI call, so nothing was saved. A REAL, PAID AI call happened, so the FAMILY counter
  // always keeps the hit (S4 review): otherwise a parent could opt out (or fill the list) mid-call on purpose, get
  // the family's daily snaps back and push one family past PHOTO_GIFT_PER_FAMILY_DAY toward the site-wide budget.
  // The CHILD's own try comes back only when their list filled up meanwhile (full / tooMany: not their doing); never
  // for off / notFound / closed, which a parent (or the calendar) controls. The family cap still bounds any race.
  if (!saved.ok && (saved.error === "full" || saved.error === "tooMany")) await undoAll([kidHit!]);
  return saved;
}
