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
import { escapeRegex } from "@repo/lib/regex";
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

/**
 * Nicknames not checked yet, public or older-and-waiting: the DASHBOARD COUNT only (the page splits them into lists,
 * aliasListFilter). Switched-off ones count too: the count means "no decision yet", not "public right now".
 */
const pendingAlias = () => ({ aliasReview: "pending" as const, alias: trusted({ $exists: true }) });

export async function countPendingTexts(): Promise<number> {
  await connectDb();
  const [deeds, aliases] = await Promise.all([Deed.countDocuments(reviewable()), Family.countDocuments(pendingAlias())]);
  return deeds + aliases;
}

type AliasRow = { _id: unknown; alias?: string | null; aliasReview?: string | null; aliasParentOk?: boolean | null; updatedAt: Date };
const toAlias = (r: AliasRow): PendingText => ({ id: String(r._id), text: r.alias ?? "", createdAt: r.updatedAt, shown: aliasShown(r.aliasReview, r.aliasParentOk) });

/** Longest nickname search the admin page sends (= the Family.alias maxlength). */
export const ALIAS_SEARCH_MAX = 80;

/**
 * Which nicknames each of the three admin lists holds (pure; unit-tested). Review fix 2026-12-10: a nickname now goes
 * public the moment the parent saves it and nicknames never expire, so ONE oldest-first list of every "pending" row
 * would fill its MODERATION_LIST_LIMIT with old, switched-off or waiting rows, and the NEWEST public nickname (the one
 * most likely to draw a complaint) would sit past the cap where Hide can't be reached. So:
 *   - "public":  not checked yet AND strangers can see it right now (parent-approved + switched on), NEWEST first;
 *   - "waiting": saved before parents could approve (no aliasParentOk): NOT public, needs an admin's Approve, OLDEST
 *                first (longest-waiting family first). Listed whether switched on or off: the decision is on the text;
 *   - "checked": marked "Looks fine" and switched on (still public, Hide only), newest first. "Looks fine" is not
 *                final, so Hide stays reachable after a mistaken click or a complaint.
 * A parent-approved nickname that is switched OFF isn't listed (nothing to hide). Switching it on bumps updatedAt
 * (schema timestamps), so it comes back at the TOP of "public".
 * `search` (the admin's search box) narrows a list to nicknames CONTAINING that text, any capitals, so an older public
 * nickname past the cap can still be found and hidden (e.g. after a complaint). The typed text is escaped (escapeRegex):
 * it only ever matches itself, never acts as a pattern.
 */
export type AliasListKind = "public" | "waiting" | "checked";
export function aliasListFilter(kind: AliasListKind, search?: string): Record<string, unknown> {
  const q = search?.trim().slice(0, ALIAS_SEARCH_MAX);
  // trusted(): sanitizeFilter would strip a plain $regex / $exists / $ne (see @repo/db).
  const alias = q ? trusted({ $regex: escapeRegex(q), $options: "i" }) : trusted({ $exists: true });
  if (kind === "public") return { aliasReview: "pending", aliasParentOk: true, showAliasPublicly: true, alias };
  if (kind === "waiting") return { aliasReview: "pending", aliasParentOk: trusted({ $ne: true }), alias };
  return { aliasReview: "approved", showAliasPublicly: true, alias };
}

/** One nickname list (text + date only; see aliasListFilter for which rows and why this order). */
export async function listAliases(kind: AliasListKind, search?: string, limit = MODERATION_LIST_LIMIT): Promise<PendingText[]> {
  await connectDb();
  const rows = await Family.find(aliasListFilter(kind, search))
    .sort({ updatedAt: kind === "waiting" ? 1 : -1 })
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
