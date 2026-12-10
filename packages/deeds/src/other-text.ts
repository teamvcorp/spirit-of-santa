/**
 * THE "Other" deed text rule, in its own tiny module (no Stripe/DB imports) so both the public QR page (public.ts) and
 * the admin spot-check (moderation.ts) use the SAME function without the admin loading the payment code.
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
