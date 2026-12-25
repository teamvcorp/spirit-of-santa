/**
 * Family settings (parent area, PIN). SERVER-ONLY.
 * Public nickname: shown on QR pages as "From the {alias} family" while switched on, unless an admin hid it.
 * It's the ONLY family detail strangers can see (the real family name stays private). Audited (never the text).
 *
 * Owner decision 2026-12-09 ("yes parents approve nicknames too"): the PARENT's save is the approval, so a new or
 * changed nickname goes public at once; the admin /moderation list is an optional spot-check whose "Hide" takes it
 * down (THE rule: `aliasShown` / `publicFamilyAlias` in @repo/deeds/other-text). Because no human checks it first, a
 * NEW text is checked more strictly here (`nicknameProblem`: no links, emails, phone-like numbers or hidden
 * characters).
 * State changes on save (one transaction, read-then-write on the same row; `aliasUpdate` below, unit-tested):
 *   - text CHANGED  → aliasReview "pending" + aliasParentOk true (shown at once; a new text undoes an old "hidden"),
 *                     EXCEPT a text matching the last nickname an admin hid (aliasHiddenHash) → "rejected" again;
 *   - text the SAME → review untouched: a nickname an admin hid STAYS hidden when the parent re-saves it, and an older
 *     nickname saved before this rule keeps waiting for the admin (its parent was promised "our team checks first");
 *   - text CLEARED  → alias, aliasReview and aliasParentOk removed, switch off; a hidden text is REMEMBERED as
 *     aliasHiddenHash.
 * Review fixes 2026-12-10:
 *   - Hide can't be undone by "clear, then type the same text again" (that second save is a CHANGED text and would
 *     have gone public at once). We keep a fingerprint of the last hidden nickname (sha256 of a normalised form: case,
 *     width look-alikes, spacing and invisible characters ignored), never the text itself after the parent cleared it.
 *     Only the LAST hidden one is remembered: a parent can always type some other variation, so this blocks the easy
 *     undo, not every workaround (the admin can Hide again).
 *   - The strict checks run only on a CHANGED text: an older nickname that wouldn't pass today's rules (e.g. a 7-digit
 *     date) can still be switched OFF or on without retyping it. Switching off is the parent's privacy control.
 */
import "server-only";
import { createHash } from "node:crypto";
import { z } from "zod";
import { AuditLog, connectDb, Family, Kid, withTransaction } from "@repo/db";
import { ownFamilyId, type Parent } from "@repo/auth/family-owner";
import { familyWrapOn, wrapCentsFor } from "@repo/lib/gift-cost";
import { isDateFrozen } from "@repo/lib/season";
import { getSeasonState } from "@repo/stores/season";
import { settleKid } from "@repo/wishlists/engine";
import { giftWrapCentsNow } from "@repo/wishlists/wrap";
import { nicknamePlain, nicknameProblem, NICKNAME_MAX, type NicknameProblem } from "./schemas.ts";

export type FamilySettings = { alias: string; show: boolean; review?: string; parentOk?: boolean };

export async function getFamilySettings(parent: Parent): Promise<FamilySettings | null> {
  const fid = await ownFamilyId(parent);
  if (!fid) return null;
  const f = await Family.findById(fid).select("alias showAliasPublicly aliasReview aliasParentOk").lean();
  return f ? { alias: f.alias ?? "", show: f.showAliasPublicly === true, review: f.aliasReview ?? undefined, parentOk: f.aliasParentOk === true } : null;
}

/**
 * Fingerprint of a nickname for "an admin hid this one" (pure; unit-tested). Normalised first so trivial variations
 * of a hidden text count as the same text: invisible format characters removed, NFKC (fullwidth look-alikes), lower
 * case, runs of spaces collapsed. A one-way hash, so the cleared text itself is not kept.
 */
export function aliasFingerprint(alias: string): string {
  const norm = nicknamePlain(alias).toLowerCase().replace(/\s+/gu, " ").trim();
  return createHash("sha256").update(norm, "utf8").digest("hex");
}

/** What the save needs to know about the stored row. */
export type AliasBefore = { alias?: string | null; aliasReview?: string | null; aliasHiddenHash?: string | null };

/**
 * The $set/$unset for one save (pure; unit-tested). `alias` is trimmed; `before` = the stored row.
 * Kept separate from the database call so every case in the header is pinned by tests, not only by E2E.
 */
export function aliasUpdate(alias: string, show: boolean, before: AliasBefore | null | undefined): Record<string, Record<string, unknown>> {
  // The nickname to keep hidden: the stored one if an admin hid it, else the one remembered from an earlier clear/change.
  const hiddenHash = before?.aliasReview === "rejected" && before.alias ? aliasFingerprint(before.alias) : (before?.aliasHiddenHash ?? undefined);
  const remember = hiddenHash ? { aliasHiddenHash: hiddenHash } : {};
  if (!alias) return { $unset: { alias: 1, aliasReview: 1, aliasParentOk: 1 }, $set: { showAliasPublicly: false, ...remember } };
  if ((before?.alias ?? "") === alias) return { $set: { alias, showAliasPublicly: show } };
  // A CHANGED text that is really the hidden one again: stays hidden (no aliasParentOk: the parent's save is not an
  // approval of a text our team already took down).
  if (hiddenHash && aliasFingerprint(alias) === hiddenHash) return { $set: { alias, showAliasPublicly: show, aliasReview: "rejected", ...remember }, $unset: { aliasParentOk: 1 } };
  return { $set: { alias, showAliasPublicly: show, aliasReview: "pending", aliasParentOk: true, ...remember } };
}

/**
 * Why a save is refused, or null (pure; unit-tested). The strict checks apply only to a NEW text: an unchanged stored
 * nickname (even an older one today's rules would refuse) can always be re-saved, i.e. switched off or on.
 */
export function changedAliasProblem(alias: string, before: AliasBefore | null | undefined): NicknameProblem | null {
  return alias && (before?.alias ?? "") !== alias ? nicknameProblem(alias) : null;
}

export type SetAliasResult = { ok: true } | { ok: false; error: "noFamily" | "invalid"; problem?: NicknameProblem };

/**
 * Save the nickname; switching it on with an empty nickname is treated as off. This is the ONE place the strict text
 * checks run (defence in depth: the one write path for a text that goes public with no human check, so no caller can
 * skip them). They run only when the text CHANGED (decided inside the transaction against the stored row), and a
 * refusal returns the reason (`problem`) so the form can show a friendly message.
 */
export async function setFamilyAlias(parent: Parent, rawAlias: string, show: boolean): Promise<SetAliasResult> {
  const alias = rawAlias.trim();
  if (alias.length > NICKNAME_MAX) return { ok: false, error: "invalid" };
  const fid = await ownFamilyId(parent);
  if (!fid) return { ok: false, error: "noFamily" };
  const on = show && alias.length > 0;
  return withTransaction(async (session): Promise<SetAliasResult> => {
    const before = await Family.findById(fid).select("alias aliasReview aliasHiddenHash").session(session).lean<AliasBefore | null>();
    const problem = changedAliasProblem(alias, before);
    if (problem) return { ok: false, error: "invalid", problem };
    await Family.updateOne({ _id: fid }, aliasUpdate(alias, on, before), { session });
    // No alias text in the log: ids + on/off only.
    await AuditLog.create([{ actorUserId: parent.id, action: "family.alias", targetType: "family", targetId: fid, details: { shown: on } }], { session });
    return { ok: true };
  });
}

// ── Gift wrapping (owner 2026-12-25, docs/plans/soft-prices.md B) ────────────────────────────────────────────────

/**
 * What the parent area shows about gift wrapping. `feeCents` = the admin's fee per wrapped gift (0 = not offered: the
 * switch is hidden); `on` = this family's switch (default ON); `wrapCents` = what ONE not-yet-funded gift of this
 * family carries for wrapping right now (the fee if on and offered, else 0); `surpriseWrapCents` = the same for a
 * parent's SURPRISE gift, which is always wrapped whatever the switch says (owner 2026-12-25): the fee if offered.
 */
export type GiftWrapView = {
  feeCents: number;
  on: boolean;
  wrapCents: number;
  surpriseWrapCents: number;
  /**
   * The December freeze or the closed week (review 2, L5): no gift that is on a wish list now gets wrapping added
   * (the frozen rule; nothing moves while closed), so the card says honestly that "on" counts from the next season.
   * false in an open season and in an admin's emergency force-freeze (the engine still adds it then).
   */
  fromNextSeason: boolean;
};

/** The signed-in parent's own family only (ownFamilyId); null = no family. */
export async function getGiftWrap(parent: Parent): Promise<GiftWrapView | null> {
  const fid = await ownFamilyId(parent);
  if (!fid) return null;
  const [fam, feeCents, season] = await Promise.all([Family.findById(fid).select("giftWrap").lean<{ giftWrap?: boolean | null }>(), giftWrapCentsNow(), getSeasonState()]);
  const on = familyWrapOn(fam?.giftWrap);
  const fromNextSeason = isDateFrozen(season) || season.phase === "closed";
  // The amounts come from the ONE rule (@repo/lib/gift-cost), the same the engine charges by.
  return { feeCents, on, wrapCents: wrapCentsFor(fam?.giftWrap, feeCents), surpriseWrapCents: wrapCentsFor(fam?.giftWrap, feeCents, true), fromNextSeason };
}

const giftWrapSchema = z.object({ on: z.boolean() });

export type SetGiftWrapResult = { ok: true; kids: number; failed: number } | { ok: false; error: "invalid" | "noFamily" | "notOffered" | /** Switching ON is not possible from the freeze date until the season reopens. */ "frozen" };

/**
 * The parent switches gift wrapping on / off for the WHOLE family (parent area, behind the PIN: the caller checked the
 * unlock). Applies to every gift that is NOT yet fully funded; a funded gift keeps the choice it was funded with.
 *
 * Security + money notes (teaching):
 * - The family comes from the SESSION (ownFamilyId), never from the browser, and the write itself repeats the
 *   ownership test (\`ownerUserId: parent.id\`, account not being deleted): a forged request for another family's id
 *   has nothing to aim at, and a family that changed hands between the check and the write is still refused.
 * - The switch and its audit row are one transaction. The audit holds on/off only (no names, nothing personal).
 * - Then every child's list is settled (one transaction per child, the engine's own path): what each unfinished gift
 *   needs is recomputed on the server; switching OFF releases any Christmas Magic above the new amount by the existing
 *   surplus rule (it flows to the child's next gift), and a gift that is now covered becomes fully funded.
 *   If a child's settle fails (a write conflict that kept failing), the switch is still saved and correct: the
 *   engine re-reads it at the start of every later allocation. (Honest limit, review 2026-12-26: an allocation that
 *   was ALREADY running when this save committed read the old choice in its own snapshot and may complete a gift on
 *   it in that same moment. That gift is still consistent: its amount, its wrap flag and its fee were written
 *   together, so it is wrapped exactly as it was paid for. We accept that instead of making every allocation write
 *   to the family record, which would make all of a family's allocations collide with each other.) \`failed\`
 *   tells the page to say "saved; amounts update shortly".
 * - IN THE DECEMBER FREEZE (from the freeze DATE until the season closes; not an admin's emergency force-freeze,
 *   where the engine keeps its open-season rules: isDateFrozen, review 2) SWITCHING **ON** IS REFUSED ("frozen"). The
 *   engine would not raise an existing gift then anyway (its frozen rule), so "on" could change nothing for the
 *   gifts that exist; saying so plainly is better than a switch that reads "on" while every gift stays unwrapped.
 *   Switching OFF stays possible (it only lowers amounts). Saving "on" when it is already on is allowed (a no-op).
 * - Idempotent: saving the same value again just settles again (repairs a failed settle).
 */
export async function setGiftWrap(parent: Parent, raw: unknown, now = new Date()): Promise<SetGiftWrapResult> {
  const parsed = giftWrapSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "invalid" };
  const on = parsed.data.on;
  const fid = await ownFamilyId(parent);
  if (!fid) return { ok: false, error: "noFamily" };
  await connectDb();
  // Not offered (the admin's fee is 0): there is nothing to choose, and the page shows no switch.
  if ((await giftWrapCentsNow()) <= 0) return { ok: false, error: "notOffered" };
  if (on && isDateFrozen(await getSeasonState(now))) {
    const cur = await Family.findOne({ _id: fid, ownerUserId: parent.id }).select("giftWrap").lean<{ giftWrap?: boolean | null }>();
    if (!familyWrapOn(cur?.giftWrap)) return { ok: false, error: "frozen" };
  }
  const saved = await withTransaction(async (session) => {
    const res = await Family.updateOne({ _id: fid, ownerUserId: parent.id, deletionRequestedAt: null }, { $set: { giftWrap: on } }, { session });
    if (res.matchedCount !== 1) return false;
    await AuditLog.create([{ actorUserId: parent.id, action: "family.gift_wrap", targetType: "family", targetId: fid, details: { on } }], { session });
    return true;
  });
  if (!saved) return { ok: false, error: "noFamily" };
  const kids = await Kid.find({ familyId: fid, archivedAt: null }).select("_id").lean<{ _id: unknown }[]>();
  let failed = 0;
  for (const k of kids) {
    try {
      await settleKid(String(k._id), now);
    } catch (err) {
      failed++;
      console.error("[families] gift wrap: settling a child's list failed (the engine re-syncs it at the next allocation):", err instanceof Error ? err.name : "unknown");
    }
  }
  return { ok: true, kids: kids.length, failed };
}
