/**
 * Gift reference codes (owner 2026-12-15, docs/plans/warehouse-labels.md). Client-safe, pure: the ONE place that
 * knows what a ref looks like. The number itself is handed out server-side by @repo/wishlists/gift-ref
 * (nextGiftRef: atomic per-Christmas counter, inside the "fully funded" transaction).
 *
 * WHY numbered refs: the old ref was the last 6 hex characters of the gift's database id. Ids are made on many
 * servers, so two gifts could share those 6 characters (about 3% at 1,000 gifts, roughly a coin flip at 5,000) and
 * two boxes could be swapped in the warehouse. A counter can never repeat.
 *
 *   "26-0042"  = Christmas 2026, the 42nd gift that became fully funded. Padded to 4 digits, grows past 9999
 *                ("26-12345"). The retailer order note is retailerOrderNote(ref) = "SoS-26-0042" (@repo/lib/photo-gifts).
 *   "A1B2C3"   = an OLDER gift without a stored ref (legacyOrderRef): kept so labels already printed still match.
 *
 * Privacy: a ref says nothing about the child or family (just the year and a running number).
 */

/** A stored numbered ref: 2-digit year, dash, at least 4 digits. The DB field validates with this too. */
export const GIFT_REF_RE = /^\d{2}-\d{4,}$/;

/** Counter document id for one Christmas (one sequence per season year, starting at 1). */
export const giftRefCounterKey = (seasonYear: number) => `giftRef:${seasonYear}`;

/** "26-0042" from season 2026 + number 42. Throws on nonsense (a bug, never user input). */
export function formatGiftRef(seasonYear: number, seq: number): string {
  if (!Number.isSafeInteger(seasonYear) || seasonYear < 2000 || seasonYear > 2999) throw new RangeError("gift ref: bad season year");
  if (!Number.isSafeInteger(seq) || seq < 1) throw new RangeError("gift ref: bad number");
  return `${String(seasonYear % 100).padStart(2, "0")}-${String(seq).padStart(4, "0")}`;
}

/** The OLD ref: last 6 hex of the id, upper case. Only for gifts funded before numbered refs existed. */
export const legacyOrderRef = (id: string) => id.slice(-6).toUpperCase();

/**
 * THE ref to show anywhere (store lists + emails, admin fulfilment, sort labels, retailer note): the stored
 * numbered ref, or the old code for older gifts. Never compute a ref any other way.
 */
export function giftRef(w: { _id: unknown; ref?: string | null }): string {
  return w.ref && GIFT_REF_RE.test(w.ref) ? w.ref : legacyOrderRef(String(w._id));
}

/**
 * Sort order for refs: numbered refs by year then number (so "26-10000" comes AFTER "26-9999", which plain text
 * sorting gets wrong), then old 6-hex codes in text order after them.
 */
export function compareGiftRefs(a: string, b: string): number {
  const pa = GIFT_REF_RE.test(a) ? a.split("-").map(Number) : null;
  const pb = GIFT_REF_RE.test(b) ? b.split("-").map(Number) : null;
  if (pa && pb) return pa[0]! - pb[0]! || pa[1]! - pb[1]!;
  if (pa) return -1;
  if (pb) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}
