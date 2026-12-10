/**
 * THE "parent approval counts" visibility rules, in their own tiny module (no Stripe/DB imports) so the public pages
 * (public.ts, donate.ts, helpers.ts), the admin spot-check (moderation.ts) and the parent's own pages use the SAME
 * functions without loading the payment code. Two things live here:
 *   - the "Other" deed text (`otherTextShown`), and
 *   - the family nickname (`aliasShown` + `publicFamilyAlias`), owner decision 2026-12-09 "yes parents approve
 *     nicknames too".
 * Both follow one pattern: the parent's save IS the approval; an admin may later HIDE it; anything saved under the
 * older "our team checks first" promise keeps that promise; unknown values fail closed.
 */

/**
 * THE rule for "may the public /d/ page show this deed's 'Other' text?" (single source; unit-tested).
 *
 * Owner decision 2026-12-09 ("parents approve good deeds, admin won't be able to keep up"): the PARENT's approval
 * counts. A parent typed the text themselves, or said Yes to a helper's / requester's offer that carried it, so the
 * text is shown straight away. The admin /moderation queue is an OPTIONAL spot-check, never a gate:
 *   - "pending"  = shown, not spot-checked yet, IF `parentOk` (customParentOk) is true;
 *   - "approved" = an admin checked it and it's fine (still shown);
 *   - "rejected" = an admin HID it: never shown again (the page says "A good deed").
 * Transition (review fix): a "pending" text WITHOUT `parentOk` was saved before this rule, when the form promised
 * "people see this text once our team approves it". It keeps that promise: hidden until an admin approves it.
 * Anything else (a missing or unknown value on hand-made/old data) is NOT shown: fail closed, so a typo in a
 * migration can never publish text nobody approved.
 */
export function otherTextShown(review: string | null | undefined, parentOk: boolean | null | undefined): boolean {
  if (review === "approved") return true;
  return review === "pending" && parentOk === true;
}

/**
 * THE review rule for the family nickname (Family.aliasReview + Family.aliasParentOk; single source; unit-tested).
 * It answers only "has the nickname TEXT been cleared to go public?"; the parent's on/off switch and an empty nickname
 * are checked by `publicFamilyAlias` below.
 *
 * Owner decision 2026-12-09 ("yes parents approve nicknames too"): same as deed text. The parent typed it, so saving
 * it is the approval and it shows at once; the admin /moderation list is an OPTIONAL spot-check:
 *   - "pending"  = shown, not spot-checked yet, IF `parentOk` (aliasParentOk) is true;
 *   - "approved" = an admin checked it ("Looks fine"), or approved an older one: shown;
 *   - "rejected" = an admin HID it: not shown until the parent types a DIFFERENT nickname (settings.ts).
 * Transition: a "pending" nickname WITHOUT `parentOk` was saved before this rule, when the parent page said "Waiting
 * for a quick check by our team before it's shown publicly". We keep that promise: hidden until an admin approves.
 * Missing/unknown values fail closed (never shown).
 *
 * Today this is the same truth table as otherTextShown. It is a separate function on purpose: the two are different
 * product decisions that happen to agree, and a future change to one must not silently change the other.
 */
export function aliasShown(review: string | null | undefined, parentOk: boolean | null | undefined): boolean {
  if (review === "approved") return true;
  return review === "pending" && parentOk === true;
}

/** The nickname fields every public read must select (keep the three `.select()` calls in step with this). */
export const PUBLIC_ALIAS_FIELDS = "alias showAliasPublicly aliasReview aliasParentOk";

export type AliasFields = { alias?: string | null; showAliasPublicly?: boolean | null; aliasReview?: string | null; aliasParentOk?: boolean | null };

/**
 * The family nickname a STRANGER may see ("From the … family"), or undefined. THE one public decision, used by the QR
 * page (/d/), the donation page (/k/), the helper page (/h/) and the parent's own "is it shown?" lines. Needs all of:
 * the parent switched it on, it isn't empty, and the review rule above allows it. It's the ONLY family detail strangers
 * can see; the real family name never leaves the parent area.
 */
export function publicFamilyAlias(fam: AliasFields | null | undefined): string | undefined {
  return fam?.showAliasPublicly === true && fam.alias && aliasShown(fam.aliasReview, fam.aliasParentOk) ? fam.alias : undefined;
}
