/**
 * Admin SPOT-CHECK of "Other" deed text and family nicknames (admin app /moderation). SERVER-ONLY; callers check the
 * admin role. Admins see ONLY the text and dates (never the child's name or the family's real name): enough to
 * decide whether it's fine to show publicly.
 *
 * Owner decisions 2026-12-09 ("parents approve good deeds, admin won't be able to keep up" and "yes parents approve
 * nicknames too"): the PARENT's approval counts, so both are ALREADY SHOWN on the public pages (the one rules:
 * `otherTextShown` and `aliasShown` in other-text.ts). This page is optional and never a gate: if admins fall behind,
 * nothing waits. "Looks fine" = approved (moves to a "checked, still shown" list, where it can STILL be hidden);
 * "Hide" = rejected = taken off the public pages at once ("a good deed" instead of the text; no "From the … family"
 * line instead of the nickname).
 * Transition: anything saved before its rule (deed text without customParentOk, nickname without aliasParentOk) was
 * typed under the promise "our team checks it first". Those are NOT shown yet; for them "Approve" is what shows them.
 */
import "server-only";
import { AuditLog, connectDb, Deed, Family, trusted, withTransaction } from "@repo/db";
import { normalizeObjectId } from "@repo/lib/ids";
import { aliasShown, otherTextShown } from "./other-text.ts";

/**
 * One text in a list. `shown` = is it cleared to be public right now (otherTextShown / aliasShown)? false only for an
 * older "pending" item saved before the parent-approval rule: that one waits for an admin's Approve, as promised then.
 * (A nickname also needs the parent's on/off switch; the list shows the review state, not the switch.)
 */
export type PendingText = { id: string; text: string; createdAt: Date; shown?: boolean };

/** Max rows per list on the page (the page says when there are more). */
export const MODERATION_LIST_LIMIT = 100;

/** A deed whose QR page can still show its text (unused, unexpired). Older ones can never appear publicly again. */
const live = () => ({ status: "pending" as const, qrUsedAt: null, expiresAt: trusted({ $gt: new Date() }) });

/** Texts worth a spot-check: not checked yet ("pending") on a live deed. */
const reviewable = () => ({ customReview: "pending" as const, ...live() });

type TextRow = { _id: unknown; customDescription?: string | null; customReview?: string | null; customParentOk?: boolean | null; createdAt: Date };
const toText = (r: TextRow): PendingText => ({ id: String(r._id), text: r.customDescription ?? "", createdAt: r.createdAt, shown: otherTextShown(r.customReview, r.customParentOk) });

export async function listPendingTexts(limit = MODERATION_LIST_LIMIT): Promise<PendingText[]> {
  await connectDb();
  const rows = await Deed.find(reviewable()).sort({ createdAt: 1 }).limit(limit).select("customDescription customReview customParentOk createdAt").lean<TextRow[]>();
  return rows.map(toText);
}

/**
 * Texts an admin already marked "Looks fine" that are STILL on a live public page (review fix): "Looks fine" is not a
 * point of no return, so a mistaken click or a later complaint can still be fixed with Hide here. Newest first.
 */
export async function listCheckedTexts(limit = MODERATION_LIST_LIMIT): Promise<PendingText[]> {
  await connectDb();
  const rows = await Deed.find({ customReview: "approved", ...live() }).sort({ createdAt: -1 }).limit(limit).select("customDescription customReview customParentOk createdAt").lean<TextRow[]>();
  return rows.map(toText);
}

/**
 * Which review states a decision may change (pure; unit-tested). ONE rule for deed texts AND nicknames.
 * "Looks fine"/Approve only from "pending" (a second click or a stale page can't re-approve a hidden item). Hide from
 * "pending" OR "approved": the item is public in both, and Hide is the one safety control left, so it must still work
 * after a "Looks fine". Never from "rejected": hidden stays hidden (a nickname only comes back if the parent types a
 * DIFFERENT one, settings.ts).
 */
export function reviewableFrom(decision: "approved" | "rejected"): ("pending" | "approved")[] {
  return decision === "rejected" ? ["pending", "approved"] : ["pending"];
}

/** Nicknames waiting for a decision (the dashboard count and the first nickname list). */
const pendingAlias = () => ({ aliasReview: "pending" as const, alias: trusted({ $exists: true }) });

export async function countPendingTexts(): Promise<number> {
  await connectDb();
  const [deeds, aliases] = await Promise.all([Deed.countDocuments(reviewable()), Family.countDocuments(pendingAlias())]);
  return deeds + aliases;
}

type AliasRow = { _id: unknown; alias?: string | null; aliasReview?: string | null; aliasParentOk?: boolean | null; updatedAt: Date };
const toAlias = (r: AliasRow): PendingText => ({ id: String(r._id), text: r.alias ?? "", createdAt: r.updatedAt, shown: aliasShown(r.aliasReview, r.aliasParentOk) });

/**
 * Family nicknames not checked yet (text + date only), oldest first. Two kinds, told apart by `shown`:
 *   - saved by a parent under the new rule (aliasParentOk): ALREADY public if switched on; checking is optional;
 *   - saved before it (no aliasParentOk): NOT public yet; waiting for an admin's Approve, as the parent was promised.
 */
export async function listPendingAliases(limit = MODERATION_LIST_LIMIT): Promise<PendingText[]> {
  await connectDb();
  const rows = await Family.find(pendingAlias()).sort({ updatedAt: 1 }).limit(limit).select("alias aliasReview aliasParentOk updatedAt").lean<AliasRow[]>();
  return rows.map(toAlias);
}

/**
 * Nicknames an admin already marked "Looks fine" (or approved) that strangers can see RIGHT NOW (switched on), newest
 * first: "Looks fine" is not final, so Hide stays reachable here after a mistaken click or a complaint. A switched-off
 * one isn't listed (nothing to hide); if the parent switches it back on it shows up here again.
 */
export async function listCheckedAliases(limit = MODERATION_LIST_LIMIT): Promise<PendingText[]> {
  await connectDb();
  const rows = await Family.find({ aliasReview: "approved", showAliasPublicly: true, alias: trusted({ $exists: true }) })
    .sort({ updatedAt: -1 })
    .limit(limit)
    .select("alias aliasReview aliasParentOk updatedAt")
    .lean<AliasRow[]>();
  return rows.map(toAlias);
}

/**
 * "Looks fine"/Approve or Hide one family nickname. Compare-and-set in one transaction with the audit row:
 *   - on the allowed "from" states (reviewableFrom: Hide works on pending OR approved; Approve only from pending), and
 *   - on the TEXT the admin saw (`seenAlias`): unlike a deed text, a parent can change their nickname while the admin
 *     page is open, and an Approve must never clear a text nobody looked at. A changed text → "notFound" (reload).
 * The audit row records the state it came from (never the nickname text itself: the log is not a copy of family data).
 * `seenAlias` is optional only for scripts/tests; the admin action always sends it.
 */
export async function reviewAlias(adminId: string, rawId: string, decision: "approved" | "rejected", seenAlias?: string): Promise<ReviewResult> {
  const id = normalizeObjectId(rawId);
  if (!id) return { ok: false, error: "notFound" };
  await connectDb();
  return withTransaction(async (session) => {
    const before = await Family.findOneAndUpdate(
      { _id: id, aliasReview: trusted({ $in: reviewableFrom(decision) }), ...(seenAlias === undefined ? { alias: trusted({ $exists: true }) } : { alias: seenAlias }) },
      { $set: { aliasReview: decision } },
      { session, returnDocument: "before", projection: { aliasReview: 1 } },
    ).lean<{ aliasReview?: string } | null>();
    if (!before) return { ok: false, error: "notFound" } as const;
    await AuditLog.create([{ actorUserId: adminId, action: "family.alias_review", targetType: "family", targetId: id, details: { decision, from: before.aliasReview } }], { session });
    return { ok: true } as const;
  });
}

export type ReviewResult = { ok: true } | { ok: false; error: "notFound" };

/**
 * Mark one text "checked, fine" (approved) or hide it (rejected: off the public page at once, since public.ts reads
 * the review on every page load). Compare-and-set on the allowed "from" states (reviewableFrom) + audit in
 * one transaction, so two admins (or a stale page) can't flip a decision, and hidden stays hidden. The audit row
 * records the state it came from, so "hid a text that was marked fine" is visible later.
 */
export async function reviewDeedText(adminId: string, rawId: string, decision: "approved" | "rejected"): Promise<ReviewResult> {
  const id = normalizeObjectId(rawId);
  if (!id) return { ok: false, error: "notFound" };
  await connectDb();
  return withTransaction(async (session) => {
    const before = await Deed.findOneAndUpdate(
      { _id: id, customReview: trusted({ $in: reviewableFrom(decision) }) },
      { $set: { customReview: decision } },
      { session, returnDocument: "before", projection: { customReview: 1 } },
    ).lean<{ customReview?: string } | null>();
    if (!before) return { ok: false, error: "notFound" } as const;
    await AuditLog.create([{ actorUserId: adminId, action: "deed.text_review", targetType: "deed", targetId: id, details: { decision, from: before.customReview } }], { session });
    return { ok: true } as const;
  });
}
