/**
 * Regular-expression helpers. CLIENT-SAFE (no imports).
 * WHY: admin search boxes turn typed text into a MongoDB $regex. Typed text must only ever match itself (never act as
 * a pattern: "a.*" or "(a+)+$" would widen the search or make the database slow), so every search escapes it here.
 * Single source: used by the admin user search (@repo/auth/admin-users) and the nickname search (@repo/deeds/moderation).
 */

/** Escape a string so a RegExp / $regex matches it literally. */
export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
