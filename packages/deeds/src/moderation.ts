/**
 * Admin SPOT-CHECK of "Other" deed text (admin app /moderation). SERVER-ONLY; callers check the admin
 * role. Admins see ONLY the text and dates (never the child's name): enough to decide whether
 * it's fine to show publicly.
 *
 * Owner decision 2026-12-09: the PARENT's approval counts, so these texts are ALREADY SHOWN on the public QR page
 * (the one rule: `otherTextShown` in other-text.ts). This queue is optional and never a gate: if admins fall behind,
 * nothing waits. Approve = "checked, fine" (moves to the "checked, still shown" list, where it can STILL be hidden);
 * hide = "rejected" = taken off the public page at once and never shown again ("a good deed" instead).
 * Transition: older "pending" texts saved before this rule (no customParentOk) are NOT shown yet; for those, Approve
 * is what shows them, as the form promised their parent then. Family NICKNAMES below are different: they still need
 * an admin's approval before they show (publicFamilyAlias).
 */
import "server-only";
import { AuditLog, connectDb, Deed, Family, trusted, withTransaction } from "@repo/db";
import { normalizeObjectId } from "@repo/lib/ids";
import { otherTextShown } from "./other-text.ts";

/**
 * One text in a list. `shown` = is it on the public page right now (otherTextShown)? false only for an older "pending"
 * text saved before the parent-approval rule (no customParentOk): that one waits for an admin's Approve, as the form
 * promised then. Nicknames don't use it.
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
 * Which review states a decision may change (pure; unit-tested). "Looks fine"/Approve only from "pending" (a second
 * click or a stale page can't re-approve a hidden text). Hide from "pending" OR "approved": the text is public in both,
 * and Hide is the one safety control left, so it must still work after a "Looks fine". Never from "rejected": hidden
 * is final.
 */
export function deedTextReviewableFrom(decision: "approved" | "rejected"): ("pending" | "approved")[] {
  return decision === "rejected" ? ["pending", "approved"] : ["pending"];
}

export async function countPendingTexts(): Promise<number> {
  await connectDb();
  const [deeds, aliases] = await Promise.all([Deed.countDocuments(reviewable()), Family.countDocuments({ aliasReview: "pending", alias: trusted({ $exists: true }) })]);
  return deeds + aliases;
}

/** Family nicknames waiting for review (text + date only). */
export async function listPendingAliases(limit = 100): Promise<PendingText[]> {
  await connectDb();
  const rows = await Family.find({ aliasReview: "pending", alias: trusted({ $exists: true }) }).sort({ updatedAt: 1 }).limit(limit).select("alias updatedAt").lean();
  return rows.map((r) => ({ id: String(r._id), text: r.alias ?? "", createdAt: r.updatedAt }));
}

/** Approve or hide one family nickname (CAS on "pending" + audit). */
export async function reviewAlias(adminId: string, rawId: string, decision: "approved" | "rejected"): Promise<ReviewResult> {
  const id = normalizeObjectId(rawId);
  if (!id) return { ok: false, error: "notFound" };
  await connectDb();
  return withTransaction(async (session) => {
    const res = await Family.updateOne({ _id: id, aliasReview: "pending" }, { $set: { aliasReview: decision } }, { session });
    if (res.modifiedCount !== 1) return { ok: false, error: "notFound" } as const;
    await AuditLog.create([{ actorUserId: adminId, action: "family.alias_review", targetType: "family", targetId: id, details: { decision } }], { session });
    return { ok: true } as const;
  });
}

export type ReviewResult = { ok: true } | { ok: false; error: "notFound" };

/**
 * Mark one text "checked, fine" (approved) or hide it (rejected: off the public page at once, since public.ts reads
 * the review on every page load). Compare-and-set on the allowed "from" states (deedTextReviewableFrom) + audit in
 * one transaction, so two admins (or a stale page) can't flip a decision, and hidden stays hidden. The audit row
 * records the state it came from, so "hid a text that was marked fine" is visible later.
 */
export async function reviewDeedText(adminId: string, rawId: string, decision: "approved" | "rejected"): Promise<ReviewResult> {
  const id = normalizeObjectId(rawId);
  if (!id) return { ok: false, error: "notFound" };
  await connectDb();
  return withTransaction(async (session) => {
    const before = await Deed.findOneAndUpdate(
      { _id: id, customReview: trusted({ $in: deedTextReviewableFrom(decision) }) },
      { $set: { customReview: decision } },
      { session, returnDocument: "before", projection: { customReview: 1 } },
    ).lean<{ customReview?: string } | null>();
    if (!before) return { ok: false, error: "notFound" } as const;
    await AuditLog.create([{ actorUserId: adminId, action: "deed.text_review", targetType: "deed", targetId: id, details: { decision, from: before.customReview } }], { session });
    return { ok: true } as const;
  });
}
