/**
 * Elf Shop SOFT PRICES: the pure money rules (docs/plans/soft-prices.md, owner 2026-12-25). CLIENT-SAFE (no secrets,
 * no database), but every figure that matters is computed on the SERVER with these same functions.
 *
 * The idea in one paragraph. Spirit of Santa buys Elf Shop gifts itself at a big retailer, so the price a child saves
 * for must COVER what we will pay. A retailer's price moves, so ours is "soft": an Elf Shop item holds several retailer
 * OFFERS (the same product at Amazon, Walmart, ...), each re-read from time to time, and our price is always
 *
 *     the HIGHEST validated offer (retail + tax/shipping) + the admin-set buffer.
 *
 * Why the HIGHEST, not the cheapest? Margin protection (owner: "we don't have enough margin to pay around"). On buying
 * day the cheap offer may be gone; pricing on the dearest validated one means whichever retailer we end up using is
 * covered. Only a fully funded gift stops following: a promise made is kept.
 *
 * Nothing here trusts a browser: offers come from the database, readings from our own page check, the buffer from
 * PlatformSettings. All amounts are whole cents (integers), all percentages basis points (1% = 100 bps).
 */
import { FAVORITE_FLAG_REASONS, isRetailerId, productKey, productUrlRetailer, type FavoriteFlagReason, type RecheckReading, type RetailerId } from "./photo-gifts.ts";

/**
 * What the last look at ONE offer found.
 *  ok            the page is this product, in stock, sold by the retailer itself, with a readable price
 *  out_of_stock  the retailer can't sell it now
 *  third_party   a marketplace seller, or we could not tell who sells it (fail closed: counterfeits, odd prices)
 *  wrong_product the page is no longer this product
 *  no_price      no price could be read
 *  fetch_failed  the page could not be read at all
 *  unchecked     an old item whose price parts we don't know (never validated in this shape)
 */
export const OFFER_VERDICTS = ["ok", "out_of_stock", "third_party", "wrong_product", "no_price", "fetch_failed", "unchecked"] as const;
export type OfferVerdict = (typeof OFFER_VERDICTS)[number];

/** Why an offer does not count toward the price: a verdict that is not "ok", or one of these two. */
export type OfferIgnoredReason = Exclude<OfferVerdict, "ok"> | "not_allowed" | "stale";

/** One retailer offer, as the rules need it (Item.offers[] has a few more fields). */
export type SoftOffer = {
  retailer: string;
  url: string;
  /** The retailer's own price at the last read (cents). null = unknown. */
  listPriceCents: number | null;
  /** Admin-typed tax + shipping for this retailer (cents). A page read never changes it. */
  taxShipCents: number;
  checkedAt: Date | string | null;
  verdict: OfferVerdict;
};

const isCents = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

/**
 * Is this offer VALIDATED (rule 3)? All of: an allow-listed retailer's own product link, a verdict of "ok", a real
 * price, and a read no older than `maxAgeMs` (omit it for a human check: the admin is looking at the page right now).
 * Returns what the offer costs us (retail + tax/shipping) or the reason it is ignored.
 */
export function validateOffer(o: SoftOffer, opts: { now: Date; maxAgeMs?: number }): { valid: true; baseCents: number } | { valid: false; reason: OfferIgnoredReason } {
  // The allow-list is re-checked HERE, on stored data too: a hand-edited row can never price an item.
  if (productUrlRetailer(o.url) === null || productUrlRetailer(o.url) !== o.retailer) return { valid: false, reason: "not_allowed" };
  if (o.verdict !== "ok") return { valid: false, reason: o.verdict };
  if (!isCents(o.listPriceCents) || o.listPriceCents < 1 || !isCents(o.taxShipCents)) return { valid: false, reason: "no_price" };
  if (opts.maxAgeMs !== undefined) {
    const at = o.checkedAt ? new Date(o.checkedAt).getTime() : NaN;
    if (!Number.isFinite(at) || opts.now.getTime() - at > opts.maxAgeMs) return { valid: false, reason: "stale" };
  }
  return { valid: true, baseCents: o.listPriceCents + o.taxShipCents };
}

/** The admin-set buffer (PlatformSettings): a percentage with a floor in cents, so a $3 toy still carries a real cushion. */
export type PriceBuffer = { bps: number; minCents: number };

/**
 * base + buffer, in whole cents: buffer = the LARGER of ceil(base × bps) and minCents. Rounded UP (never short by a
 * fraction of a cent). e.g. base 10799, 10% → 1079.9 → 1080 → 11879; base 300, 10%, min 100 → 30 < 100 → 400.
 */
export function bufferedPriceCents(baseCents: number, buffer: PriceBuffer): number {
  for (const n of [baseCents, buffer.bps, buffer.minCents]) if (!isCents(n)) throw new RangeError("whole, non-negative numbers only");
  const pct = Math.floor((baseCents * buffer.bps + 9_999) / 10_000);
  return baseCents + Math.max(pct, buffer.minCents);
}

export type SoftPriceResult =
  | { ok: true; priceCents: number; baseCents: number; /** Index (in `offers`) of the offer that set the price. */ winner: number; ignored: { index: number; reason: OfferIgnoredReason }[] }
  | { ok: false; ignored: { index: number; reason: OfferIgnoredReason }[] };

/**
 * THE price function (rule 2): the highest validated offer + the buffer. No validated offer → { ok: false } (the item
 * is hidden for the admin, rule 3). `ignored` lists every offer that did not count and why (shown to the admin).
 * A tie keeps the FIRST offer (stable: the admin's own order).
 */
export function softPrice(offers: readonly SoftOffer[], opts: { buffer: PriceBuffer; now: Date; maxAgeMs?: number }): SoftPriceResult {
  const ignored: { index: number; reason: OfferIgnoredReason }[] = [];
  let winner = -1;
  let best = -1;
  offers.forEach((o, index) => {
    const v = validateOffer(o, opts);
    if (!v.valid) ignored.push({ index, reason: v.reason });
    else if (v.baseCents > best) {
      best = v.baseCents;
      winner = index;
    }
  });
  if (winner < 0) return { ok: false, ignored };
  return { ok: true, priceCents: bufferedPriceCents(best, opts.buffer), baseCents: best, winner, ignored };
}

export type SoftMove = { kind: "same" | "within" | "beyond"; direction: "up" | "down" | "none" };

/**
 * How far is `proposedCents` from the last ADMIN-confirmed price (rule 4)? "within" = at most `limitBps` away (the
 * limit itself is allowed), in either direction. Measured from the ADMIN-confirmed price on purpose, never from the
 * current one: ten automatic +15% steps in a row would otherwise walk a price anywhere. Integer maths (no float %).
 */
export function softMove(confirmedCents: number, proposedCents: number, limitBps: number): SoftMove {
  for (const n of [confirmedCents, proposedCents, limitBps]) if (!isCents(n)) throw new RangeError("whole, non-negative numbers only");
  if (confirmedCents < 1) throw new RangeError("a confirmed price is at least one cent");
  if (proposedCents === confirmedCents) return { kind: "same", direction: "none" };
  const diff = Math.abs(proposedCents - confirmedCents);
  return { kind: diff * 10_000 <= confirmedCents * limitBps ? "within" : "beyond", direction: proposedCents > confirmedCents ? "up" : "down" };
}

/** What one page read says about its offer (rule 3). Fail closed: "can't tell who sells it" is not a validated offer. */
export function verdictFromReading(r: RecheckReading): OfferVerdict {
  if (r.kind === "failed") return "fetch_failed";
  if (!r.samePage) return "wrong_product";
  if (r.firstParty !== true) return "third_party";
  if (r.inStock === false) return "out_of_stock";
  if (r.priceCents === null) return "no_price";
  return "ok";
}

/** Why an item is hidden for the admin's review (ONE list, in @repo/lib/photo-gifts, shared with the Item model). */
export const SOFT_FLAG_REASONS = FAVORITE_FLAG_REASONS;
export type SoftFlagReason = FavoriteFlagReason;

export type CheckOutcome =
  /** Every offer failed to load, for the first time(s): nothing changes, tried again at the next run. */
  | { kind: "retry" }
  /** The price is (still) good: store it. moved says whether it changed. */
  | { kind: "price"; priceCents: number; moved: "same" | "up" | "down" }
  /** Hide + flag for the admin. price_jump carries the price we would have set (the old price STAYS, rule 4). */
  | { kind: "flag"; reason: SoftFlagReason; pendingCents?: number };

/**
 * What ONE finished check does to an item (rules 3, 4 and the season edge). Pure, so every branch is unit-tested.
 *  - no validated offer: only page-load failures and fewer than `maxFails` in a row → retry; otherwise flag (the one
 *    shared reason when all offers failed the same way, else "no_valid_offer");
 *  - a validated price within `limitBps` of the ADMIN-confirmed price → it becomes the price (up or down);
 *  - further away → flag "price_jump", the old price stays until an admin accepts;
 *  - `allowUp: false` (the season is FROZEN: giving is closed, parents are paying to complete gifts) → ANY rise is
 *    flagged instead of applied. The admin's answer then only counts for gifts added later: an existing unfinished
 *    gift never needs more once the season is frozen (the engine's frozen rule).
 *  - A PAGE THAT DID NOT LOAD is not a verdict (review 2026-12-26). The price is the HIGHEST valid offer, so if the
 *    dearest retailer's page fails once, the cheaper ones alone would LOWER the price and gifts would be secured too
 *    cheap. So: while any offer is only "could not be loaded", the price never moves DOWN in that check (`currentCents`
 *    = the item's price now). It counts as a failed try (retry, then flag "fetch_failed" for a person after
 *    `maxFails`). Only a definitive reading (gone, out of stock, another seller, another product) takes an offer out
 *    of the maximum. A rise or the same price is still applied: that direction is the safe one.
 */
export function checkOutcome(input: { confirmedCents: number; result: SoftPriceResult; failsBefore: number; maxFails: number; limitBps: number; allowUp: boolean; /** The item's price right now. Left out = no "never down on a failed page" rule (old callers, tests of the other rules). */ currentCents?: number }): CheckOutcome {
  const { result } = input;
  const retryOrFlag = (): CheckOutcome => (input.failsBefore + 1 >= input.maxFails ? { kind: "flag", reason: "fetch_failed" } : { kind: "retry" });
  if (!result.ok) {
    const reasons = [...new Set(result.ignored.map((i) => i.reason))];
    const onlyLoadFailures = reasons.length > 0 && reasons.every((r) => r === "fetch_failed");
    if (onlyLoadFailures) return retryOrFlag();
    return { kind: "flag", reason: reasons.length === 1 && reasons[0] === "out_of_stock" ? "out_of_stock" : "no_valid_offer" };
  }
  if (input.currentCents !== undefined && result.priceCents < input.currentCents && result.ignored.some((i) => i.reason === "fetch_failed")) return retryOrFlag();
  const move = softMove(input.confirmedCents, result.priceCents, input.limitBps);
  if (move.kind === "same") return { kind: "price", priceCents: result.priceCents, moved: "same" };
  // A price that already rose earlier and is simply unchanged is not a new rise: measure "up" from the price now.
  const rises = result.priceCents > Math.max(input.confirmedCents, input.currentCents ?? 0);
  if (move.kind === "beyond" || (rises && !input.allowUp)) return { kind: "flag", reason: "price_jump", pendingCents: result.priceCents };
  return { kind: "price", priceCents: result.priceCents, moved: move.direction === "up" ? "up" : "down" };
}

/** One stored offer (Item.offers[]): the rule fields + its identity (`key` = productKey(url)) and admin information. */
export type OfferRow = SoftOffer & { retailer: RetailerId; key: string; lastSeenCents?: number | null; addedBy?: unknown };

/** The parts of an Item the offer reader needs (new shape and old shape). */
export type OfferSource = {
  retailer?: string | null;
  productUrl?: string | null;
  productKey?: string | null;
  favorite?: { checkedAt?: Date | string | null; listPriceCents?: number | null; taxShipCents?: number | null } | null;
  offers?: { retailer: string; url: string; key: string; listPriceCents?: number | null; taxShipCents?: number | null; checkedAt?: Date | string | null; verdict: string; lastSeenCents?: number | null; addedBy?: unknown }[] | null;
};

/**
 * The offers of a house item, WITHOUT any database read. New items store them (Item.offers). An OLD item (made before
 * soft prices) has ONE link and ONE price and is read as one offer, so it keeps working with no data script: a public
 * listing kept its admin-typed retail + tax/shipping in `favorite`. When those parts are unknown (an old PRIVATE photo
 * gift keeps them on its request: @repo/families/soft-price itemOffers looks there) the offer is "unchecked": it
 * cannot be validated, because we would not know the tax/shipping part. Fail closed, never a guessed price.
 */
export function offersOfItem(it: OfferSource): OfferRow[] {
  if (it.offers && it.offers.length > 0) {
    return it.offers.flatMap((o) =>
      isRetailerId(o.retailer) && (OFFER_VERDICTS as readonly string[]).includes(o.verdict)
        ? [{ retailer: o.retailer, url: o.url, key: o.key, listPriceCents: o.listPriceCents ?? null, taxShipCents: o.taxShipCents ?? 0, checkedAt: o.checkedAt ?? null, verdict: o.verdict as OfferVerdict, lastSeenCents: o.lastSeenCents ?? null, ...(o.addedBy ? { addedBy: o.addedBy } : {}) }]
        : [],
    );
  }
  if (!isRetailerId(it.retailer) || !it.productUrl) return [];
  const key = it.productKey ?? productKey(it.productUrl);
  if (!key) return [];
  const list = it.favorite?.listPriceCents ?? null;
  return [{ retailer: it.retailer, url: it.productUrl, key, listPriceCents: list, taxShipCents: it.favorite?.taxShipCents ?? 0, checkedAt: it.favorite?.checkedAt ?? null, verdict: list === null ? "unchecked" : "ok", lastSeenCents: null }];
}

/**
 * DECEMBER FREEZE only (review 2, M2): a covered Elf Shop gift is secured without waiting for a FRESH price check
 * (the frozen rule: a check could only raise the amount, and that is ruled out). But "no fresh check needed" is all
 * the freeze waives. What kind of securing is right depends on the item:
 *  - "reserve": the item is still sold by us (shown, or only waiting for an admin's look at a price_jump / a page
 *    that would not load): take one from stock as always.
 *  - "substitute": the item is gone or can't be bought as it is (deleted, archived, hidden by an admin, or flagged
 *    out_of_stock / no_valid_offer / over_price, or anything we don't recognise): the gift is still secured (the
 *    family paid for it), but marked "needs a substitute" and NO stock is taken, so a person decides.
 * `hiddenAt` = an admin hid it (moderation); a flag hides a public listing WITHOUT that date.
 */
export function frozenLockKind(it: { status: string; hiddenAt?: Date | string | null; soft?: { flagReason?: string | null } | null; favorite?: { flagReason?: string | null } | null } | null | undefined): "reserve" | "substitute" {
  if (!it) return "substitute";
  const flag = it.soft?.flagReason ?? it.favorite?.flagReason ?? null;
  if (flag === "price_jump" || flag === "fetch_failed") return it.status === "active" || (it.status === "hidden" && !it.hiddenAt) ? "reserve" : "substitute";
  return !flag && it.status === "active" ? "reserve" : "substitute";
}

/** Is the item's last full check recent enough to lock a gift on (rule 7)? A missing date is never fresh. */
export function isCheckFresh(checkedAt: Date | string | null | undefined, now: Date, freshMs: number): boolean {
  if (!checkedAt) return false;
  const at = new Date(checkedAt).getTime();
  return Number.isFinite(at) && now.getTime() - at <= freshMs;
}
