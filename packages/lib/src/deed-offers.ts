/**
 * Good-deed OFFERS (from a trusted helper) and REQUESTS (from the public) — the pure rules. CLIENT-SAFE (no database,
 * no secrets), so the DB model (@repo/db), the engine (@repo/deeds/offers) and later the forms share ONE copy.
 * Plan: docs/plans/deed-helpers.md (owner 2026-12-09).
 *
 * Why the rules live here and not in the engine: @repo/db cannot import @repo/deeds (deeds depends on db), but the
 * model needs the status list, and the unit tests want the state machine without a database.
 *
 * Life of one offer (every move = compare-and-set on the old status + an audit row, in one transaction):
 *
 *   public request ─► unconfirmed ──(email link)──► pending_parent ──(parent Yes)──► approved ──(deed recorded)──► done
 *   helper offer   ─────────────────────────────►  pending_parent ──(parent No)───► declined
 *   any open status ──(30 days after its day / season close / 48 h without email confirm)──► expired
 *   any open status ──(helper or parent withdraws it, H2+)──► cancelled
 *
 * The four closed statuses never move again; 90 days after closing the row is deleted (purgeAt, privacy).
 */
import { z } from "zod";
import { OBJECT_ID_RE } from "./ids.ts";
import {
  DEED_OFFER_EXPIRY_DAYS,
  DEED_OFFER_MAX_DAYS_AHEAD,
  DEED_OFFER_MAX_KIDS,
  DEED_OFFER_PURGE_DAYS,
  DEED_OFFER_TEXT_MAX,
  DEED_OFFER_WHERE_MAX,
  DEED_REQUEST_CONFIRM_HOURS,
  HELPER_NAME_MAX,
  REQUESTER_NAME_MAX,
  TIP_PRESETS_CENTS,
} from "./limits.ts";
import { toUsE164 } from "./phone.ts";
import { isoDay, parseIsoDay, startOfDayInZone } from "./season.ts";
import { DAY_MS } from "./time.ts";

export const DEED_OFFER_STATUSES = ["unconfirmed", "pending_parent", "approved", "declined", "done", "expired", "cancelled"] as const;
export type DeedOfferStatus = (typeof DEED_OFFER_STATUSES)[number];

/** Where an offer came from: a parent-invited helper, or a stranger holding the child's QR / shared link. */
export const DEED_OFFER_SOURCES = ["helper", "public"] as const;
export type DeedOfferSource = (typeof DEED_OFFER_SOURCES)[number];

/** "When" is a day plus a rough part of it: enough to plan, without a stranger pinning a child to an exact minute. */
export const DEED_OFFER_DAY_PARTS = ["morning", "afternoon", "evening", "any"] as const;
export type DeedOfferDayPart = (typeof DEED_OFFER_DAY_PARTS)[number];

/** invited = link sent, not accepted yet; active = may post; off = the parent switched them off (link dead). */
export const FAMILY_HELPER_STATUSES = ["invited", "active", "off"] as const;
export type FamilyHelperStatus = (typeof FAMILY_HELPER_STATUSES)[number];

/** Statuses that can still change (the expiry job looks only at these). */
export const OPEN_OFFER_STATUSES = ["unconfirmed", "pending_parent", "approved"] as const satisfies readonly DeedOfferStatus[];

/**
 * THE state machine: which status may move to which. The engine's compare-and-set filters encode the same moves;
 * this table is what the unit tests pin, and what a reader checks first.
 */
export const OFFER_MOVES: Readonly<Record<DeedOfferStatus, readonly DeedOfferStatus[]>> = {
  unconfirmed: ["pending_parent", "expired", "cancelled"],
  pending_parent: ["approved", "declined", "expired", "cancelled"],
  approved: ["done", "expired", "cancelled"],
  declined: [],
  done: [],
  expired: [],
  cancelled: [],
};

export const canMoveOffer = (from: DeedOfferStatus, to: DeedOfferStatus): boolean => OFFER_MOVES[from].includes(to);
export const isOpenOfferStatus = (s: string): s is (typeof OPEN_OFFER_STATUSES)[number] => (OPEN_OFFER_STATUSES as readonly string[]).includes(s);

// ── Dates ────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** "YYYY-MM-DD" + n calendar days (pure calendar math in UTC, so no daylight-saving surprises). null if not a day. */
export function addDaysIso(day: string, n: number): string | null {
  const d = parseIsoDay(day);
  if (!d) return null;
  const t = new Date(Date.UTC(d.year, d.month - 1, d.day + n));
  return isoDay({ year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate() });
}

export type WhenProblem = "past" | "tooFar" | "afterClose";

/**
 * Is a proposed day allowed? Today or later (season time zone), at most DEED_OFFER_MAX_DAYS_AHEAD days away, and
 * BEFORE the season's first closed day (no deeds are recorded then, so the offer could never be finished).
 * ISO days compare correctly as strings ("2026-12-09" < "2026-12-10").
 */
export function whenProblem(day: string, today: string, closeDay: string): WhenProblem | null {
  if (day < today) return "past";
  if (day >= closeDay) return "afterClose";
  const last = addDaysIso(today, DEED_OFFER_MAX_DAYS_AHEAD);
  if (last && day > last) return "tooFar";
  return null;
}

/**
 * When an open offer stops: the start of the day DEED_OFFER_EXPIRY_DAYS after the END of its proposed day (so the
 * whole proposed day counts), or the season's close, whichever is first. Stored on the offer at creation so the
 * expiry job is one indexed query.
 */
export function offerExpiresAt(day: string, closeDay: string): Date {
  const after = addDaysIso(day, DEED_OFFER_EXPIRY_DAYS + 1);
  const close = startOfDayInZone(closeDay).getTime();
  return new Date(after ? Math.min(startOfDayInZone(after).getTime(), close) : close);
}

/** Privacy: a closed offer is deleted this long after it closed. */
export const offerPurgeAt = (closedAt: Date): Date => new Date(closedAt.getTime() + DEED_OFFER_PURGE_DAYS * DAY_MS);

/** A public request created before this moment can no longer be confirmed (the confirm link's 48 hours are over). */
export const requestConfirmCutoff = (now: Date): Date => new Date(now.getTime() - DEED_REQUEST_CONFIRM_HOURS * 3_600_000);

// ── Input (Zod). The SERVER parses every form with these; never trust what the browser sends. ───────────────────────

/**
 * Characters a stranger could use to break an email header or to make text read differently from what it is:
 * C0 controls (incl. line breaks), DEL, C1 controls, and the Unicode bidi embedding/override/isolate marks (U+202A-E,
 * U+2066-9). A bidi override can flip "12 Elm St" into something else on the parent's screen (review H1: C1 + bidi were
 * not refused). Emoji and accented letters stay allowed.
 */
// eslint-disable-next-line no-control-regex -- matching control characters is the point of this pattern
export const UNSAFE_TEXT_RE = /[\u0000-\u001F\u007F-\u009F‪-‮⁦-⁩]/u;

/**
 * Plain one-line text: trimmed, 1..max characters, none of UNSAFE_TEXT_RE (no line breaks or invisible marks that could
 * break an email header or hide text from the parent). React escapes it when shown, so HTML is harmless anyway.
 */
const plainText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((s) => !UNSAFE_TEXT_RE.test(s), "control characters");

const objectId = z.string().regex(OBJECT_ID_RE);

/** A catalog deed (by id) or the "Other" text. The engine re-checks that the catalog deed is ACTIVE. */
export const offerDeedSchema = z.union([z.object({ deedTypeId: objectId }).strict(), z.object({ other: plainText(DEED_OFFER_TEXT_MAX) }).strict()]);

export const offerWhenSchema = z
  .object({
    day: z.string().refine((s) => parseIsoDay(s) !== null, "not a day"),
    part: z.enum(DEED_OFFER_DAY_PARTS),
  })
  .strict();

/** Tips are never required (site rule): a suggestion is one of the preset buttons, or nothing. */
export const suggestedTipSchema = z
  .number()
  .int()
  .refine((v) => (TIP_PRESETS_CENTS as readonly number[]).includes(v), "not a preset")
  .optional();

/** What every offer/request describes: the deed, when, where (parent-only), and an optional suggested tip. */
const offerDetails = {
  deed: offerDeedSchema,
  when: offerWhenSchema,
  where: plainText(DEED_OFFER_WHERE_MAX),
  suggestedTipCents: suggestedTipSchema,
};

/** A helper's post: which of the family's kids (the helper's allowed kids; the engine checks), plus the details. */
export const helperOfferInputSchema = z
  .object({
    ...offerDetails,
    // Duplicates removed: "pick the same child twice" must not count as two.
    kidIds: z
      .array(objectId)
      .min(1)
      .max(DEED_OFFER_MAX_KIDS)
      .transform((ids) => [...new Set(ids)]),
  })
  .strict();
export type HelperOfferInput = z.infer<typeof helperOfferInputSchema>;

/**
 * A public request (the child comes from the link, never from the form). The requester's name + email are REQUIRED
 * (the parent contacts them after a Yes; the email must be confirmed first), the phone optional and US only (toUsE164).
 * `agree` = the required tick "The parent will see my name and contact details".
 */
export const publicRequestInputSchema = z
  .object({
    ...offerDetails,
    requester: z
      .object({
        name: plainText(REQUESTER_NAME_MAX),
        email: z.email().max(254).transform((e) => e.toLowerCase()),
        phone: z
          .string()
          .trim()
          .max(25)
          .optional()
          .transform((p, ctx) => {
            if (!p) return undefined;
            const e164 = toUsE164(p);
            if (!e164) {
              ctx.addIssue({ code: "custom", message: "not a US phone number" });
              return z.NEVER;
            }
            return e164;
          }),
      })
      .strict(),
    agree: z.literal(true),
    // H3: the required "I'm 18 or older" tick. A stranger asking a child to do something must be an adult, and our news
    // list is adults only (same rule as the news form). Children never get an email field anywhere in the app.
    adult: z.literal(true),
    // H3: the PRE-TICKED news box (owner 2026-12-09). Never a condition: false/missing still makes the request. Nothing
    // is subscribed until the requester clicks the confirm link we email (that click is the double opt-in).
    news: z.boolean().optional(),
    locale: z.enum(["en", "es"]).optional(),
  })
  .strict();
export type PublicRequestInput = z.infer<typeof publicRequestInputSchema>;

/** The parent's answer on /parent. */
export const offerDecisionSchema = z.enum(["yes", "no"]);
export type OfferDecision = z.infer<typeof offerDecisionSchema>;

// ── Helpers (H2): the parent's invite form and "change children" (Zod; the engine re-checks the children) ──────────

/** The children a helper may post for: 1..MAX_KIDS_PER_FAMILY ids, duplicates removed. "All" = the form ticks every box. */
export const helperKidsSchema = z
  .array(objectId)
  .min(1)
  .max(DEED_OFFER_MAX_KIDS)
  .transform((ids) => [...new Set(ids)]);

/**
 * Names of the `Lock` rows the deed-helper flows take (ensureLock outside the transaction, takeLock first inside).
 * ONE place (H5): erasing a child or a family (@repo/families/erase) must take the SAME locks as the flows that add
 * rows naming that child or family, and families can't import @repo/deeds (deeds already depends on families).
 *  - kidRequests: a public request for this child (create + the confirm click);
 *  - helperOffers: a helper's post, and switching that helper off;
 *  - familyHelpers: inviting / switching back on a family's helpers (the helper cap).
 */
export const DEED_HELPER_LOCKS = {
  kidRequests: (kidId: string) => `kid-requests:${kidId}`,
  helperOffers: (helperId: string) => `helper-offers:${helperId}`,
  familyHelpers: (familyId: string) => `family-helpers:${familyId}`,
} as const;

/**
 * H5 security sweep: text that looks like a web or email address ("evil.com", "www.", "http://", "a@b"). The helper's
 * name is the ONE typed value that goes into the invite email ("Hello {helperName}!"), and that email goes to an
 * address the parent typed. Escaping stops HTML, but mail apps still turn "bit.ly/x" into a clickable link, so a
 * paying account could use our sender to deliver a phishing link. A person's name never needs one, so it is refused.
 *
 * H5 review fix: NOT a list of link endings. Mail apps link ANY real ending (.de, .shop, .store, .click, ...), so the
 * rule is "a letter/digit, a dot, then 2+ letters" (a domain's last dot always looks like that). Names still pass
 * because a person's dot is followed by a space or by one initial: "J. Smith", "Dr. Li", "St. Mary's", "Coach J.R.".
 * Use looksLinkLike (below), which NFKC-normalises first so fullwidth look-alikes ("gift\uFF0Ecom", "\uFF48\uFF54\uFF54\uFF50\uFF1A\uFF0F\uFF0F")
 * become the plain characters; "\u3002" (U+3002) survives NFKC, so it is listed as a dot on purpose.
 */
export const LINK_LIKE_RE = /(?:[a-z][a-z0-9+.-]*:\/\/|www\.|@|[\p{L}\p{N}-][.\u3002]\p{L}{2,})/iu;

/** True when `s` (after NFKC) looks like a web or email address. The ONE check for names that go into emails. */
export const looksLinkLike = (s: string): boolean => LINK_LIKE_RE.test(s.normalize("NFKC"));

/**
 * The parent's "Invite a helper" form. `email` is OPTIONAL: "Invite by text" makes the invite with no email and the
 * parent sends the link from their OWN phone (the helper types their email on the accept page). `displayName` is the
 * only free text that ever goes into the invite email (escaped there, like every value; no link-like text: looksLinkLike).
 */
export const helperInviteInputSchema = z
  .object({
    displayName: plainText(HELPER_NAME_MAX).refine((s) => !looksLinkLike(s), "no web or email addresses in a name"),
    email: z
      .union([z.literal(""), z.email().max(254)])
      .optional()
      .transform((e) => (e ? e.toLowerCase() : undefined)),
    kidIds: helperKidsSchema,
  })
  .strict();
export type HelperInviteInput = z.infer<typeof helperInviteInputSchema>;

/** The helper's own email on the accept page (text invites only; an emailed invite already proved its address). */
export const helperEmailSchema = z.email().max(254).transform((e) => e.toLowerCase());

// ── H4: sharing + the suggested tip on the deed page ────────────────────────────────────────────────────────────────

/**
 * May strangers ask this child for a good deed (the /k/ "Ask for a good deed" form + the kid page's Share button)?
 * Kid.publicAsks defaults to true (owner 2026-12-09: sharing ON by default); a child saved BEFORE the field existed has
 * no value at all, and that also counts as ON. Only an explicit `false` (the parent switched it off) means off.
 * ONE rule for the page, the engine (createPublicRequest + the confirm click) and the kid page.
 */
export const publicAsksOn = (kid: { publicAsks?: boolean | null } | null | undefined): boolean => Boolean(kid) && kid!.publicAsks !== false;

/**
 * The tip to pre-select on a deed page that came from an offer: the offer's suggestion ONLY if it is still one of the
 * preset buttons (the presets may change between the offer and the thank-you; an unknown value would select nothing).
 * undefined = no suggestion (the page keeps its usual first preset). Tips stay optional either way.
 */
export function suggestedPreset(cents: unknown): number | undefined {
  return typeof cents === "number" && (TIP_PRESETS_CENTS as readonly number[]).includes(cents) ? cents : undefined;
}
