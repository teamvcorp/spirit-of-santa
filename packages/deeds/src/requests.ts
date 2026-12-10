/**
 * PUBLIC good-deed requests: "Ask for a good deed" on a child's /k/<token> page (deed helpers H3, plan
 * docs/plans/deed-helpers.md "Public requests"). SERVER-ONLY. The state changes themselves live in the H1 engine
 * (./offers.ts createPublicRequest + confirmRequestInSession); this file is the flow around them:
 *
 *   requestFormFor(kidToken)     may this page show the form? + the deed catalog and date range (shared with helpers)
 *   submitPublicRequest(...)     createPublicRequest ("unconfirmed") → single-use confirm link (48 h) → confirm email
 *   confirmDeedRequest(token)    the confirm page's BUTTON (POST): uses up the link and moves the request to the
 *                                parent's queue in ONE transaction, then emails the parent and applies the news tick
 *
 * Safety rules kept here:
 *  - The parent sees NOTHING until the email is confirmed (no unproven address ever reaches a family), and the confirm
 *    email carries no text anyone typed (request-notify.ts), so the form can't be used to relay spam.
 *  - Opening the confirm link does nothing (mail scanners pre-fetch links): only the button press confirms.
 *  - No enumeration: the daily caps (per child, per email) are SILENT. The visitor sees the same "check your email"
 *    whether or not a cap was hit (the news form's rule), so the form can't be used to learn whether an address asked
 *    for deeds today or how busy a child is. Errors the visitor can fix (a bad field, a past day) are shown.
 *    The per-child cap counts only CONFIRMED requests (review H3: unconfirmed junk from made-up addresses must not
 *    block a child's real requests for the day); it is re-checked at the confirm click, where "busy" is shown to the
 *    one person who proved their address (their link keeps working).
 *  - News: the box starts ticked (owner's disclosure), is never a condition, and is only RECORDED on the request; the
 *    subscription happens at the confirm click (that click proves the address = double opt-in), through
 *    subscribeProvenEmail, which never re-subscribes someone who unsubscribed.
 */
import "server-only";
import { ActionToken, AuditLog, connectDb, Family, Kid, trusted, withTransaction } from "@repo/db";
import { ownFamilyId, type Parent } from "@repo/auth/family-owner";
import { publicAsksOn } from "@repo/lib/deed-offers";
import { normalizeObjectId } from "@repo/lib/ids";
import { subscribeProvenEmail } from "@repo/auth/news";
import { createActionToken, hashToken, voidToken } from "@repo/auth/tokens";
import { localizePath } from "@repo/i18n/paths";
import type { Locale } from "@repo/lib/locales";
import { kidForDonationToken } from "./donate.ts";
import { notifyOfferWaiting } from "./offer-notify.ts";
import { confirmRequestInSession, createPublicRequest, offerFormOptions, type CreateError, type OfferFormOptions, type PublicRequestResult } from "./offers.ts";
import { sendRequestConfirmEmail } from "./request-notify.ts";

// ── The form ────────────────────────────────────────────────────────────────────────────────────────────────────────

export type RequestForm = Omit<OfferFormOptions, "open"> & { canAsk: boolean };

/**
 * What the /k/ page needs to show "Ask for a good deed", or null when the link can't take requests at all (bad or
 * replaced link, child not registered, family being deleted). canAsk = the season takes deeds (open or frozen).
 */
export async function requestFormFor(kidToken: unknown, locale: Locale, now = new Date()): Promise<RequestForm | null> {
  const kid = await kidForDonationToken(kidToken);
  if (!kid || kid.registration?.status !== "registered") return null;
  if (!(await Family.exists({ _id: String(kid.familyId), deletionRequestedAt: null }))) return null;
  // H4: the parent switched "strangers may ask" off for this child: no form (createPublicRequest and the confirm click
  // refuse too, with the same publicAsksOn rule). A tip through the link still works.
  if (!publicAsksOn(kid)) return null;
  const { open, ...rest } = await offerFormOptions(locale, now);
  return { ...rest, canAsk: open };
}

/** The request form's fields as the browser sent them (strings; checkboxes "on" or missing). */
export type RequestFormValues = {
  choice: string;
  other: string;
  day: string;
  part: string;
  where: string;
  tip: string;
  name: string;
  email: string;
  phone: string;
  agree: boolean;
  adult: boolean;
  news: boolean;
  locale: string;
};

/**
 * Map the form into the shape createPublicRequest Zod-parses (pure; exported for the unit test). It only RESHAPES:
 * every rule (lengths, presets, the day, the phone, the ticks) is checked by publicRequestInputSchema on the server.
 */
export function publicRequestFromForm(v: RequestFormValues): Record<string, unknown> {
  const tip = v.tip ? Number(v.tip) : undefined;
  return {
    deed: v.choice === "other" ? { other: v.other } : { deedTypeId: v.choice },
    when: { day: v.day, part: v.part },
    where: v.where,
    ...(tip !== undefined ? { suggestedTipCents: tip } : {}),
    requester: { name: v.name, email: v.email.trim(), ...(v.phone.trim() ? { phone: v.phone } : {}) },
    agree: v.agree,
    adult: v.adult,
    news: v.news,
    locale: v.locale === "es" ? "es" : "en",
  };
}

/** Errors the visitor sees (they can fix them). Never "dailyLimit": see the file comment (silent caps). */
export type VisibleRequestError = Exclude<CreateError, "dailyLimit">;
export type SubmitResult = { ok: true } | { ok: false; error: VisibleRequestError };

/** The engine's answer as the visitor may see it (pure; exported for the unit test): a hit cap looks like success. */
export function visibleOutcome(r: PublicRequestResult): SubmitResult {
  if (r.ok || r.error === "dailyLimit") return { ok: true };
  return { ok: false, error: r.error };
}

/**
 * The visitor pressed "Ask" (the caller already did the per-visitor limit + honeypot and pads the response time).
 * Saves the request as "unconfirmed", then emails the single-use confirm link to the address they typed.
 */
export async function submitPublicRequest(kidToken: unknown, raw: unknown, ctx: { origin: string }, now = new Date()): Promise<SubmitResult> {
  const r = await createPublicRequest(kidToken, raw, now);
  if (r.ok) {
    // One link per request (cancelOlder false): the same person may ask for deeds for a few children in a day, and
    // each request keeps its own working link.
    const { raw: token, id } = await createActionToken("deed_request_confirm", { email: r.email, offerId: r.offerId, locale: r.locale }, { cancelOlder: false });
    const url = new URL(localizePath("/ask/confirm", r.locale), ctx.origin);
    url.searchParams.set("token", token);
    // Mail failed: the link is useless, so retire it (the request simply expires unconfirmed after 48 h).
    if (!(await sendRequestConfirmEmail(r.email, r.locale, url.toString(), r.offerId))) await voidToken(id);
  }
  return visibleOutcome(r);
}

// ── The confirm link ────────────────────────────────────────────────────────────────────────────────────────────────

class NoLongerValid extends Error {}
/** The child's per-day cap of confirmed requests is reached: abort, so the link stays unused for another day. */
class ChildBusyToday extends Error {}

/** busy = the child already got its daily number of requests: the link still works (try again tomorrow, within 48 h). */
export type ConfirmOutcome = { ok: true } | { ok: false; reason?: "busy" };

/**
 * The requester pressed the button on /ask/confirm (POST). In ONE transaction: use up the link (single use, atomic)
 * and move the request unconfirmed → pending_parent (compare-and-set + audit, H1). Then, after the commit and
 * best-effort: email the parent ("an offer is waiting", their notify setting), and apply the news tick (the click
 * just proved the address). false = bad, used or expired link, or a request that can no longer be confirmed.
 */
export async function confirmDeedRequest(raw: unknown, now = new Date()): Promise<ConfirmOutcome> {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 100) return { ok: false };
  await connectDb();
  let done: { email: string; offerId: string; familyId: string; locale: Locale; newsConsentVersion?: string; requestedAt: Date };
  try {
    done = await withTransaction(async (session) => {
      const token = await ActionToken.findOneAndUpdate(
        { tokenHash: hashToken(raw), purpose: "deed_request_confirm", usedAt: null, expiresAt: trusted({ $gt: now }) },
        { $set: { usedAt: now } },
        { session, returnDocument: "after" },
      ).lean();
      if (!token?.offerId || !token.email) throw new NoLongerValid();
      // The offer must still be waiting for THIS address (the token's), within the 48 hours.
      const c = await confirmRequestInSession(session, String(token.offerId), token.email, now);
      if (!c) throw new NoLongerValid(); // aborts: the link is not marked used either
      // Review H3: the per-child cap counts CONFIRMED requests (unconfirmed junk can't block real ones), so it is
      // checked here. Aborts too: the link stays usable. Only someone holding a working link learns the child is busy.
      if (c === "dailyLimit") throw new ChildBusyToday();
      return { ...c, email: token.email };
    });
  } catch (err) {
    if (err instanceof NoLongerValid) return { ok: false };
    if (err instanceof ChildBusyToday) return { ok: false, reason: "busy" };
    throw err;
  }
  await notifyOfferWaiting(done.familyId, done.offerId);
  if (done.newsConsentVersion) {
    try {
      await subscribeProvenEmail(done.email, { source: "requester", locale: done.locale, consentVersion: done.newsConsentVersion, consentAt: done.requestedAt });
    } catch (err) {
      // Never fails the confirmation: asking works with or without news.
      console.error("[deed-requests] news opt-in failed:", err instanceof Error ? err.message : "unknown");
    }
  }
  return { ok: true };
}

// ── The parent's switch (H4) ────────────────────────────────────────────────────────────────────────────────────────

/**
 * The parent's "Let people ask {name} for good deeds" switch on /parent/kids/[id] (PIN checked by the caller AND the
 * server action). Own family only. Compare-and-set on the OLD value, so a double click or two tabs write (and audit)
 * once; pressing "off" when it is already off is a quiet success. Turning it off:
 *  - hides the /k/ "Ask for a good deed" form and the kid page's Share button;
 *  - makes createPublicRequest AND the confirm click refuse (requests already waiting for the parent stay, so the parent
 *    can still answer them; nothing reaches the child without a Yes anyway);
 *  - leaves the tip on the /k/ link working. "Make a new link" (existing) is how a parent cuts off old shares.
 */
export async function setPublicAsks(parent: Parent, rawKidId: string, on: boolean): Promise<{ ok: boolean }> {
  const kidId = normalizeObjectId(rawKidId);
  const fid = await ownFamilyId(parent);
  if (!kidId || !fid || typeof on !== "boolean") return { ok: false };
  await connectDb();
  return withTransaction(async (session) => {
    // Old value: OFF is only an explicit false; ON is true OR missing (children saved before the field existed).
    const from = on ? { publicAsks: false } : { publicAsks: trusted({ $ne: false }) };
    const r = await Kid.updateOne({ _id: kidId, familyId: fid, archivedAt: null, ...from }, { $set: { publicAsks: on } }, { session });
    if (r.modifiedCount === 0) {
      // Already that way (double click), or not this family's child: tell the two apart without writing anything.
      return { ok: Boolean(await Kid.exists({ _id: kidId, familyId: fid, archivedAt: null }).session(session)) };
    }
    await AuditLog.create([{ actorUserId: parent.id, action: "kid.public_asks", targetType: "kid", targetId: kidId, details: { on } }], { session });
    return { ok: true };
  });
}
