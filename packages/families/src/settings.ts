/**
 * Family settings (parent area, PIN). SERVER-ONLY.
 * Public nickname: shown on QR pages as "From the {alias} family" while switched on, unless an admin hid it.
 * It's the ONLY family detail strangers can see (the real family name stays private). Audited (never the text).
 *
 * Owner decision 2026-12-09 ("yes parents approve nicknames too"): the PARENT's save is the approval, so a new or
 * changed nickname goes public at once; the admin /moderation list is an optional spot-check whose "Hide" takes it
 * down (THE rule: `aliasShown` / `publicFamilyAlias` in @repo/deeds/other-text). Because no human checks it first, the
 * text itself is checked more strictly here (`nicknameProblem`: no links, emails, phone-like numbers or hidden
 * characters).
 * State changes on save (one transaction, read-then-write on the same row):
 *   - text CHANGED  → aliasReview "pending" + aliasParentOk true (shown at once; a new text undoes an old "hidden");
 *   - text the SAME → review untouched: a nickname an admin hid STAYS hidden when the parent re-saves it, and an older
 *     nickname saved before this rule keeps waiting for the admin (its parent was promised "our team checks first");
 *   - text CLEARED  → alias, aliasReview and aliasParentOk all removed, switch off.
 */
import "server-only";
import { AuditLog, Family, withTransaction } from "@repo/db";
import { ownFamilyId, type Parent } from "@repo/auth/family-owner";
import { nicknameProblem, NICKNAME_MAX } from "./schemas.ts";

export type FamilySettings = { alias: string; show: boolean; review?: string; parentOk?: boolean };

export async function getFamilySettings(parent: Parent): Promise<FamilySettings | null> {
  const fid = await ownFamilyId(parent);
  if (!fid) return null;
  const f = await Family.findById(fid).select("alias showAliasPublicly aliasReview aliasParentOk").lean();
  return f ? { alias: f.alias ?? "", show: f.showAliasPublicly === true, review: f.aliasReview ?? undefined, parentOk: f.aliasParentOk === true } : null;
}

/**
 * The $set/$unset for one save (pure; unit-tested). `changed` = the trimmed text differs from what is stored.
 * Kept separate from the database call so the three cases above are pinned by tests, not only by E2E.
 */
export function aliasUpdate(alias: string, show: boolean, changed: boolean): Record<string, Record<string, unknown>> {
  if (!alias) return { $unset: { alias: 1, aliasReview: 1, aliasParentOk: 1 }, $set: { showAliasPublicly: false } };
  return { $set: { alias, showAliasPublicly: show, ...(changed ? { aliasReview: "pending", aliasParentOk: true } : {}) } };
}

/**
 * Save the nickname; switching it on with an empty nickname is treated as off. The action already validated the
 * input with familyAliasSchema; the text is checked AGAIN here (defence in depth: this is the one write path for a
 * text that goes public with no human check, so no future caller can skip the rules).
 */
export async function setFamilyAlias(parent: Parent, rawAlias: string, show: boolean): Promise<{ ok: true } | { ok: false; error: "noFamily" | "invalid" }> {
  const alias = rawAlias.trim();
  if (alias.length > NICKNAME_MAX || nicknameProblem(alias)) return { ok: false, error: "invalid" };
  const fid = await ownFamilyId(parent);
  if (!fid) return { ok: false, error: "noFamily" };
  const on = show && alias.length > 0;
  await withTransaction(async (session) => {
    const before = await Family.findById(fid).select("alias").session(session).lean();
    const changed = (before?.alias ?? "") !== alias;
    await Family.updateOne({ _id: fid }, aliasUpdate(alias, on, changed), { session });
    // No alias text in the log: ids + on/off only.
    await AuditLog.create([{ actorUserId: parent.id, action: "family.alias", targetType: "family", targetId: fid, details: { shown: on } }], { session });
  });
  return { ok: true };
}
