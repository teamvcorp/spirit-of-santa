/**
 * Admin SPOT-CHECK of "Other" deed text (admin app /moderation). SERVER-ONLY; callers check the admin
 * role. Admins see ONLY the text and dates (never the child's name): enough to decide whether
 * it's fine to show publicly.
 *
 * Owner decision 2026-12-09: the PARENT's approval counts, so these texts are ALREADY SHOWN on the public QR page
 * (the one rule: `otherTextShown` in public.ts). This queue is optional and never a gate: if admins fall behind,
 * nothing waits. Approve = "checked, fine" (off the list, still shown); hide = "rejected" = taken off the public page
 * at once and never shown again ("a good deed" instead). Family NICKNAMES below are different: they still need an
 * admin's approval before they show (publicFamilyAlias).
 */
import "server-only";
import { AuditLog, connectDb, Deed, Family, trusted, withTransaction } from "@repo/db";
import { normalizeObjectId } from "@repo/lib/ids";

export type PendingText = { id: string; text: string; createdAt: Date };

/**
 * Texts worth a spot-check: not checked yet ("pending" = shown, unchecked) AND on a deed whose QR page can still show
 * it (unused, unexpired). Older ones can never appear publicly again, so they don't clutter the queue.
 */
const reviewable = () => ({ customReview: "pending" as const, status: "pending" as const, qrUsedAt: null, expiresAt: trusted({ $gt: new Date() }) });

export async function listPendingTexts(limit = 100): Promise<PendingText[]> {
  await connectDb();
  const rows = await Deed.find(reviewable()).sort({ createdAt: 1 }).limit(limit).select("customDescription createdAt").lean();
  return rows.map((r) => ({ id: String(r._id), text: r.customDescription ?? "", createdAt: r.createdAt }));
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
 * the review on every page load). Compare-and-set on "pending" + audit in one transaction, so two admins (or a
 * stale page) can't flip a decision.
 */
export async function reviewDeedText(adminId: string, rawId: string, decision: "approved" | "rejected"): Promise<ReviewResult> {
  const id = normalizeObjectId(rawId);
  if (!id) return { ok: false, error: "notFound" };
  await connectDb();
  return withTransaction(async (session) => {
    const res = await Deed.updateOne({ _id: id, customReview: "pending" }, { $set: { customReview: decision } }, { session });
    if (res.modifiedCount !== 1) return { ok: false, error: "notFound" } as const;
    await AuditLog.create([{ actorUserId: adminId, action: "deed.text_review", targetType: "deed", targetId: id, details: { decision } }], { session });
    return { ok: true } as const;
  });
}
