/**
 * What a community gift (/donate) is FOR: its designation (owner 2026-12-12). CLIENT-SAFE, pure, unit-tested
 * (packages/lib/test/donations.test.ts).
 *
 *  - "general" = "Give Christmas Magic to the whole program": an UNRESTRICTED gift. Spirit of Santa decides how to use
 *    it (children's gifts or running the program). It is NOT held for the Dec 1 split, no platform fee is taken (it
 *    is all Spirit of Santa's money already), and its Payment gets fulfilment "general" so the split, season end and
 *    pay-up wait (cleanHeldDonations: fulfilment "held" only) never see it.
 *  - "zip" = "Give Christmas Magic to kids near me": RESTRICTED to children registered in that exact ZIP code. Held
 *    in that ZIP's pool, shared equally at its pool year's freeze date after the fee (unchanged).
 *  - "allKids" = shared equally among ALL registered children. Only two kinds of gift are this:
 *      · a store's gift through its founding-partner gift link with no ZIP (owner: store gifts go to kids, as before);
 *      · LEGACY gifts made before 2026-12-12 with no ZIP (no designation stored): they were given under the promise
 *        "shared equally among all children" and keep it.
 *
 * Teaching note: the browser only says "whole program" or "near me" (+ ZIP). The designation is decided HERE, on the
 * server, from that choice and from whether a store gift link was used, then written into Stripe metadata by our
 * server; the webhook re-derives it the same way and holds any mismatch for an admin (never trusts the label alone).
 */
export const DONATION_DESIGNATIONS = ["general", "zip", "allKids"] as const;
export type DonationDesignation = (typeof DONATION_DESIGNATIONS)[number];

/** THE rule at checkout time: a ZIP → "zip"; no ZIP → a store's gift stays "allKids", a public gift is "general". */
export function designationFor(zip: string | null, storeGift: boolean): DonationDesignation {
  return zip ? "zip" : storeGift ? "allKids" : "general";
}

/**
 * Webhook side: the designation to record, and a problem if the metadata doesn't add up.
 *  - No designation and no pool label (sos_pool) = a checkout opened before 2026-12-12: legacy "zip" or "allKids".
 *  - A pool label WITHOUT a designation can't come from our current code (both were added together): problem.
 *  - Otherwise it must equal designationFor(zip, storeGift).
 */
export function checkDesignation(m: { designation?: DonationDesignation; zip?: string | null; storeGift: boolean; hasPoolLabel: boolean }): {
  designation: DonationDesignation;
  problem: "designation_missing" | "designation_mismatch" | null;
} {
  const expected = designationFor(m.zip ?? null, m.storeGift);
  if (!m.designation) {
    const legacy: DonationDesignation = m.zip ? "zip" : "allKids";
    return { designation: legacy, problem: m.hasPoolLabel ? "designation_missing" : null };
  }
  return { designation: m.designation, problem: m.designation === expected ? null : "designation_mismatch" };
}

/**
 * THE moment a gift was made, for its receipt date, receipt-number year and acknowledgment check (review 2026-12-12,
 * M2): Payment.paidAt (Stripe's PaymentIntent.created = when the donor paid). Older rows have no paidAt: then the
 * webhook processing time (succeededAt), then the row's creation. Never "now" unless the row has no date at all.
 */
export function giftMoment(p: { paidAt?: Date | null; succeededAt?: Date | null; createdAt?: Date | null }, fallback: Date = new Date()): Date {
  return p.paidAt ?? p.succeededAt ?? p.createdAt ?? fallback;
}

/**
 * /donate teaser (owner 2026-12-25): how many families the pool's gifts are enough for at `perFamilyCents` each, and
 * how far along the NEXT family is (for the progress bar). Pure, whole cents; bad input counts as nothing given.
 * `percent` is 0-99: a full bar never shows, because a completed family rolls over into `families`.
 */
export function familiesSupported(totalCents: number, perFamilyCents: number): { families: number; towardNextCents: number; toGoCents: number; percent: number } {
  const per = Number.isSafeInteger(perFamilyCents) && perFamilyCents > 0 ? perFamilyCents : 1;
  const total = Number.isSafeInteger(totalCents) && totalCents > 0 ? totalCents : 0;
  const towardNextCents = total % per;
  return { families: Math.floor(total / per), towardNextCents, toGoCents: per - towardNextCents, percent: Math.floor((towardNextCents * 100) / per) };
}
