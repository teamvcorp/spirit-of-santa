/**
 * Good-deed HELPERS (deed helpers H2, plan docs/plans/deed-helpers.md, owner 2026-12-09). SERVER-ONLY.
 *
 * A helper is a trusted adult a parent invites (grandparent, neighbor, coach) to POST good deeds the family's children
 * could do. No account, no password: after accepting, the helper uses a personal link /h/<token>. A parent approves
 * every deed (H1 engine, ./offers.ts) and can switch a helper off at any moment.
 *
 * Life of a helper (every change: one transaction = a compare-and-set on the old status + an audit row):
 *
 *   parent invites ──► invited ──(helper presses "Accept" on /helper/accept)──► active ──(switch off)──► off
 *                         ▲                                                                              │
 *                         └────────────(switch back on, never accepted: new invite link)──────────────────┤
 *                                       (switch back on, had accepted: active again with a NEW link) ◄───┘
 *
 * Security rules this file keeps:
 *  - Parent actions are scoped to the parent's OWN family (ownFamilyId) and only name the family's REGISTERED children.
 *  - The invite link is a single-use ActionToken ("invite_helper", 7 days). Opening it does NOTHING (email scanners
 *    pre-fetch links): the accept page only peeks; the helper's button press consumes it, inside the transaction.
 *  - The personal link is an HMAC (qr.ts helperToken) of "helper|id|linkVersion"; only its hash is stored. Switching
 *    off bumps linkVersion and deletes the hash in the same transaction, so every old link dies at once, and the
 *    helper's open offers are cancelled in that same transaction (no "ghost" offers in the parent's queue).
 *  - Emails carry no family name and no child names: only the helper name the PARENT typed (escaped by the template).
 *  - News (marketing) consent: a box PRE-TICKED with a clear disclosure, untickable, never a condition. An address
 *    proven by clicking our emailed invite counts as the double opt-in; a TYPED address (text invite) gets the normal
 *    "confirm" email first (never an unconfirmed address on the list).
 */
import "server-only";
import { timingSafeEqual } from "node:crypto";
import { ActionToken, AuditLog, connectDb, Deed, DeedOffer, DeedType, ensureLock, Family, FamilyHelper, Kid, takeLock, trusted, withTransaction, type DbSession } from "@repo/db";
import { ownFamilyId, type Parent } from "@repo/auth/family-owner";
import { sendNewsConfirm, subscribeProvenEmail } from "@repo/auth/news";
import { emailKey, hitRateLimit } from "@repo/auth/rate-limit";
import { createActionToken, hashToken, peekActionToken } from "@repo/auth/tokens";
import { sendEmail } from "@repo/email";
import { localizePath } from "@repo/i18n/paths";
import {
  DEED_HELPER_LOCKS,
  helperEmailSchema,
  helperInviteInputSchema,
  helperKidsSchema,
  offerPurgeAt,
  type DeedOfferDayPart,
  type DeedOfferStatus,
  type FamilyHelperStatus,
} from "@repo/lib/deed-offers";
import { normalizeObjectId } from "@repo/lib/ids";
import { HELPER_INVITE_EMAILS_PER_ADDRESS_PER_DAY, HELPER_LINKS_PER_FAMILY_PER_DAY, MAX_HELPERS_PER_FAMILY } from "@repo/lib/limits";
import { DAY_MS } from "@repo/lib/time";
import type { Locale } from "@repo/lib/locales";
import { HELPER_NEWS_CONSENT_VERSION } from "@repo/lib/news";
import { localized } from "./catalog.ts";
import { notifyOfferWaiting } from "./offer-notify.ts";
import { createHelperOffer, offerFormOptions, type CreateResult, type ResolvedHelper } from "./offers.ts";
import { publicFamilyAlias, PUBLIC_ALIAS_FIELDS } from "./other-text.ts";
import { deedToken, hashDeedToken, helperToken, isDeedToken } from "./qr.ts";

/** hitRateLimit windows are in SECONDS. */
const DAY_SECONDS = DAY_MS / 1000;

/** Helper statuses that count toward MAX_HELPERS_PER_FAMILY (a switched-off helper doesn't). */
export const COUNTED_HELPER_STATUSES: readonly FamilyHelperStatus[] = ["invited", "active"];
const COUNTED = [...COUNTED_HELPER_STATUSES];
/** Offer statuses a switched-off helper's offers are closed from (a helper offer is never "unconfirmed"). */
export const CANCELLABLE_ON_OFF: readonly DeedOfferStatus[] = ["pending_parent", "approved"];
const CANCELLABLE = [...CANCELLABLE_ON_OFF];

/**
 * THE compare-and-set filter for switching a helper off (exported for the unit tests): this helper, in THIS family,
 * still invited or active. Another family's id, or a helper already off (double click), matches nothing.
 */
export function helperOffFilter(helperId: string, familyId: string) {
  return { _id: helperId, familyId, status: trusted({ $in: COUNTED }) };
}
/** Most offers the helper page lists (newest first). */
const HELPER_OFFERS_SHOWN = 30;

/** Where links point. `origin` = the family app's public address (the server action passes NEXTAUTH_URL). */
export type LinkContext = { origin: string; locale: Locale };
const inviteUrl = (raw: string, c: LinkContext) => {
  const u = new URL(localizePath("/helper/accept", c.locale), c.origin);
  u.searchParams.set("token", raw);
  return u.toString();
};
const pageUrl = (token: string, c: LinkContext) => new URL(localizePath(`/h/${token}`, c.locale), c.origin).toString();

/** The parent's own registered, not-archived children among these ids? (Only registered kids ever meet a helper.) */
async function ownRegisteredKids(familyId: string, kidIds: string[]): Promise<boolean> {
  const n = await Kid.countDocuments({ _id: trusted({ $in: kidIds }), familyId, archivedAt: null, "registration.status": "registered" });
  return n === kidIds.length;
}

/** Best-effort email: a mail problem must never undo (or fail) a change that is already saved. Logs no address. */
async function trySend(fn: () => Promise<void>, what: string): Promise<boolean> {
  try {
    await fn();
    return true;
  } catch (err) {
    console.error(`[helpers] ${what} email failed:`, err instanceof Error ? err.message : "unknown");
    return false;
  }
}

/**
 * Is this an EMAILED invite (we send the link to the helper's address) rather than a text invite (the parent sends it)?
 * The two never mix (H2 review): an emailed invite's link goes ONLY to that inbox, never back to the parent, because
 * accepting it counts as proof that the helper owns the address (news double opt-in, subscribeProvenEmail). If the
 * parent could see that link, the parent could accept it and sign a stranger's address up for our news.
 */
export function isEmailedInvite(h: { email?: string | null; invitedBy?: string | null }): boolean {
  return Boolean(h.email) && h.invitedBy !== "text";
}

/**
 * A fresh single-use invite link for this helper (older ones for the same helper are cancelled first).
 * Returns `link` ONLY for a text invite (the parent sends it from their phone); an emailed invite's link is mailed
 * and never returned (see isEmailedInvite). `emailed` false on an emailed invite = the mail failed or the address hit
 * its daily cap: the parent tries "New invite link" later.
 */
async function newInvite(h: { id: string; familyId: string; email?: string | null; invitedBy?: string | null; displayName: string }, parentId: string, c: LinkContext): Promise<{ link?: string; emailed: boolean }> {
  const emailTo = isEmailedInvite(h) ? h.email! : null;
  const { raw, id } = await createActionToken("invite_helper", {
    // The token carries the address ONLY when we email it: an address on the token = "proven by the click".
    ...(emailTo ? { email: emailTo } : {}),
    familyId: h.familyId,
    helperId: h.id,
    createdByUserId: parentId,
    locale: c.locale,
  });
  const link = inviteUrl(raw, c);
  if (!emailTo) return { link, emailed: false };
  // Per-address cap across ALL families: nobody gets bombed with invites, whichever accounts send them.
  if (!(await hitRateLimit(`helper-invite:email:${emailKey(emailTo)}`, HELPER_INVITE_EMAILS_PER_ADDRESS_PER_DAY, DAY_SECONDS))) return { emailed: false };
  const emailed = await trySend(() => sendEmail({ to: emailTo, locale: c.locale, template: "inviteHelper", values: { link, helperName: h.displayName }, idempotencyKey: `helper-invite/${id}` }), "invite");
  return { emailed };
}

/** Per-family daily cap on link-making helper actions (HELPER_LINKS_PER_FAMILY_PER_DAY; see there for why). */
const linkBudget = (familyId: string) => hitRateLimit(`helper-links:${familyId}`, HELPER_LINKS_PER_FAMILY_PER_DAY, DAY_SECONDS);

// ── Parent side (PIN-checked by the caller) ─────────────────────────────────────────────────────────────────────────

export type HelperRow = {
  id: string;
  displayName: string;
  email?: string;
  status: FamilyHelperStatus;
  invitedBy: "email" | "text";
  kidIds: string[];
};

/** The parent's helpers (own family), newest first. */
export async function listHelpers(parent: Parent): Promise<HelperRow[] | null> {
  const fid = await ownFamilyId(parent);
  if (!fid) return null;
  const rows = await FamilyHelper.find({ familyId: fid })
    .sort({ createdAt: -1, _id: -1 })
    .limit(MAX_HELPERS_PER_FAMILY * 3)
    .select("displayName email status invitedBy kidIds")
    .lean<{ _id: unknown; displayName: string; email?: string | null; status: FamilyHelperStatus; invitedBy?: "email" | "text" | null; kidIds?: unknown[] }[]>();
  return rows.map((r) => ({
    id: String(r._id),
    displayName: r.displayName,
    ...(r.email ? { email: r.email } : {}),
    status: r.status,
    invitedBy: r.invitedBy ?? "email",
    kidIds: (r.kidIds ?? []).map(String),
  }));
}

export type InviteError = "invalid" | "notFound" | "limit" | "alreadyHelper" | "rateLimited";
/** `link` only for a text invite (the parent sends it); an emailed invite's link is never returned (isEmailedInvite). */
export type InviteResult = { ok: true; helperId: string; link?: string; emailed: boolean } | { ok: false; error: InviteError };

/**
 * "Invite a helper". With an email: we email the invite. Without one ("Invite by text"): the returned link is for the
 * parent to send from their OWN phone (we never text an invite: our number is registered for the pay-later text only).
 * The same email in the same family reuses its row (one person = one helper per family): a switched-off or still
 * invited helper gets a fresh invite; an active one is refused ("alreadyHelper").
 */
export async function inviteHelper(parent: Parent, raw: unknown, c: LinkContext): Promise<InviteResult> {
  const parsed = helperInviteInputSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "invalid" };
  const input = parsed.data;
  const fid = await ownFamilyId(parent);
  if (!fid) return { ok: false, error: "notFound" };
  if (!(await ownRegisteredKids(fid, input.kidIds))) return { ok: false, error: "notFound" };
  if (!(await linkBudget(fid))) return { ok: false, error: "rateLimited" };
  const by = input.email ? "email" : "text";

  // Per-family lock: two invites at once take turns, so the helper cap can't be passed by racing.
  const lock = DEED_HELPER_LOCKS.familyHelpers(fid);
  await ensureLock(lock);
  const result = await withTransaction(async (session): Promise<{ ok: true; helperId: string } | { ok: false; error: InviteError }> => {
    await takeLock(lock, session);
    // H5 security sweep: deleting the family takes this same lock and deletes every helper row (@repo/families/erase).
    // Re-check the family inside the transaction, so an invite racing the deletion can't leave a helper row (a third
    // person's name + email) behind for a family that no longer exists. Same answer as any family we can't find.
    if (!(await Family.exists({ _id: fid, deletionRequestedAt: null }).session(session))) return { ok: false, error: "notFound" };
    const existing = input.email
      ? await FamilyHelper.findOne({ familyId: fid, email: input.email }).select("status").session(session).lean<{ _id: unknown; status: FamilyHelperStatus }>()
      : null;
    if (existing?.status === "active") return { ok: false, error: "alreadyHelper" };
    const counted = await FamilyHelper.countDocuments({
      familyId: fid,
      status: trusted({ $in: COUNTED }),
      ...(existing ? { _id: trusted({ $ne: existing._id }) } : {}),
    }).session(session);
    if (counted >= MAX_HELPERS_PER_FAMILY) return { ok: false, error: "limit" };
    let helperId: string;
    if (existing) {
      // Compare-and-set on the status we read (invited or off): a parallel change makes this match nothing.
      const u = await FamilyHelper.updateOne(
        { _id: existing._id, familyId: fid, status: existing.status },
        {
          $set: { displayName: input.displayName, kidIds: input.kidIds, status: "invited", invitedBy: by, invitedByUserId: parent.id },
          // A re-invited helper must accept again: old acceptance and any link are gone.
          $unset: { linkTokenHash: "", acceptedAt: "", offAt: "", offBy: "" },
        },
        { session, runValidators: true },
      );
      if (u.modifiedCount !== 1) return { ok: false, error: "notFound" };
      helperId = String(existing._id);
    } else {
      const [doc] = await FamilyHelper.create(
        [{ familyId: fid, displayName: input.displayName, ...(input.email ? { email: input.email } : {}), invitedBy: by, status: "invited", kidIds: input.kidIds, invitedByUserId: parent.id }],
        { session },
      );
      helperId = String(doc!._id);
    }
    // Audit: ids + how, never the name or the address.
    await AuditLog.create([{ actorUserId: parent.id, action: "helper.invite", targetType: "family_helper", targetId: helperId, details: { by, kids: input.kidIds.length, again: Boolean(existing) } }], {
      session,
    });
    return { ok: true, helperId };
  });
  if (!result.ok) return result;
  // The link is made AFTER the commit (createActionToken isn't transactional). If this step fails, the helper stays
  // "invited" and the parent simply presses "New invite link".
  const inv = await newInvite({ id: result.helperId, familyId: fid, email: input.email, invitedBy: by, displayName: input.displayName }, parent.id, c);
  return { ok: true, helperId: result.helperId, ...inv };
}

/** "New invite link" for a helper who hasn't accepted yet (lost text, expired email). Older links stop working. */
export async function reissueInvite(
  parent: Parent,
  rawHelperId: string,
  c: LinkContext,
): Promise<{ ok: true; link?: string; emailed: boolean } | { ok: false; error: "notFound" | "rateLimited" }> {
  const id = normalizeObjectId(rawHelperId);
  const fid = await ownFamilyId(parent);
  if (!id || !fid) return { ok: false, error: "notFound" };
  if (!(await linkBudget(fid))) return { ok: false, error: "rateLimited" };
  const h = await FamilyHelper.findOne({ _id: id, familyId: fid, status: "invited" }).select("displayName email invitedBy").lean<{ displayName: string; email?: string | null; invitedBy?: string | null }>();
  if (!h) return { ok: false, error: "notFound" };
  return { ok: true, ...(await newInvite({ id, familyId: fid, email: h.email, invitedBy: h.invitedBy, displayName: h.displayName }, parent.id, c)) };
}

/**
 * Switch a helper OFF, inside the caller's transaction. ONE rule for the parent's "Switch off" and the helper's own
 * "Stop being a helper":
 *  1. the helper's offer lock first (a post racing this waits, then sees "off" and is refused);
 *  2. compare-and-set invited|active → off, linkVersion +1 and the link hash removed (every old link dies);
 *  3. unused invite links cancelled;
 *  4. every OPEN offer (waiting for the parent, or approved and not done yet) → cancelled, each with its own audit row.
 */
async function switchOffInSession(session: DbSession, helperId: string, familyId: string, actorUserId: string | undefined, by: "parent" | "helper", now: Date): Promise<boolean> {
  await takeLock(DEED_HELPER_LOCKS.helperOffers(helperId), session);
  const u = await FamilyHelper.updateOne(
    helperOffFilter(helperId, familyId),
    // offBy (H5 review fix): kept on the row so "Switch back on" can respect a helper's own decision to stop.
    { $set: { status: "off", offAt: now, offBy: by }, $inc: { linkVersion: 1 }, $unset: { linkTokenHash: "" } },
    { session },
  );
  if (u.modifiedCount !== 1) return false;
  await ActionToken.updateMany({ helperId, purpose: "invite_helper", usedAt: null }, { $set: { usedAt: now } }, { session });
  const open = await DeedOffer.find({ helperId, familyId, status: trusted({ $in: CANCELLABLE }) })
    .select("status")
    .session(session)
    .lean<{ _id: unknown; status: DeedOfferStatus }[]>();
  let cancelled = 0;
  // One at a time (never Promise.all on one session). A helper has at most a few dozen open offers (5 a day).
  for (const o of open) {
    const c = await DeedOffer.updateOne({ _id: String(o._id), status: o.status }, { $set: { status: "cancelled", closedAt: now, purgeAt: offerPurgeAt(now) } }, { session });
    if (c.modifiedCount !== 1) continue;
    cancelled += 1;
    await AuditLog.create([{ actorUserId, action: "deed_offer.cancel", targetType: "deed_offer", targetId: String(o._id), details: { from: o.status, to: "cancelled", helperId } }], { session });
  }
  await AuditLog.create([{ actorUserId, action: "helper.off", targetType: "family_helper", targetId: helperId, details: { by, cancelled } }], { session });
  return true;
}

/** Parent: "Switch off". Their link stops working at once and their open offers are cancelled. */
export async function switchHelperOff(parent: Parent, rawHelperId: string, now = new Date()): Promise<{ ok: boolean }> {
  const id = normalizeObjectId(rawHelperId);
  const fid = await ownFamilyId(parent);
  if (!id || !fid) return { ok: false };
  await ensureLock(DEED_HELPER_LOCKS.helperOffers(id));
  const ok = await withTransaction((session) => switchOffInSession(session, id, fid, parent.id, "parent", now));
  return { ok };
}

/** `link`: the new personal link ("active", shown to the parent too) or a TEXT invite's link; never an emailed invite's. */
export type SwitchOnResult = { ok: true; mode: "active" | "invited"; link?: string; emailed: boolean } | { ok: false; error: "notFound" | "limit" | "rateLimited" };

/**
 * Parent: "Switch back on". A helper who had accepted is active again with a NEW personal link (new linkVersion: the
 * old link stays dead) which is emailed to them and shown to the parent; one who never accepted gets a new invite.
 * H5 review fix: a helper who STOPPED THEMSELVES (offBy "helper") also gets a new invite, never an active link: the
 * parent can't undo the person's own decision. Their old acceptance is cleared, so they must press Accept again.
 */
export async function switchHelperOn(parent: Parent, rawHelperId: string, c: LinkContext): Promise<SwitchOnResult> {
  const id = normalizeObjectId(rawHelperId);
  const fid = await ownFamilyId(parent);
  if (!id || !fid) return { ok: false, error: "notFound" };
  if (!(await linkBudget(fid))) return { ok: false, error: "rateLimited" };
  const lock = DEED_HELPER_LOCKS.familyHelpers(fid);
  await ensureLock(lock);
  type H = { displayName: string; email?: string | null; invitedBy?: string | null; acceptedAt?: Date | null; linkVersion: number; offBy?: "parent" | "helper" | null };
  const r = await withTransaction(async (session): Promise<{ ok: true; mode: "active" | "invited"; version: number; h: H } | { ok: false; error: "notFound" | "limit" }> => {
    await takeLock(lock, session);
    const h = await FamilyHelper.findOne({ _id: id, familyId: fid, status: "off" }).select("displayName email invitedBy acceptedAt linkVersion offBy").session(session).lean<H>();
    if (!h) return { ok: false, error: "notFound" };
    if ((await FamilyHelper.countDocuments({ familyId: fid, status: trusted({ $in: COUNTED }) }).session(session)) >= MAX_HELPERS_PER_FAMILY) return { ok: false, error: "limit" };
    // Accepted before AND has an address AND the PARENT switched them off = back to active. (An accepted helper always
    // has an address; checked anyway.) A helper who stopped themselves must accept a new invite (see the doc comment).
    const selfStopped = h.offBy === "helper";
    const mode = h.acceptedAt && h.email && !selfStopped ? "active" : "invited";
    const version = h.linkVersion + 1;
    const u = await FamilyHelper.updateOne(
      { _id: id, familyId: fid, status: "off", linkVersion: h.linkVersion }, // compare-and-set on what we read
      mode === "active"
        ? { $set: { status: "active", linkVersion: version, linkTokenHash: hashDeedToken(helperToken(id, version)) }, $unset: { offAt: "", offBy: "" } }
        : // Back to "invited": any old acceptance is gone (like a re-invite), so only a fresh Accept makes them active.
          { $set: { status: "invited", linkVersion: version }, $unset: { offAt: "", offBy: "", acceptedAt: "" } },
      { session },
    );
    if (u.modifiedCount !== 1) return { ok: false, error: "notFound" };
    await AuditLog.create([{ actorUserId: parent.id, action: "helper.on", targetType: "family_helper", targetId: id, details: { to: mode, selfStopped } }], { session });
    return { ok: true, mode, version, h };
  });
  if (!r.ok) return r;
  if (r.mode === "invited") {
    const inv = await newInvite({ id, familyId: fid, email: r.h.email, invitedBy: r.h.invitedBy, displayName: r.h.displayName }, parent.id, c);
    return { ok: true, mode: "invited", ...inv };
  }
  const link = pageUrl(helperToken(id, r.version), c);
  // H5 security sweep: the SAME per-address daily cap as invite emails. A text-invited helper typed this address
  // themselves (never proven), and "Switch off" + "Switch back on" could otherwise mail it (with the parent-typed
  // name) up to HELPER_LINKS_PER_FAMILY_PER_DAY times a day. Over the cap: not sent; the parent still sees the link.
  const toEmail = r.h.email!;
  const emailed =
    (await hitRateLimit(`helper-invite:email:${emailKey(toEmail)}`, HELPER_INVITE_EMAILS_PER_ADDRESS_PER_DAY, DAY_SECONDS)) &&
    (await trySend(() => sendEmail({ to: toEmail, locale: c.locale, template: "helperLink", values: { link, helperName: r.h.displayName }, idempotencyKey: `helper-link/${id}/${r.version}` }), "new link"));
  return { ok: true, mode: "active", link, emailed };
}

/** Parent: change which children a helper may post for (registered children of the family only). Audited. */
export async function setHelperKids(parent: Parent, rawHelperId: string, rawKids: unknown): Promise<{ ok: boolean }> {
  const id = normalizeObjectId(rawHelperId);
  const kids = helperKidsSchema.safeParse(rawKids);
  const fid = await ownFamilyId(parent);
  if (!id || !kids.success || !fid) return { ok: false };
  if (!(await ownRegisteredKids(fid, kids.data))) return { ok: false };
  const ok = await withTransaction(async (session) => {
    const u = await FamilyHelper.updateOne({ _id: id, familyId: fid }, { $set: { kidIds: kids.data } }, { session, runValidators: true });
    if (u.matchedCount !== 1) return false;
    await AuditLog.create([{ actorUserId: parent.id, action: "helper.kids", targetType: "family_helper", targetId: id, details: { kids: kids.data.length } }], { session });
    return true;
  });
  return { ok };
}

// ── The invite link (/helper/accept?token=…) ────────────────────────────────────────────────────────────────────────

/** A live invite whose helper is still waiting. `email` = the address we emailed (proven by the click), or none. */
async function liveInvite(raw: unknown) {
  const token = await peekActionToken(raw, "invite_helper");
  if (!token?.helperId || !token.familyId) return null;
  const helper = await FamilyHelper.findOne({ _id: token.helperId, familyId: token.familyId, status: "invited" }).select("displayName").lean<{ displayName: string }>();
  if (!helper || !(await Family.exists({ _id: token.familyId, deletionRequestedAt: null }))) return null;
  return { helperName: helper.displayName, email: (token.email as string | undefined) || null };
}

/** What the accept page shows (GET: looks only, never uses the link). null = invalid, used, expired or withdrawn. */
export async function peekHelperInvite(raw: unknown): Promise<{ helperName: string; email: string | null } | null> {
  await connectDb();
  return liveInvite(raw);
}

export type AcceptResult = { ok: true; link: string; newsConfirmSent: boolean } | { ok: false; error: "invalidLink" | "email" | "emailTaken" | "adult" };
class NoLongerValid extends Error {}

/**
 * The helper pressed "Accept" (POST). In ONE transaction: use up the invite (single use, atomic), invited → active
 * (compare-and-set), store the personal link's hash, audit. Then (best-effort, after the commit): email the helper
 * their personal link, and handle the news box (see the file comment). Returns the personal link to show at once.
 *  - Emailed invite: the address is the one we emailed (a different typed one is ignored: the click proved THIS one).
 *  - Text invite: the helper types their address (required); news then needs the confirm email.
 *  - H5 review fix: `adult` = the required "I'm 18 or older and agree to the Terms and Privacy Policy" tick. The Terms
 *    say helpers must be 18+ and the news list is adults only, so it is checked HERE (not just the browser's
 *    `required`): without it nothing is saved, the invite is not used, and nobody is subscribed.
 */
export async function acceptHelperInvite(raw: unknown, input: { email?: unknown; news: boolean; adult: boolean }, c: LinkContext, now = new Date()): Promise<AcceptResult> {
  await connectDb();
  const invite = await liveInvite(raw);
  if (!invite || typeof raw !== "string") return { ok: false, error: "invalidLink" };
  if (input.adult !== true) return { ok: false, error: "adult" };
  let email = invite.email;
  const proven = Boolean(email);
  if (!email) {
    const typed = helperEmailSchema.safeParse(typeof input.email === "string" ? input.email.trim() : "");
    if (!typed.success) return { ok: false, error: "email" };
    email = typed.data;
  }
  let helperId: string;
  let version: number;
  try {
    ({ helperId, version } = await withTransaction(async (session) => {
      const token = await ActionToken.findOneAndUpdate(
        { tokenHash: hashToken(raw), purpose: "invite_helper", usedAt: null, expiresAt: trusted({ $gt: now }) },
        { $set: { usedAt: now } },
        { session, returnDocument: "after" },
      ).lean();
      if (!token?.helperId || !token.familyId) throw new NoLongerValid();
      const id = String(token.helperId);
      if (!(await Family.exists({ _id: token.familyId, deletionRequestedAt: null }).session(session))) throw new NoLongerValid();
      const h = await FamilyHelper.findOne({ _id: id, familyId: token.familyId, status: "invited" }).select("linkVersion").session(session).lean<{ linkVersion: number }>();
      if (!h) throw new NoLongerValid();
      const u = await FamilyHelper.updateOne(
        { _id: id, familyId: token.familyId, status: "invited", linkVersion: h.linkVersion },
        { $set: { status: "active", email, acceptedAt: now, linkTokenHash: hashDeedToken(helperToken(id, h.linkVersion)) } },
        { session, runValidators: true },
      );
      if (u.modifiedCount !== 1) throw new NoLongerValid();
      await AuditLog.create([{ action: "helper.accept", targetType: "family_helper", targetId: id, details: { emailProven: proven, news: input.news, adult: true } }], { session });
      return { helperId: id, version: h.linkVersion };
    }));
  } catch (err) {
    if (err instanceof NoLongerValid) return { ok: false, error: "invalidLink" };
    // The family already has a helper with this address (unique index): nothing was saved, the link still works.
    if ((err as { code?: number }).code === 11000) return { ok: false, error: "emailTaken" };
    throw err;
  }
  const link = pageUrl(helperToken(helperId, version), c);
  await trySend(() => sendEmail({ to: email, locale: c.locale, template: "helperLink", values: { link, helperName: invite.helperName }, idempotencyKey: `helper-link/${helperId}/${version}` }), "welcome");
  let newsConfirmSent = false;
  if (input.news) {
    try {
      if (proven) await subscribeProvenEmail(email, { source: "helper", locale: c.locale, consentVersion: HELPER_NEWS_CONSENT_VERSION, consentAt: now });
      else {
        await sendNewsConfirm(email, "helper", c.locale, c.origin, HELPER_NEWS_CONSENT_VERSION);
        newsConfirmSent = true;
      }
    } catch (err) {
      // Never fails the acceptance: helping works with or without news.
      console.error("[helpers] news opt-in failed:", err instanceof Error ? err.message : "unknown");
    }
  }
  return { ok: true, link, newsConfirmSent };
}

// ── The helper's personal page (/h/<token>) ─────────────────────────────────────────────────────────────────────────

export type LinkedHelper = ResolvedHelper & { displayName: string };

/**
 * The ACTIVE helper behind a personal link, or null. Looked up by the token's hash; then the token is recomputed from
 * the row's CURRENT linkVersion and compared in constant time, so a hash left behind by any bug can never open an old
 * version's link. A family being deleted opens nothing.
 */
export async function resolveHelperLink(token: unknown): Promise<LinkedHelper | null> {
  if (!isDeedToken(token)) return null;
  await connectDb();
  const h = await FamilyHelper.findOne({ linkTokenHash: hashDeedToken(token), status: "active" })
    .select("familyId kidIds linkVersion displayName")
    .lean<{ _id: unknown; familyId: unknown; kidIds?: unknown[]; linkVersion: number; displayName: string }>();
  if (!h) return null;
  const want = Buffer.from(helperToken(String(h._id), h.linkVersion));
  const got = Buffer.from(token);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  if (!(await Family.exists({ _id: h.familyId, deletionRequestedAt: null }))) return null;
  return { id: String(h._id), familyId: String(h.familyId), kidIds: (h.kidIds ?? []).map(String), linkVersion: h.linkVersion, displayName: h.displayName };
}

/** One of the helper's own offers as THEIR page shows it: never the place (they typed it; no need to echo it). */
export type HelperOfferRow = {
  id: string;
  deed: string | null;
  kidNames: string[];
  when: { day: string; part: DeedOfferDayPart };
  status: DeedOfferStatus;
  suggestedTipCents?: number;
  /**
   * H4, a DONE offer only: the recorded deed's thank-you page token (/d/<token>, the same single-use link as the child's
   * QR code). open = that page can still be used (not thanked/paid yet, not expired). Only on THIS helper's own page.
   */
  thanks?: { token: string; open: boolean };
};

export type HelperPage = {
  helperName: string;
  familyAlias?: string;
  /** The children this helper may post for, by DISPLAY NAME only (never a first name). */
  kids: { id: string; name: string }[];
  deeds: { id: string; title: string }[];
  offers: HelperOfferRow[];
  /** Posting is possible (season open or frozen, like recording a deed). */
  canPost: boolean;
  /** The date picker's range ("YYYY-MM-DD", season time zone); the server re-checks with whenProblem. */
  minDay: string;
  maxDay: string;
};

export async function getHelperPage(token: unknown, locale: Locale, now = new Date()): Promise<HelperPage | null> {
  const h = await resolveHelperLink(token);
  if (!h) return null;
  const [fam, form] = [await Family.findById(h.familyId).select(PUBLIC_ALIAS_FIELDS).lean(), await offerFormOptions(locale, now)];
  const kids = await Kid.find({ _id: trusted({ $in: h.kidIds }), familyId: h.familyId, archivedAt: null, "registration.status": "registered" })
    .select("displayName")
    .lean<{ _id: unknown; displayName: string }[]>();
  // Their own offers only (helperId + familyId), and an explicit field list without `where`.
  const rows = await DeedOffer.find({ helperId: h.id, familyId: h.familyId })
    .sort({ createdAt: -1, _id: -1 })
    .limit(HELPER_OFFERS_SHOWN)
    .select("kidIds deedTypeId customText when status suggestedTipCents deedId")
    .lean<{ _id: unknown; kidIds: unknown[]; deedTypeId?: unknown; customText?: string; when: { day: string; part: DeedOfferDayPart }; status: DeedOfferStatus; suggestedTipCents?: number; deedId?: unknown }[]>();
  // H4: the deeds behind DONE offers (family-scoped), to say whether their thank-you page still works.
  const doneDeedIds = rows.flatMap((r) => (r.status === "done" && r.deedId ? [String(r.deedId)] : []));
  const doneDeeds = doneDeedIds.length
    ? await Deed.find({ _id: trusted({ $in: doneDeedIds }), familyId: h.familyId }).select("status qrUsedAt expiresAt").lean<{ _id: unknown; status: string; qrUsedAt?: Date | null; expiresAt?: Date | null }[]>()
    : [];
  const deedOpen = new Map(doneDeeds.map((d) => [String(d._id), d.status === "pending" && !d.qrUsedAt && !!d.expiresAt && new Date(d.expiresAt).getTime() > now.getTime()]));
  // Names for the children on those offers (family-scoped; display names only, like everywhere a helper looks).
  const offerKidIds = [...new Set(rows.flatMap((r) => r.kidIds.map(String)))];
  const offerKids = offerKidIds.length
    ? await Kid.find({ _id: trusted({ $in: offerKidIds }), familyId: h.familyId }).select("displayName").lean<{ _id: unknown; displayName: string }[]>()
    : [];
  const kidName = new Map(offerKids.map((k) => [String(k._id), k.displayName]));
  const titles = new Map(form.deeds.map((d) => [d.id, d.title]));
  const offerTypeIds = rows.map((r) => (r.deedTypeId ? String(r.deedTypeId) : null)).filter((v): v is string => !!v && !titles.has(v));
  if (offerTypeIds.length) {
    // An offer may name a deed the admin switched off since: still show its title on the helper's own list.
    for (const t of await DeedType.find({ _id: trusted({ $in: offerTypeIds }) }).select("title").lean<{ _id: unknown; title?: { en?: string; es?: string | null } }[]>()) {
      titles.set(String(t._id), localized(t.title ?? undefined, locale) ?? "");
    }
  }
  return {
    helperName: h.displayName,
    familyAlias: publicFamilyAlias(fam),
    kids: kids.map((k) => ({ id: String(k._id), name: k.displayName })),
    deeds: form.deeds,
    offers: rows.map((r) => ({
      id: String(r._id),
      deed: (r.deedTypeId ? titles.get(String(r.deedTypeId)) : r.customText) || null,
      kidNames: r.kidIds.map((k) => kidName.get(String(k))).filter((n): n is string => Boolean(n)),
      when: r.when,
      status: r.status,
      ...(r.suggestedTipCents ? { suggestedTipCents: r.suggestedTipCents } : {}),
      // A deed that was deleted since (child erased) simply shows no link.
      ...(r.status === "done" && r.deedId && deedOpen.has(String(r.deedId)) ? { thanks: { token: deedToken(String(r.deedId)), open: deedOpen.get(String(r.deedId))! } } : {}),
    })),
    canPost: form.open && kids.length > 0,
    minDay: form.minDay,
    maxDay: form.maxDay,
  };
}

export type PostResult = CreateResult | { ok: false; error: "linkDead" };

/**
 * The helper posts a good deed from their page. The link is resolved AGAIN here (switched off since the page loaded =
 * "linkDead"), then H1's createHelperOffer re-checks everything inside its transaction. On success the parent gets a
 * "waiting for your answer" email (their notify setting "requests"; best-effort, after the commit).
 */
export async function postHelperOffer(token: unknown, raw: unknown, now = new Date()): Promise<PostResult> {
  const h = await resolveHelperLink(token);
  if (!h) return { ok: false, error: "linkDead" };
  const r = await createHelperOffer(h, raw, now);
  if (r.ok) await notifyOfferWaiting(h.familyId, r.offerId);
  return r;
}

/** The helper's own "Stop being a helper" (same rule as the parent's switch off: link dies, open offers cancelled). */
export async function helperStepDown(token: unknown, now = new Date()): Promise<{ ok: boolean }> {
  const h = await resolveHelperLink(token);
  if (!h) return { ok: false };
  await ensureLock(DEED_HELPER_LOCKS.helperOffers(h.id));
  const ok = await withTransaction((session) => switchOffInSession(session, h.id, h.familyId, undefined, "helper", now));
  return { ok };
}
