/**
 * Kid form validation (family app parent area). CLIENT-SAFE (zod only).
 * COPPA (user decision 2026-11-05): first name + birth year; the display name is the ONLY thing
 * public pages show. Blank display name = first initial ("Maya" -> "M.").
 */
import { z } from "zod";
import { looksLinkLike, UNSAFE_TEXT_RE } from "@repo/lib/deed-offers";
import { KID_VOTES } from "@repo/lib/family";
import { MAX_KID_AGE_YEARS } from "@repo/lib/limits";
import { getSeasonYear } from "@repo/lib/season";

/** Longest family nickname (characters, after trimming). The form's maxLength uses the same number. */
export const NICKNAME_MAX = 40;

/**
 * Most digits a nickname may hold. "North Pole Helpers 2026" has 4; a US phone number has at least 7 (10 with the area
 * code), so 7+ digits ANYWHERE in the nickname ("555 12 34 567", "5-5-5-1-2-3-4") is refused as phone-like.
 */
export const NICKNAME_MAX_DIGITS = 6;

/** Why a nickname is refused (also the form's error code, see Parent.errors in the family app messages). */
export type NicknameProblem = "aliasChars" | "aliasLink" | "aliasNumber";

/**
 * Stricter nickname checks (pure; unit-tested). WHY: since owner decision 2026-12-09 the nickname goes public on QR
 * pages as soon as the parent saves it, with NO human check first (an admin may only hide it later). So the server
 * refuses the things a nickname never needs and a bad actor would use the public page for:
 *   - "aliasChars":  control characters, line breaks and bidi override marks (UNSAFE_TEXT_RE, shared with deed offers)
 *                    that could make the text READ differently from what it is;
 *   - "aliasLink":   anything that looks like a web or email address (looksLinkLike, shared with helper names; NFKC
 *                    so fullwidth look-alikes count);
 *   - "aliasNumber": phone-number-like digit runs (more than NICKNAME_MAX_DIGITS digits in total).
 * Invisible "format" characters (zero-width space, soft hyphen, ... = Unicode category Cf) are REMOVED before the
 * link/number checks, so "evil" + zero-width space + ".com" can't slip past. They are not refused outright, because emoji such as the
 * family emoji are joined with one of them (zero-width joiner). Ordinary names pass: "North Pole Helpers",
 * "St. Nick's Elves", "Los Duendes", "The 3 Reindeer".
 */
export function nicknameProblem(raw: string): NicknameProblem | null {
  if (UNSAFE_TEXT_RE.test(raw)) return "aliasChars";
  const plain = nicknamePlain(raw);
  if (looksLinkLike(plain)) return "aliasLink";
  if ((plain.match(/\p{Nd}/gu) ?? []).length > NICKNAME_MAX_DIGITS) return "aliasNumber";
  return null;
}

/**
 * A nickname as it READS: invisible format characters (Unicode Cf) removed, then NFKC (fullwidth look-alikes become
 * plain letters/digits). Single source for the checks above and the "hidden nickname" fingerprint (settings.ts).
 */
export function nicknamePlain(raw: string): string {
  return raw.replace(/\p{Cf}/gu, "").normalize("NFKC");
}

/**
 * Family nickname form: shape and length only. The strict text checks (nicknameProblem) are NOT here on purpose
 * (review fix 2026-12-10): the form always re-sends the stored nickname with the on/off switch, and an older nickname
 * that wouldn't pass today's rules must still be switchable OFF without retyping it. So setFamilyAlias runs
 * nicknameProblem only when the text CHANGED, and returns the reason for a friendly per-field message. Blank = none.
 */
export const familyAliasSchema = z.object({
  alias: z.string().trim().max(NICKNAME_MAX, "tooLong"),
  show: z.enum(["on", "off"]),
});

/** Today's Naughty/Nice vote form. */
export const voteSchema = z.object({ kidId: z.string().min(1).max(40), vote: z.enum(KID_VOTES) });

/**
 * Allowed birth years for someone under 18 THIS year (in the season time zone, not UTC, so the
 * range doesn't change at 6 pm on Dec 31 in Iowa). A 17-year-old can be born in year - 18 (birthday
 * still to come), hence the extra year (review 2026-11-05). `now` is injectable for tests.
 */
export function birthYearRange(now = new Date()) {
  const y = getSeasonYear(now);
  return { min: y - MAX_KID_AGE_YEARS - 1, max: y };
}

/** "Maya" -> "M." (first letter, upper-cased; works for accented letters). */
export function defaultDisplayName(firstName: string): string {
  const first = [...firstName.trim()][0];
  return first ? `${first.toLocaleUpperCase()}.` : "";
}

/**
 * `keepYear`: the kid's CURRENT birth year when editing: always accepted, so a child who has
 * just turned 18 (or after Jan 1) can still have their display name edited or be deleted.
 */
export function kidSchema(now = new Date(), keepYear?: number) {
  const { min, max } = birthYearRange(now);
  return z
    .object({
      firstName: z.string().trim().min(1, "required").max(40, "tooLong"),
      birthYear: z.coerce
        .number("invalid")
        .int("invalid")
        .refine((y) => y === keepYear || (y >= min && y <= max), "invalidYear"),
      displayName: z.string().trim().max(20, "tooLong"),
      /** Max items on this child's wish list (enforced when wish lists arrive, Phase 6). */
      // Blank / missing → 5 (z.coerce would turn "" into 0: a silent "no items allowed").
      itemCap: z.preprocess((v) => (v === "" || v == null ? undefined : v), z.coerce.number("invalid").int("invalid").min(0, "invalidCap").max(50, "invalidCap").default(5)),
    })
    .transform((v) => ({ ...v, displayName: v.displayName || defaultDisplayName(v.firstName) }));
}
export type KidInput = z.infer<ReturnType<typeof kidSchema>>;
