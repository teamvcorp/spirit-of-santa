/**
 * Parent "pay-up" checkout (Phase 6 slice 4): pay the MISSING amount of one unfinished gift during
 * the pay-up window (payUpWindow: PAY_UP_DAYS after the Dec 1 share-out landed). SERVER-ONLY. Callers: signed-in parent
 * with the PIN unlocked. Built like bonus.ts (same Stripe embedded checkout + return-page check).
 *
 *  - The browser only names the gift; the AMOUNT is computed here from the database (missing
 *    points × $1.50, rounded up, ≥ Stripe's $0.50 minimum), never sent by the browser.
 *  - The webhook re-checks the gift belongs to that kid + family, credits "earn_payup" and fills
 *    THAT gift first. If tips finished it meanwhile, the money still becomes the kid's points.
 *  - Checkout expires at min(window close, 23.5 h). Stripe only sees "Spirit of Santa gift
 *    pay-up": no child's or item's name leaves our system.
 *  - NO DELAYED PAYMENT METHODS (bank debits, vouchers, customer balance): they settle days later,
 *    possibly after the close when the gift has already dropped off (review 2026-11-06). Stripe SDK
 *    v23 has no payment_method_types on Checkout, so we EXCLUDE them (docs/vendor/stripe.md). A late
 *    payment is still credited and flagged for an admin by the webhook (second safety net).
 *  - 20 checkout starts per 15 min per parent. The (global) windows are checked BEFORE the counter. Since
 *    surprises (below), giving is open most of the year, so outside December the counter and the gift lookup run
 *    before a NON-surprise is refused; the interface never offers that button, so only a hand-made request pays
 *    that cost (and it's rate-limited).
 *  - SURPRISE gifts (owner 2026-11-08: "fund it now"): a parent may also pay one off WHILE THE SEASON IS OPEN
 *    (giftWindow, until the freeze date), same $1.50 per point and same webhook. Only surprises: a child's own
 *    wishes are still paid up only in the December window. The webhook fills THAT gift first, so paying it
 *    off guarantees it (fully funded = secured).
 *  - THE AMOUNT IS THE STORED ONE, BROUGHT UP TO DATE FIRST (review 2026-12-26). Before the amount is computed the
 *    child's list is settled (engine settleKid) for EVERY kind of gift: a wrapping change or a lower price is applied,
 *    and a gift that needs nothing more is secured right there. Then the row is read again and charged.
 *    There is NO page read here any more (the earlier "check the price first" step is gone). Why that is safe:
 *      · December pay-up happens while the season is FROZEN, and from the freeze on the amount an existing gift needs
 *        never goes up (the engine's frozen rule). So what the parent pays is what completes the gift, however long
 *        the Checkout page stays open, whatever a price check or an admin does meanwhile, and whether or not the
 *        Snap a Gift switch is on. A flagged or hidden item does not block the payment either.
 *      · A surprise paid off while the season is OPEN is charged the amount of the last known price. If a later
 *        check finds a rise before the gift is secured, it needs a little more and the parent can pay again; it can
 *        not drop (nothing drops while the season is open).
 *    The cheap refusals (window, child, nothing to pay) come BEFORE the settle, so a hand-made request does no work.
 */
import "server-only";
import { ownFamilyId, type Parent } from "@repo/auth/family-owner";
import { hitRateLimit } from "@repo/auth/rate-limit";
import { Kid, User, WishListItem } from "@repo/db";
import { normalizeObjectId } from "@repo/lib/ids";
import { MAX_CHECKOUT_MS, MIN_CHECKOUT_MS } from "@repo/lib/limits";
import { buildPaymentMetadata, checkoutReturnStatus, creditReturnState, CHECKOUT_EXCLUDED_METHODS, getStripe, paymentMethodConfig } from "@repo/payments/checkout";
import { giftWindow } from "@repo/stores/season";
import { settleKid } from "@repo/wishlists/engine";
import { payUpCents, payUpWindow } from "@repo/wishlists/payup";

export type PayUpStart =
  | { ok: true; clientSecret: string; amountCents: number }
  | { ok: false; error: "notFound" | "windowClosed" | "notNeeded" | "rateLimited" | "stripe" | /** The gift's amount could not be brought up to date right now (a busy database); no payment taken, try again. */ "priceCheck" };

export async function startPayUp(
  parent: Parent,
  rawWishId: string,
  origin: string,
  localePath: (p: string) => string,
  /**
   * Where Stripe sends the parent back (a page that calls payUpStatus). The surprise page passes a function of the
   * gift's OWN kid id (from the database, never from the browser) to come back to that child's surprise page.
   */
  returnPath: string | ((kidId: string) => string) = "/parent/payup/return",
): Promise<PayUpStart> {
  const wishId = normalizeObjectId(rawWishId);
  if (!wishId) return { ok: false, error: "notFound" };
  const [win, giving] = await Promise.all([payUpWindow(), giftWindow()]);
  if (!win.open && !giving.open) return { ok: false, error: "windowClosed" };
  if (!(await hitRateLimit(`payup-start:${parent.id}`, 20, 900))) return { ok: false, error: "rateLimited" };
  const [fid, user] = await Promise.all([ownFamilyId(parent), User.findById(parent.id).select("email").lean()]);
  if (!fid) return { ok: false, error: "notFound" };
  const readGift = () =>
    WishListItem.findOne({ _id: wishId, familyId: fid })
      .select("kidId status seasonYear costCentipoints fundedCentipoints surprise")
      .lean<{ kidId: unknown; status: string; seasonYear: number; costCentipoints: number; fundedCentipoints: number; surprise?: boolean }>();
  let w = await readGift();
  if (!w) return { ok: false, error: "notFound" };
  // Outside the December pay-up window only a SURPRISE can be paid off (while giving is open).
  if (!win.open && !w.surprise) return { ok: false, error: "windowClosed" };
  const kid = await Kid.findOne({ _id: String(w.kidId), familyId: fid, archivedAt: null, "registration.status": "registered" }).select("_id").lean();
  if (!kid) return { ok: false, error: "notFound" };
  const endsAt = Math.min((win.open ? win.closesAt : giving.closeAt).getTime(), Date.now() + MAX_CHECKOUT_MS);
  if (w.seasonYear !== win.seasonYear || endsAt - Date.now() < MIN_CHECKOUT_MS) return { ok: false, error: "windowClosed" };
  if (w.status !== "active") return { ok: false, error: "notNeeded" };
  // Bring the amount up to date, THEN read it again and charge that (see the header). One short transaction, no
  // network call. If it fails (a busy database), no payment is taken: never charge an amount we could not confirm.
  try {
    await settleKid(String(w.kidId));
  } catch (err) {
    console.error("[payup] settle before checkout failed:", err instanceof Error ? err.name : "unknown");
    return { ok: false, error: "priceCheck" };
  }
  w = await readGift();
  if (!w) return { ok: false, error: "notFound" };
  if (w.status !== "active" || w.fundedCentipoints >= w.costCentipoints) return { ok: false, error: "notNeeded" };
  const amountCents = payUpCents(w.costCentipoints - w.fundedCentipoints);

  const metadata = buildPaymentMetadata({ sos_purpose: "payup", sos_kid_id: String(w.kidId), sos_family_id: fid, sos_wish_list_item_id: wishId });
  try {
    const session = await getStripe().checkout.sessions.create({
      ...paymentMethodConfig(), // Spirit of Santa's own payment-method group (Link off)
      ui_mode: "embedded_page",
      mode: "payment",
      excluded_payment_method_types: [...CHECKOUT_EXCLUDED_METHODS],
      expires_at: Math.floor(endsAt / 1000),
      line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: amountCents, product_data: { name: "Spirit of Santa gift pay-up" } } }],
      // Metadata on BOTH the session and the PaymentIntent (the webhook reads the PaymentIntent).
      metadata,
      payment_intent_data: { metadata },
      customer_email: user?.email,
      return_url: new URL(localePath(typeof returnPath === "string" ? returnPath : returnPath(String(w.kidId))), origin).toString() + "?session_id={CHECKOUT_SESSION_ID}",
    });
    return session.client_secret ? { ok: true, clientSecret: session.client_secret, amountCents } : { ok: false, error: "stripe" };
  } catch (err) {
    console.error("[payup] checkout session failed:", err instanceof Error ? err.name : "unknown");
    return { ok: false, error: "stripe" };
  }
}

/** After paying: "credited" / "processing" / "review" / "open" / null (only this family's pay-up sessions). */
export async function payUpStatus(parent: Parent, sessionId: string): Promise<"credited" | "processing" | "review" | "open" | null> {
  const fid = await ownFamilyId(parent);
  if (!fid) return null;
  return creditReturnState(await checkoutReturnStatus(sessionId, (md) => md.sos_purpose === "payup" && md.sos_family_id === fid));
}
