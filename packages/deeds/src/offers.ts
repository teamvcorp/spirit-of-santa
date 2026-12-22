/**
 * Good-deed OFFERS (from trusted helpers) and REQUESTS (from the public): the engine. SERVER-ONLY.
 * Plan: docs/plans/deed-helpers.md (owner 2026-12-09). Pure rules + state machine: @repo/lib/deed-offers.
 *
 * The one promise this file keeps: NOTHING reaches a child until the parent said Yes, and the place (`where`) and a
 * stranger's contact details never reach a child at all.
 *
 * How every change is made (same pattern as reviewThankNote in deeds.ts and parentConfirmPhotoGift in
 * @repo/families/photo-gift-admin):
 *  1. Zod-parse the input (never trust the browser) and scope it (the parent's OWN family; the helper's OWN kids).
 *  2. One transaction: a compare-and-set update whose FILTER names the old status (so two clicks, or a click racing
 *     the expiry job, can't both win: the second finds nothing to update), plus an audit row in the same transaction
 *     (both happen, or neither).
 *  3. Closing statuses set `closedAt` + `purgeAt` (deleted 90 days later: privacy).
 *
 * Callers: H1 = parent queue on /parent (PIN) + the daily money cron. H2 = the helper page (/h/<token>) calls
 * createHelperOffer with a helper it already resolved from the link. H3 = the public form on /k/<token> calls
 * createPublicRequest, and the email confirm link calls confirmRequestEmail. H4 = the deed form calls linkOfferToDeed.
 */
import "server-only";
import { ActionToken, AuditLog, connectDb, DeedOffer, DeedType, ensureLock, Family, FamilyHelper, Kid, takeLock, trusted, withTransaction, type DbSession } from "@repo/db";
import { ownFamilyId, type Parent } from "@repo/auth/family-owner";
import {
  addDaysIso,
  DEED_HELPER_LOCKS,
  helperOfferInputSchema,
  offerDecisionSchema,
  offerExpiresAt,
  offerPurgeAt,
  OPEN_OFFER_STATUSES,
  publicRequestInputSchema,
  publicAsksOn,
  requestConfirmCutoff,
  whenProblem,
  type DeedOfferDayPart,
  type DeedOfferSource,
  type DeedOfferStatus,
  type HelperOfferInput,
  type WhenProblem,
} from "@repo/lib/deed-offers";
import { normalizeObjectId } from "@repo/lib/ids";
import { DEED_OFFER_MAX_DAYS_AHEAD, DEED_OFFERS_PER_HELPER_PER_DAY, DEED_REQUESTS_PER_EMAIL_PER_DAY, DEED_REQUESTS_PER_KID_PER_DAY, FAMILY_HELPER_PURGE_DAYS, FAMILY_HELPER_PURGE_PER_RUN } from "@repo/lib/limits";
import { DAY_MS } from "@repo/lib/time";
import { isLocale, type Locale } from "@repo/lib/locales";
import { REQUESTER_NEWS_CONSENT_VERSION } from "@repo/lib/news";
import { calendarDateIn, isoDay, startOfDayInZone, type SeasonState } from "@repo/lib/season";
import { getSeasonState } from "@repo/stores/season";
import { localized } from "./catalog.ts";
import { kidForDonationToken } from "./donate.ts";
import { notifyRequesterDecision } from "./request-notify.ts";

/** Most rows one read returns (queues are short: a parent answers them; the board shows what's coming). */
const LIST_LIMIT = 50;
/** Most offers the daily job expires per run (the rest tomorrow). */
const EXPIRE_PER_RUN = 500;
/**
 * Wall-clock budget for the expiry loop (one transaction per row). Review H1: Dec 26 closes EVERY open offer at once,
 * and a slow database must not eat the money cron's 300 s (maxDuration); rows left over simply wait for tomorrow.
 */
const EXPIRE_BUDGET_MS = 60_000;

type Details = Pick<HelperOfferInput, "deed" | "when" | "where" | "suggestedTipCents">;
export type CreateError = "invalid" | "notFound" | "seasonClosed" | "deedUnavailable" | "dailyLimit" | WhenProblem;
export type CreateResult = { ok: true; offerId: string } | { ok: false; error: CreateError };

/** Today in the season's time zone ("YYYY-MM-DD") and the instant it started: daily caps count from there. */
function today(now: Date) {
  const day = isoDay(calendarDateIn(now));
  return { day, start: startOfDayInZone(day) };
}

/**
 * The checks every new offer shares: the season takes deeds (open or frozen, like recordDeed), the proposed day is
 * allowed, a catalog deed is still ACTIVE. Returns the fields to store, or the reason it can't be made.
 */
async function prepare(d: Details, season: SeasonState, now: Date): Promise<{ ok: true; fields: Record<string, unknown> } | { ok: false; error: CreateError }> {
  if (season.phase !== "open" && season.phase !== "frozen") return { ok: false, error: "seasonClosed" };
  const problem = whenProblem(d.when.day, today(now).day, season.dates.close);
  if (problem) return { ok: false, error: problem };
  if ("deedTypeId" in d.deed && !(await DeedType.exists({ _id: d.deed.deedTypeId, active: true }))) return { ok: false, error: "deedUnavailable" };
  return {
    ok: true,
    fields: {
      seasonYear: season.year,
      ...("deedTypeId" in d.deed ? { deedTypeId: d.deed.deedTypeId } : { customText: d.deed.other }),
      when: d.when,
      where: d.where,
      ...(d.suggestedTipCents ? { suggestedTipCents: d.suggestedTipCents } : {}),
      expiresAt: offerExpiresAt(d.when.day, season.dates.close),
    },
  };
}

/**
 * What every "describe a good deed" form needs (the helper page, H2, and the public request form, H3: ONE rule): the
 * active deed catalog in the reader's language, the date picker's range ("YYYY-MM-DD", season time zone; the server
 * re-checks with whenProblem), and whether offers can be made at all (season open or frozen, like recordDeed).
 */
export type OfferFormOptions = { open: boolean; deeds: { id: string; title: string }[]; minDay: string; maxDay: string };

export async function offerFormOptions(locale: Locale, now = new Date(), season?: SeasonState): Promise<OfferFormOptions> {
  await connectDb();
  const s = season ?? (await getSeasonState(now));
  const types = await DeedType.find({ active: true }).sort({ sortOrder: 1, createdAt: 1 }).limit(200).select("title").lean<{ _id: unknown; title?: { en?: string; es?: string | null } }[]>();
  const day = today(now).day;
  const ahead = addDaysIso(day, DEED_OFFER_MAX_DAYS_AHEAD) ?? day;
  const lastOpen = addDaysIso(s.dates.close, -1) ?? day; // the close day itself is not allowed (whenProblem)
  return {
    open: s.phase === "open" || s.phase === "frozen",
    deeds: types.flatMap((t) => {
      const title = localized(t.title ?? undefined, locale);
      return title ? [{ id: String(t._id), title }] : [];
    }),
    minDay: day,
    maxDay: ahead < lastOpen ? ahead : lastOpen,
  };
}

/** Are all these kids REGISTERED, not archived, children of this family (and is the family not being deleted)? */
async function familyKidsOk(familyId: string, kidIds: string[]): Promise<boolean> {
  const [fam, count] = await Promise.all([
    Family.exists({ _id: familyId, deletionRequestedAt: null }),
    Kid.countDocuments({ _id: trusted({ $in: kidIds }), familyId, archivedAt: null, "registration.status": "registered" }),
  ]);
  return Boolean(fam) && count === kidIds.length;
}

// ── Create ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * A helper as the H2 helper page resolved it from their personal link (HMAC with `linkVersion`). This function
 * re-checks inside its transaction that the helper is STILL active with that same link version, so a helper the
 * parent switched off a second ago can't post.
 */
export type ResolvedHelper = { id: string; familyId: string; kidIds: string[]; linkVersion: number };

/**
 * A helper posts a good deed for some of the family's kids. Goes straight to the parent's queue (pending_parent): the
 * parent invited this person, but still approves every deed (where and when the child goes is the parent's call).
 */
export async function createHelperOffer(helper: ResolvedHelper, raw: unknown, now = new Date()): Promise<CreateResult> {
  const parsed = helperOfferInputSchema.safeParse(raw);
  const helperId = normalizeObjectId(helper.id);
  const familyId = normalizeObjectId(helper.familyId);
  if (!parsed.success || !helperId || !familyId) return { ok: false, error: "invalid" };
  const input = parsed.data;
  // Only children the PARENT allowed this helper to post for (compared normalised: ids are case-insensitive in Mongo).
  const allowed = new Set(helper.kidIds.map((k) => normalizeObjectId(k)).filter(Boolean));
  if (!input.kidIds.every((k) => allowed.has(k))) return { ok: false, error: "notFound" };
  await connectDb();
  if (!(await familyKidsOk(familyId, input.kidIds))) return { ok: false, error: "notFound" };
  const ready = await prepare(input, await getSeasonState(now), now);
  if (!ready.ok) return ready;

  // Per-helper lock: two posts at the same moment take turns, so the daily cap can't be passed by racing.
  const lock = DEED_HELPER_LOCKS.helperOffers(helperId);
  await ensureLock(lock);
  const result = await withTransaction(async (session) => {
    await takeLock(lock, session);
    // Still active, same link (switched off or re-linked since the page loaded = refused), AND every chosen child is
    // still on this helper's allowed list NOW (review H1: `helper.kidIds` was read when the page loaded; a parent who
    // took a child off the list since then must win, even without a new link version).
    const live = await FamilyHelper.exists({
      _id: helperId,
      familyId,
      status: "active",
      linkVersion: helper.linkVersion,
      kidIds: trusted({ $all: input.kidIds }),
    }).session(session);
    if (!live) return { ok: false, error: "notFound" } as const;
    const todays = await DeedOffer.countDocuments({ helperId, createdAt: trusted({ $gte: today(now).start }) }).session(session);
    if (todays >= DEED_OFFERS_PER_HELPER_PER_DAY) return { ok: false, error: "dailyLimit" } as const;
    const [doc] = await DeedOffer.create([{ ...ready.fields, familyId, kidIds: input.kidIds, source: "helper", helperId, status: "pending_parent" }], { session });
    // Audit: ids only (no deed text, no place).
    await AuditLog.create([{ action: "deed_offer.create", targetType: "deed_offer", targetId: doc!._id, details: { source: "helper", helperId, kids: input.kidIds.length } }], { session });
    return { ok: true, offerId: String(doc!._id) } as const;
  });
  return result;
}

export type PublicRequestResult = { ok: true; offerId: string; email: string; locale: Locale } | { ok: false; error: CreateError };

/**
 * A stranger holding the child's QR / shared link (/k/<token>) asks for a good deed. Stored as "unconfirmed": the
 * parent sees NOTHING until the requester clicks the link in the confirm email (H3 sends it with the returned email +
 * locale; the link carries no text they typed, so it can't relay spam). Caps: per child and per email, per day.
 * (H3: the /k/ form adds the honeypot + per-visitor limit in its action, and @repo/deeds/requests sends the email.)
 */
export async function createPublicRequest(kidToken: unknown, raw: unknown, now = new Date()): Promise<PublicRequestResult> {
  const parsed = publicRequestInputSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "invalid" };
  const input = parsed.data;
  const kid = await kidForDonationToken(kidToken);
  if (!kid || kid.registration?.status !== "registered") return { ok: false, error: "notFound" };
  // H4: the parent switched "strangers may ask" off for this child. Refused HERE (the engine), not only on the page, so
  // a form left open or a scripted POST is refused too; requestFormFor (requests.ts) hides the form with the same rule,
  // and the confirm click re-checks it (confirmRequestInSession). "notFound" = same answer as a dead link.
  if (!publicAsksOn(kid)) return { ok: false, error: "notFound" };
  const kidId = String(kid._id);
  const familyId = String(kid.familyId);
  if (!(await familyKidsOk(familyId, [kidId]))) return { ok: false, error: "notFound" };
  const ready = await prepare(input, await getSeasonState(now), now);
  if (!ready.ok) return ready;

  const lock = DEED_HELPER_LOCKS.kidRequests(kidId);
  await ensureLock(lock);
  const result = await withTransaction(async (session) => {
    await takeLock(lock, session);
    // H5 security sweep: the child is checked AGAIN inside the transaction, after the per-child lock. Erasing a child
    // takes this same lock (@repo/families/erase), so either the erase sees this request (and deletes it) or this
    // re-read sees the child gone. Without it, a request typed while the parent deletes the child could be saved after
    // the erase, keeping a stranger's contact details about a deleted child until the 90-day purge.
    if (!(await Kid.exists({ _id: kidId, familyId, archivedAt: null }).session(session))) return { ok: false, error: "notFound" } as const;
    const since = trusted({ $gte: today(now).start });
    // Never Promise.all on one session (Mongo transactions run one operation at a time).
    // Per child: only requests that REACHED THE PARENT today count (review H3). Counting unconfirmed ones let anyone
    // with the child's link type 5 made-up addresses and block every real request for that child all day. Unconfirmed
    // requests cost the family nothing (the parent never sees them) and are bounded per address (below) and per visitor
    // (the form's publicLimit). The same cap is enforced again at the confirm click (confirmedTodayForKid), which is
    // where a request actually reaches the parent; this early check just saves sending a link that would be refused.
    if ((await confirmedTodayForKid(session, kidId, now)) >= DEED_REQUESTS_PER_KID_PER_DAY) return { ok: false, error: "dailyLimit" } as const;
    // Per email across ALL children. (Two different children's locks could let one extra through in a race: a spam
    // cap, not a money rule, so that is acceptable.)
    const byEmail = await DeedOffer.countDocuments({ "requester.email": input.requester.email, createdAt: since }).session(session);
    if (byEmail >= DEED_REQUESTS_PER_EMAIL_PER_DAY) return { ok: false, error: "dailyLimit" } as const;
    const requester = { name: input.requester.name, email: input.requester.email, ...(input.requester.phone ? { phoneE164: input.requester.phone } : {}) };
    const [doc] = await DeedOffer.create(
      [
        {
          ...ready.fields,
          familyId,
          kidIds: [kidId],
          source: "public",
          requester,
          locale: input.locale ?? "en",
          status: "unconfirmed",
          // Only a RECORD of the ticked news box (with the wording's version): subscribing waits for the confirm click.
          ...(input.news ? { newsConsentVersion: REQUESTER_NEWS_CONSENT_VERSION } : {}),
        },
      ],
      { session },
    );
    await AuditLog.create([{ action: "deed_offer.create", targetType: "deed_offer", targetId: doc!._id, details: { source: "public", kidId, news: Boolean(input.news) } }], { session });
    return { ok: true, offerId: String(doc!._id), email: input.requester.email, locale: input.locale ?? "en" } as const;
  });
  return result;
}

/**
 * The requester clicked the confirm link (H3 consumes the single-use ActionToken and passes the offer id + the email
 * it was sent to). unconfirmed → pending_parent, only within DEED_REQUEST_CONFIRM_HOURS of the request. Returns the
 * family id so H3 can tell the parent a request is waiting.
 */
export async function confirmRequestEmail(rawOfferId: string, email: string, now = new Date()): Promise<{ ok: true; familyId: string } | { ok: false; error?: "dailyLimit" }> {
  await connectDb();
  const r = await withTransaction((session) => confirmRequestInSession(session, rawOfferId, email, now));
  if (r === "dailyLimit") return { ok: false, error: "dailyLimit" };
  return r ? { ok: true, familyId: r.familyId } : { ok: false };
}

/** Public requests for this child that reached the parent (email confirmed) since the start of today (season zone). */
async function confirmedTodayForKid(session: DbSession, kidId: string, now: Date): Promise<number> {
  return DeedOffer.countDocuments({ kidIds: kidId, source: "public", emailConfirmedAt: trusted({ $gte: today(now).start }) }).session(session);
}

/** What a confirmed request tells its caller (H3): who to notify, and the news tick to apply now the address is proven. */
export type ConfirmedRequest = { offerId: string; familyId: string; locale: Locale; newsConsentVersion?: string; requestedAt: Date };

/**
 * THE unconfirmed → pending_parent move (compare-and-set + audit), run inside the caller's transaction: H3's confirm
 * page uses up the single-use link in the SAME transaction, so the link and the request change together or not at all.
 * null = nothing matched (wrong email, already confirmed, older than DEED_REQUEST_CONFIRM_HOURS, or expired).
 * "dailyLimit" = the child already got DEED_REQUESTS_PER_KID_PER_DAY confirmed requests today: nothing changes (the
 * request stays unconfirmed, so the caller's link can be pressed again another day while it still works).
 */
export async function confirmRequestInSession(session: DbSession, rawOfferId: string, email: string, now = new Date()): Promise<ConfirmedRequest | "dailyLimit" | null> {
  const id = normalizeObjectId(rawOfferId);
  if (!id || typeof email !== "string") return null;
  const match = {
    _id: id,
    status: "unconfirmed" as const,
    "requester.email": email.trim().toLowerCase(),
    createdAt: trusted({ $gt: requestConfirmCutoff(now) }),
    expiresAt: trusted({ $gt: now }),
  };
  const offer = await DeedOffer.findOne(match).select("kidIds").session(session).lean<{ kidIds: unknown[] }>();
  if (!offer) return null;
  // The per-child daily cap, counted where a request REACHES the parent (review H3: see createPublicRequest). The same
  // per-child lock as createPublicRequest (which made the lock row before creating this request), so two confirm clicks
  // at once take turns and can't pass the cap together.
  const kidId = String(offer.kidIds[0]);
  await takeLock(DEED_HELPER_LOCKS.kidRequests(kidId), session);
  // H4: the parent may have switched "strangers may ask" off since the request was typed: it never reaches them then.
  // Read inside the transaction (after the per-child lock), so the newest setting wins.
  if (!publicAsksOn(await Kid.findById(kidId).select("publicAsks").session(session).lean<{ publicAsks?: boolean | null }>())) return null;
  if ((await confirmedTodayForKid(session, kidId, now)) >= DEED_REQUESTS_PER_KID_PER_DAY) return "dailyLimit";
  const before = await DeedOffer.findOneAndUpdate(
    match,
    { $set: { status: "pending_parent", emailConfirmedAt: now } },
    { session, runValidators: true, returnDocument: "before", projection: { familyId: 1, locale: 1, newsConsentVersion: 1, createdAt: 1 } },
  ).lean<{ familyId: unknown; locale?: string; newsConsentVersion?: string; createdAt: Date }>();
  if (!before) return null;
  await AuditLog.create([{ action: "deed_offer.confirm_email", targetType: "deed_offer", targetId: id, details: { from: "unconfirmed", to: "pending_parent" } }], { session });
  return {
    offerId: id,
    familyId: String(before.familyId),
    locale: isLocale(before.locale) ? before.locale : "en",
    ...(before.newsConsentVersion ? { newsConsentVersion: before.newsConsentVersion } : {}),
    requestedAt: before.createdAt,
  };
}

// ── The parent decides ──────────────────────────────────────────────────────────────────────────────────────────────

/**
 * THE compare-and-set filter for a parent's answer (exported for the unit tests): this offer, in the parent's OWN
 * family, still waiting for the parent, and not past its expiry. Another family's id, an answered offer (double
 * click), or an expired one simply matches nothing.
 */
export function decideOfferFilter(offerId: string, familyId: string, now: Date) {
  return { _id: offerId, familyId, status: "pending_parent" as const, expiresAt: trusted({ $gt: now }) };
}

/**
 * `approvedFor`: on a Yes, who to tell (the family and the offer's children) so the CALLER can send the phone
 * notification with notifyOfferApproved (@repo/deeds/reminders) AFTER answering the parent. It is not sent in here:
 * a slow push service must never make the parent's Yes wait (a server action uses `after()` from next/server).
 */
export type DecideResult =
  | { ok: true; outcome: "approved" | "declined"; source: DeedOfferSource; approvedFor: { familyId: string; kidIds: string[] } | null }
  | { ok: false; error: "invalid" | "notFound" };

/**
 * The parent's Yes / No (PIN checked by the caller AND re-checked by the server action). Yes → approved: the child sees
 * it on their board (no place, no contacts). No → declined (closed; purged later). H3 emails a public requester
 * either way (no family details); H2 shows a helper the answer on their page.
 */
export async function parentDecideOffer(parent: Parent, rawOfferId: string, rawDecision: unknown, now = new Date()): Promise<DecideResult> {
  const decision = offerDecisionSchema.safeParse(rawDecision);
  if (!decision.success) return { ok: false, error: "invalid" };
  const id = normalizeObjectId(rawOfferId);
  const fid = await ownFamilyId(parent);
  if (!id || !fid) return { ok: false, error: "notFound" };
  const to: DeedOfferStatus = decision.data === "yes" ? "approved" : "declined";
  const decided = await withTransaction(async (session) => {
    const before = await DeedOffer.findOneAndUpdate(
      decideOfferFilter(id, fid, now),
      { $set: { status: to, decidedAt: now, decidedByUserId: parent.id, ...(to === "declined" ? { closedAt: now, purgeAt: offerPurgeAt(now) } : {}) } },
      { session, runValidators: true, returnDocument: "before", projection: { source: 1, kidIds: 1 } },
    ).lean<{ source: DeedOfferSource; kidIds: unknown[] }>();
    if (!before) return null;
    await AuditLog.create([{ actorUserId: parent.id, action: "deed_offer.decide", targetType: "deed_offer", targetId: id, details: { from: "pending_parent", to, source: before.source } }], { session });
    return before;
  });
  if (!decided) return { ok: false, error: "notFound" };
  const source = decided.source;
  // H3: tell a PUBLIC requester the answer (after the commit; best-effort, never throws; idempotent per offer). Only
  // "yes, a parent will contact you" or "not this time": never the family, the children or the place.
  if (source === "public") await notifyRequesterDecision(id, to === "approved" ? "yes" : "no");
  // Good-deed reminders (owner 2026-12-21): "a new good deed is waiting for you!" on the phones the parent ticked for
  // these children, right away. Only RETURNED here (see DecideResult): the caller sends it after the response.
  const approvedFor = to === "approved" ? { familyId: fid, kidIds: decided.kidIds.map(String) } : null;
  return { ok: true, outcome: to as "approved" | "declined", source, approvedFor };
}

// ── Reads ───────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Who an offer is from, as the PARENT sees it. A helper's own email is not needed here (the parent invited them). */
export type ParentQueueFrom = { kind: "helper"; name: string } | { kind: "public"; name: string; email: string; phoneE164?: string };

export type ParentQueueRow = {
  id: string;
  kidNames: string[];
  /** Catalog title (in the parent's language) or the "Other" text; null = unknown (caller shows "A good deed"). */
  deed: string | null;
  /**
   * true = `deed` is free text someone typed (not a catalog title). Saying Yes is the approval that makes it public
   * (owner 2026-12-09: no admin wait), so the page tells the parent these words will be on the thank-you page.
   */
  otherText: boolean;
  when: { day: string; part: DeedOfferDayPart };
  /** PARENT-ONLY. */
  where: string;
  suggestedTipCents?: number;
  from: ParentQueueFrom;
};

type QueueDoc = {
  _id: unknown;
  kidIds: unknown[];
  source: DeedOfferSource;
  helperId?: unknown;
  deedTypeId?: unknown;
  customText?: string;
  when: { day: string; part: DeedOfferDayPart };
  where: string;
  suggestedTipCents?: number;
  requester?: { name: string; email: string; phoneE164?: string };
};

/** Catalog titles for these offers, in `locale`. */
async function deedTitles(docs: { deedTypeId?: unknown }[], locale: Locale): Promise<Map<string, string>> {
  const ids = [...new Set(docs.map((d) => (d.deedTypeId ? String(d.deedTypeId) : null)).filter((v): v is string => Boolean(v)))];
  if (ids.length === 0) return new Map();
  const types = await DeedType.find({ _id: trusted({ $in: ids }) }).select("title").lean();
  return new Map(types.flatMap((t) => {
    const title = localized(t.title ?? undefined, locale);
    return title ? [[String(t._id), title] as const] : [];
  }));
}

/** This family's helpers' names (family-scoped, so a stray id from another family shows nothing). */
async function helperNames(familyId: string, docs: { helperId?: unknown }[]): Promise<Map<string, string>> {
  const ids = [...new Set(docs.map((d) => (d.helperId ? String(d.helperId) : null)).filter((v): v is string => Boolean(v)))];
  if (ids.length === 0) return new Map();
  const helpers = await FamilyHelper.find({ _id: trusted({ $in: ids }), familyId }).select("displayName").lean<{ _id: unknown; displayName: string }[]>();
  return new Map(helpers.map((h) => [String(h._id), h.displayName]));
}

/**
 * The parent's queue (/parent, PIN): offers waiting for a Yes/No, oldest first. The ONLY read that loads `where` and
 * a requester's contact details for SHOWING, and only for the parent's own family. (The other read of `requester` is
 * request-notify.ts, which loads only the requester's OWN email to send them their transactional emails.)
 */
export async function listParentQueue(parent: Parent, locale: Locale, now = new Date()): Promise<ParentQueueRow[]> {
  const fid = await ownFamilyId(parent);
  if (!fid) return [];
  const rows = await DeedOffer.find({ familyId: fid, status: "pending_parent", expiresAt: trusted({ $gt: now }) })
    .sort({ createdAt: 1, _id: 1 })
    .limit(LIST_LIMIT)
    // `where` and `requester` are select:false in the model: they load only because they are named here, on purpose.
    .select("+where +requester kidIds source helperId deedTypeId customText when suggestedTipCents")
    .lean<QueueDoc[]>();
  if (rows.length === 0) return [];
  const kidIds = [...new Set(rows.flatMap((r) => r.kidIds.map(String)))];
  const kids = await Kid.find({ _id: trusted({ $in: kidIds }), familyId: fid, archivedAt: null }).select("firstName").lean<{ _id: unknown; firstName: string }[]>();
  const kidName = new Map(kids.map((k) => [String(k._id), k.firstName]));
  const [titles, helpers] = [await deedTitles(rows, locale), await helperNames(fid, rows)];
  const out: ParentQueueRow[] = [];
  for (const r of rows) {
    const names = r.kidIds.map((k) => kidName.get(String(k))).filter((n): n is string => Boolean(n));
    if (names.length === 0) continue; // every child named was deleted since: nothing left to decide about
    let from: ParentQueueFrom;
    if (r.source === "helper") {
      const name = r.helperId ? helpers.get(String(r.helperId)) : undefined;
      if (!name) continue; // helper row gone (erased): never show an offer we can't say who made
      from = { kind: "helper", name };
    } else {
      if (!r.requester) continue;
      from = { kind: "public", name: r.requester.name, email: r.requester.email, ...(r.requester.phoneE164 ? { phoneE164: r.requester.phoneE164 } : {}) };
    }
    out.push({
      id: String(r._id),
      kidNames: names,
      deed: (r.deedTypeId ? titles.get(String(r.deedTypeId)) : r.customText) || null,
      otherText: !r.deedTypeId && Boolean(r.customText),
      when: { day: r.when.day, part: r.when.part },
      where: r.where,
      ...(r.suggestedTipCents ? { suggestedTipCents: r.suggestedTipCents } : {}),
      from,
    });
  }
  return out;
}

/**
 * The ONLY fields the kid board ever loads (no `where`, no `requester`). A fixed inclusive list, so even if someone
 * later removes `select: false` from the model, this read still can't carry the place or a stranger's contact.
 */
export const KID_BOARD_FIELDS = "deedTypeId customText when source helperId" as const;

/** What a child sees for one approved offer: the deed, who it's from (a helper's name or "a neighbor"), when. */
export type KidBoardRow = {
  id: string;
  deed: string | null;
  from: { kind: "helper"; name: string } | { kind: "neighbor" };
  when: { day: string; part: DeedOfferDayPart };
};

/**
 * Build one kid-board row from whatever document it is given, copying ONLY the allowed fields (exported for the unit
 * test that feeds it a document WITH a place and contacts and checks none of it comes out).
 */
export function toKidBoardRow(
  doc: { _id: unknown; source: DeedOfferSource; helperId?: unknown; deedTypeId?: unknown; customText?: string | null; when: { day: string; part: DeedOfferDayPart } },
  titles: Map<string, string>,
  helpers: Map<string, string>,
): KidBoardRow {
  const helperName = doc.source === "helper" && doc.helperId ? helpers.get(String(doc.helperId)) : undefined;
  return {
    id: String(doc._id),
    deed: (doc.deedTypeId ? titles.get(String(doc.deedTypeId)) : doc.customText) || null,
    // A public requester is always "a neighbor" to the child: never their name.
    from: helperName ? { kind: "helper", name: helperName } : { kind: "neighbor" },
    when: { day: doc.when.day, part: doc.when.part },
  };
}

/**
 * A child's "Good deeds you can do" board (H4 page /kids/[id], no PIN but the parent's session): APPROVED offers
 * that name this child, soonest first. Scoped to the parent's own family. Never the place or any contact.
 */
export async function listKidBoard(parent: Parent, rawKidId: string, locale: Locale, now = new Date()): Promise<KidBoardRow[] | null> {
  const kidId = normalizeObjectId(rawKidId);
  const fid = await ownFamilyId(parent);
  if (!kidId || !fid) return null;
  if (!(await Kid.exists({ _id: kidId, familyId: fid, archivedAt: null }))) return null;
  const rows = await DeedOffer.find({ familyId: fid, kidIds: kidId, status: "approved", expiresAt: trusted({ $gt: now }) })
    .sort({ "when.day": 1, _id: 1 })
    .limit(LIST_LIMIT)
    .select(KID_BOARD_FIELDS)
    .lean<Parameters<typeof toKidBoardRow>[0][]>();
  const [titles, helpers] = [await deedTitles(rows, locale), await helperNames(fid, rows)];
  return rows.map((r) => toKidBoardRow(r, titles, helpers));
}

// ── Finish (H4) and expire (cron) ───────────────────────────────────────────────────────────────────────────────────

/**
 * THE compare-and-set filter for "this offer becomes done" (exported for the unit tests): this offer, the parent's OWN
 * family, naming THIS child, still APPROVED (so a second attempt, a double click or a racing tab finds nothing: the
 * first one already moved it to done), and not past its expiry (the daily job may not have closed it yet; the kid
 * board hides it from that moment, so the deed form must refuse it too).
 */
export function linkOfferFilter(offerId: string, familyId: string, kidId: string, now: Date) {
  return { _id: offerId, familyId, kidIds: kidId, status: "approved" as const, expiresAt: trusted({ $gt: now }) };
}

/**
 * H4: the parent recorded a Deed "from an offer" → the offer is done. Call INSIDE the recordDeed transaction (same
 * `session`), so the deed and the offer change together. Compare-and-set (linkOfferFilter). false = nothing linked:
 * the caller ABORTS its transaction (recordDeed throws), so there is never a deed that claims an offer it didn't get,
 * nor an offer marked done without its deed.
 */
export async function linkOfferToDeed(
  session: DbSession,
  rawOfferId: string,
  rawDeedId: string,
  scope: { familyId: string; kidId: string; actorUserId: string },
  now = new Date(),
): Promise<boolean> {
  const id = normalizeObjectId(rawOfferId);
  const deedId = normalizeObjectId(rawDeedId);
  const familyId = normalizeObjectId(scope.familyId);
  const kidId = normalizeObjectId(scope.kidId);
  if (!id || !deedId || !familyId || !kidId) return false;
  const r = await DeedOffer.updateOne(
    linkOfferFilter(id, familyId, kidId, now),
    { $set: { status: "done", deedId, closedAt: now, purgeAt: offerPurgeAt(now) } },
    { session, runValidators: true },
  );
  if (r.modifiedCount !== 1) return false;
  await AuditLog.create([{ actorUserId: scope.actorUserId, action: "deed_offer.done", targetType: "deed_offer", targetId: id, details: { from: "approved", to: "done", deedId, kidId } }], { session });
  return true;
}

/**
 * Daily (money cron): close open offers whose time is over → "expired".
 *  - every open offer once the season no longer takes deeds (closed Dec 26–31, resetting), or from an older season;
 *  - otherwise: past `expiresAt` (30 days after its day, or the season close), or a public request whose email was
 *    not confirmed within DEED_REQUEST_CONFIRM_HOURS.
 * Each one moves with its own compare-and-set + audit row, so a parent answering at the same moment wins or loses
 * cleanly. Also deletes closed offers past `purgeAt` (backup for the TTL index, which runs about once a minute but
 * may lag), and (H5) helpers switched off FAMILY_HELPER_PURGE_DAYS ago, within the SAME time budget. One failing row
 * is counted and retried tomorrow; it never stops the others.
 */
export async function expireOffers(
  now = new Date(),
  opts: { budgetMs?: number } = {},
): Promise<{ expired: number; failed: number; purged: number; incomplete: boolean; helpersPurged: number }> {
  // Real clock (not `now`, which tests move around): how long THIS run has been working.
  const started = Date.now();
  const budgetMs = opts.budgetMs ?? EXPIRE_BUDGET_MS;
  await connectDb();
  const season = await getSeasonState(now);
  const open = trusted({ $in: [...OPEN_OFFER_STATUSES] });
  const live = season.phase === "open" || season.phase === "frozen";
  const filter: Record<string, unknown> = live
    ? {
        status: open,
        // sanitizeFilter walks into $or branches; every operator inside is wrapped in trusted() (reuse-map rule).
        $or: [
          { expiresAt: trusted({ $lte: now }) },
          { seasonYear: trusted({ $ne: season.year }) },
          { status: "unconfirmed", createdAt: trusted({ $lte: requestConfirmCutoff(now) }) },
        ],
      }
    : { status: open };
  const rows = await DeedOffer.find(filter).sort({ expiresAt: 1 }).limit(EXPIRE_PER_RUN).select("status").lean<{ _id: unknown; status: DeedOfferStatus }[]>();
  let expired = 0;
  let failed = 0;
  let incomplete = false;
  for (const r of rows) {
    // Out of time: stop cleanly. The rest are still open and still filtered out of every read (expiresAt / status),
    // so nothing leaks while they wait for tomorrow's run.
    if (Date.now() - started >= budgetMs) {
      incomplete = true;
      break;
    }
    try {
      const moved = await withTransaction(async (session) => {
        const u = await DeedOffer.updateOne({ _id: String(r._id), status: r.status }, { $set: { status: "expired", closedAt: now, purgeAt: offerPurgeAt(now) } }, { session });
        if (u.modifiedCount !== 1) return false; // answered or changed since we looked: theirs wins
        await AuditLog.create([{ action: "deed_offer.expire", targetType: "deed_offer", targetId: String(r._id), details: { from: r.status, to: "expired" } }], { session });
        return true;
      });
      if (moved) expired += 1;
    } catch (e) {
      failed += 1;
      console.error("[deed-offers] expire failed (retried tomorrow):", e instanceof Error ? e.name : "unknown");
    }
  }
  const purged = (await DeedOffer.deleteMany({ purgeAt: trusted({ $lte: now }) })).deletedCount ?? 0;
  // H5 privacy: switched-off helpers, with whatever is left of this run's time budget (same pattern as above).
  const helpers = await purgeOffHelpers(now, started + budgetMs);
  return { expired, failed: failed + helpers.failed, purged, incomplete: incomplete || helpers.incomplete, helpersPurged: helpers.purged };
}

/**
 * THE filter for "this helper may be deleted now" (exported for the unit test): switched off (by the parent, or they
 * stopped) at least FAMILY_HELPER_PURGE_DAYS ago. Switching a helper back on clears `offAt`, so it never matches then.
 */
export function offHelperPurgeFilter(now: Date) {
  return { status: "off" as const, offAt: trusted({ $lte: new Date(now.getTime() - FAMILY_HELPER_PURGE_DAYS * DAY_MS) }) };
}

/**
 * H5 privacy (Privacy Policy "Good-deed helpers and requests"): a helper who was switched off FAMILY_HELPER_PURGE_DAYS
 * ago is DELETED (their name, email and allowed children), with their old invite links. Nothing needs the row: the link
 * is dead, the parent sees "switched off" (and can invite them again any time, as a new helper), and the helper's own
 * offers were all closed at the switch-off (so they are purged by their own date; the parent's export then shows them
 * without a helper name).
 *
 * Bounded like the offer loop: at most FAMILY_HELPER_PURGE_PER_RUN rows, oldest first, one transaction each, and it
 * stops at `deadline` (real clock) → `incomplete`, the rest tomorrow. Each delete is compare-and-set on what was read
 * (still "off" with the SAME offAt: a parent switching them back on at that moment wins) + an audit row in the same
 * transaction. A helper who somehow still has an OPEN offer is skipped (never delete who an open offer is from).
 */
async function purgeOffHelpers(now: Date, deadline: number): Promise<{ purged: number; failed: number; incomplete: boolean }> {
  const rows = await FamilyHelper.find(offHelperPurgeFilter(now)).sort({ offAt: 1 }).limit(FAMILY_HELPER_PURGE_PER_RUN).select("offAt").lean<{ _id: unknown; offAt: Date }[]>();
  let purged = 0;
  let failed = 0;
  for (const r of rows) {
    if (Date.now() >= deadline) return { purged, failed, incomplete: true };
    const id = String(r._id);
    try {
      const gone = await withTransaction(async (session) => {
        if (await DeedOffer.exists({ helperId: id, status: trusted({ $in: [...OPEN_OFFER_STATUSES] }) }).session(session)) return false;
        const d = await FamilyHelper.deleteOne({ _id: id, status: "off", offAt: r.offAt }, { session });
        if (d.deletedCount !== 1) return false; // switched back on (or already deleted) since we looked
        // Their invite links (all used up at the switch-off) may still hold the address: they go too.
        await ActionToken.deleteMany({ helperId: id, purpose: "invite_helper" }, { session });
        // Audit: the id and the rule only (the name and the address are exactly what is being deleted).
        await AuditLog.create([{ action: "helper.purge", targetType: "family_helper", targetId: id, details: { days: FAMILY_HELPER_PURGE_DAYS } }], { session });
        return true;
      });
      if (gone) purged += 1;
    } catch (e) {
      failed += 1;
      console.error("[deed-offers] helper purge failed (retried tomorrow):", e instanceof Error ? e.name : "unknown");
    }
  }
  return { purged, failed, incomplete: false };
}
