/**
 * WHAT A GIFT NEEDS, in one place (owner 2026-12-25, docs/plans/soft-prices.md "B. Gift wrapping fee").
 *
 *   needed cents  = price part + wrapping part
 *   price part    = the store's price (partner gift, fixed when added) or the soft price (Elf Shop gift, follows the
 *                   retailer until the gift is fully funded)
 *   wrapping part = the admin's fee (PlatformSettings.giftWrapCents) when the FAMILY has wrapping on, else 0.
 *                   A parent's SURPRISE gift is always wrapped and always carries the fee, whatever the family's
 *                   switch says (owner 2026-12-25); a fee of 0 (wrapping not offered) still means no fee.
 *   needed Magic  = itemPriceCentsToCentipoints(needed cents): the SAME server conversion as every price
 *
 * Teaching notes:
 * - Why one module: three places must agree to the cent (the add, the allocation engine that re-syncs unfinished
 *   gifts, and the pages that show the amount). If each did its own sum, a rounding or a forgotten "+ wrap" in one of
 *   them would show a family one number and charge another.
 * - The two parts are stored SEPARATELY on the gift row (priceCents, wrapCents) because they belong to different
 *   people: the price part pays the store or the retailer; the wrapping part is Spirit of Santa's own service fee.
 *   Store payouts and the "most we pay the retailer" are computed from the price part only (pricePartCents).
 * - SERVER-ONLY like points.ts: amounts are never computed in the browser.
 */
import "server-only";
import { GIFT_WRAP_DEFAULT_CENTS, GIFT_WRAP_MAX_CENTS } from "./limits.ts";
import { assertNonNegativeInt, itemPriceCentsToCentipoints } from "./points.ts";

/**
 * The admin's wrapping fee as stored → the fee in force. Never set = the default ($3.00). 0 = wrapping is not
 * offered. A stored value that is not a whole number of cents inside the bounds (a hand edit) = the default too: a
 * broken setting must never charge families an unchecked amount.
 */
export function giftWrapSetting(raw: number | null | undefined): number {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 && raw <= GIFT_WRAP_MAX_CENTS ? raw : GIFT_WRAP_DEFAULT_CENTS;
}

/**
 * Is wrapping on for this family? The switch is per FAMILY and defaults to ON (owner): a family that never touched it
 * (no stored value, every family from before the feature) has it on. Only an explicit `false` is off.
 */
export const familyWrapOn = (stored: boolean | null | undefined): boolean => stored !== false;

/**
 * Is THIS gift wrapped for a fee? The one rule (owner 2026-12-25):
 *  - wrapping not offered (fee 0): never;
 *  - a parent's SURPRISE: always. A surprise only works wrapped (the child must not see what it is), so the family's
 *    switch does not apply to it;
 *  - every other gift: the family's switch (default on).
 */
export function giftIsWrapped(familyGiftWrap: boolean | null | undefined, settingCents: number, surprise: boolean | null | undefined = false): boolean {
  assertNonNegativeInt(settingCents, "settingCents");
  return settingCents > 0 && (surprise === true || familyWrapOn(familyGiftWrap));
}

/** The wrapping part of ONE gift right now, in cents: the fee when the gift is wrapped (giftIsWrapped), else 0. */
export function wrapCentsFor(familyGiftWrap: boolean | null | undefined, settingCents: number, surprise: boolean | null | undefined = false): number {
  return giftIsWrapped(familyGiftWrap, settingCents, surprise) ? settingCents : 0;
}

/**
 * Does the WAREHOUSE wrap this gift (lists and labels)? The snapshot taken at full funding (row.wrap), and a surprise
 * ALWAYS: also one that was funded before the "surprises always carry the fee" rule, or whose amount could not rise
 * any more because the season was frozen. Teaching note: the label follows what the child must experience (a surprise
 * arrives wrapped), not whether the fee was collected; the fee side is the stored wrapCents.
 */
export function giftReadsWrap(row: { wrap?: boolean | null; surprise?: boolean | null }): boolean {
  return row.wrap === true || row.surprise === true;
}

/** price part + wrapping part, in cents. */
export function neededCents(priceCents: number, wrapCents: number): number {
  return assertNonNegativeInt(priceCents, "priceCents") + assertNonNegativeInt(wrapCents, "wrapCents");
}

/** What the gift needs in Christmas Magic (centipoints): the one conversion, applied to the composed amount. */
export function neededCentipoints(priceCents: number, wrapCents: number): number {
  return itemPriceCentsToCentipoints(neededCents(priceCents, wrapCents));
}

/**
 * The PRICE part of a gift row (what a store payout or a retailer purchase is measured against; never the wrapping
 * fee). Rows from before these fields existed stored only the cost and had no wrapping: 1 cent = 1 centipoint.
 * Never negative (bad data must not turn into a negative payout).
 */
export function pricePartCents(row: { priceCents?: number | null; costCentipoints: number; wrapCents?: number | null }): number {
  return Math.max(0, row.priceCents ?? row.costCentipoints - (row.wrapCents ?? 0));
}

/**
 * THE FROZEN RULE (review 2026-12-26), as one pure decision the engine asks for every unfinished gift:
 * may the amount this gift needs change from `currentCentipoints` to `computedCentipoints` right now?
 *  - season OPEN: always (the amount follows the price and the wrapping choice, up or down);
 *  - season FROZEN (from Dec 1): only when it does not go UP. From the freeze on, parents pay the missing amount the
 *    pay-up page shows; a rise underneath such a payment (a retailer's price, an admin's decision, a wrapping switch
 *    or fee) would leave a PAID gift a little short, and it would drop off with the unfinished ones.
 * The same amount with other parts (price down, wrapping up by exactly as much) is allowed: nobody pays more.
 */
/**
 * The parts a not-yet-funded gift is synced to (review 2, 2026-12-26: the frozen rule PER PART).
 *  - season open: the computed parts, as they are;
 *  - December freeze: each part may only come DOWN: min(stored, computed) for the price part and for the wrapping
 *    part. Why per part and not on the total: with "skip the row when the total would rise", a price DROP was lost
 *    whenever a wrapping rise was waiting on the same row (price 25 → 23, wrapping 0 → 3: total 26 > 25, row skipped,
 *    the family kept needing 25). Per part the family gets the drop (23) and the wrapping rise simply does not apply.
 * `wrapKept` = the wrapping part stayed as stored although the computed one is higher: the caller keeps the row's
 * stored wrap flag and "synced with fee" mark too, so the row is brought in step in the next open season.
 * The total can therefore never rise while frozen (amountMayChange stays true for every result of this function).
 */
export function syncedParts(
  stored: { priceCents: number; wrapCents: number },
  computed: { priceCents: number; wrapCents: number },
  frozen: boolean,
): { priceCents: number; wrapCents: number; wrapKept: boolean } {
  for (const [v, name] of [[stored.priceCents, "stored.priceCents"], [stored.wrapCents, "stored.wrapCents"], [computed.priceCents, "computed.priceCents"], [computed.wrapCents, "computed.wrapCents"]] as const) assertNonNegativeInt(v, name);
  if (!frozen) return { ...computed, wrapKept: false };
  return { priceCents: Math.min(stored.priceCents, computed.priceCents), wrapCents: Math.min(stored.wrapCents, computed.wrapCents), wrapKept: computed.wrapCents > stored.wrapCents };
}

export function amountMayChange(currentCentipoints: number, computedCentipoints: number, frozen: boolean): boolean {
  assertNonNegativeInt(currentCentipoints, "currentCentipoints");
  assertNonNegativeInt(computedCentipoints, "computedCentipoints");
  return !frozen || computedCentipoints <= currentCentipoints;
}
