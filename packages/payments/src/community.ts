/**
 * Community / corporate donations (/donate), Phase 5 slice 2. SERVER-ONLY.
 * User decisions 2026-11-06 (CODEMAP "Phase 5"):
 *  - A gift goes to "all kids" or to kids in ONE US ZIP. It POOLS (Payment purpose "donation",
 *    fulfilment "held", zip on the Payment) and is split ONCE at the season freeze (Dec 1) in
 *    EQUAL shares among registered kids, after the admin-set platform fee (slice 2b).
 *  - OPEN ALL YEAR (owner 2026-12-12: "donations can be for specific zipcode or just general funds, it needs to be
 *    open year round"; the ads land on /donate). Before the freeze a gift joins THIS Christmas's pool; from the
 *    freeze (Dec 1) on, NEXT Christmas's pool (ONE rule: donationPoolYear, @repo/lib/season; server side
 *    donationPool, @repo/stores/season). A checkout must finish before its pool is shared:
 *    expires_at = min(share-out, 23.5 h). The webhook re-checks the pool (pool-check.ts).
 *  - Tax receipt for every gift (receipts.ts), from what the donor types in Stripe Checkout.
 *  - The browser only sends a choice + zip; the amount is checked here (presets / $5–$50,000)
 *    and again by the webhook.
 */
import "server-only";
import { connectDb, KEPT_MONEY_MATCH, Payment } from "@repo/db";
import { parseDollarsToCents } from "@repo/lib/format";
import { DONATION_PRESETS_CENTS, MAX_CHECKOUT_MS, MAX_DONATION_CENTS, MAX_STORE_GIFT_CENTS, MIN_CHECKOUT_MS, MIN_DONATION_CENTS, STORE_GIFT_PRESETS_CENTS } from "@repo/lib/limits";
import { consumeStoreGift, peekStoreGift } from "@repo/stores/store-gifts";
import { DONOR_ACK_VERSIONS, donorAckKindFor, type DonorAckKind } from "@repo/lib/donor-ack";
import { designationFor } from "@repo/lib/donations";
import { donationPool } from "@repo/stores/season";
import { NOT_OFFERED_PAYMENT_METHODS, paymentMethodConfig } from "./checkout.ts";
import { getStripe } from "./client.ts";
import { buildPaymentMetadata } from "./metadata.ts";
import { checkoutReturnStatus } from "./return-status.ts";

/**
 * Amount from the form: a preset ("2500") or "other" + dollars ("150.00"), within bounds. `store` = a store giving
 * through its gift link: its own presets and the higher store-gift limit ($50,000 is a recommendation, not a cap).
 */
export function donationAmountCents(choice: string, otherDollars: string, store = false): number | null {
  const max = store ? MAX_STORE_GIFT_CENTS : MAX_DONATION_CENTS;
  if (choice === "other") {
    const c = parseDollarsToCents(otherDollars.trim());
    return c != null && c >= MIN_DONATION_CENTS && c <= max ? c : null;
  }
  const preset = Number(choice);
  return ((store ? STORE_GIFT_PRESETS_CENTS : DONATION_PRESETS_CENTS) as readonly number[]).includes(preset) ? preset : null;
}

export type DonationWindow = {
  /** False only while the admin's emergency force-freeze is on (paused, reversible). Fee + charity name are checked apart. */
  open: boolean;
  paused: boolean;
  /** The Christmas a gift made now is for, and when that pool is shared out (Central-Time midnight). */
  poolYear: number;
  nextChristmas: boolean;
  shareAt: Date;
};

/**
 * Community gifts are taken ALL YEAR (owner 2026-12-12). Every season phase: open, frozen (Dec 1-25), closed
 * (Dec 26-31) and the Jan 1 reset (safe: the reset only keeps LAST season's unshared gifts, and a Jan 1 gift is
 * already the new season's). The only pause is the admin's emergency force-freeze, which pauses ALL giving.
 */
export async function donationWindow(now = new Date()): Promise<DonationWindow> {
  const p = await donationPool(now);
  return { open: !p.paused, paused: p.paused, poolYear: p.poolYear, nextChristmas: p.nextChristmas, shareAt: p.shareAt };
}

/** shareSoon = the last half hour before a share-out: too short for a checkout to finish in this pool (see below). */
export type CommunityStart = { ok: true; clientSecret: string; amountCents: number } | { ok: false; error: "amount" | "zip" | "closed" | "stripe" | "ack" | "storeLink" | "shareSoon" };

export async function startCommunityDonation(
  /** news = the donor ticked "send me news" (a confirm link goes to their Stripe email after paying). */
  /** ack = the donor ticked the acknowledgment box (owner 2026-11-18): REQUIRED, refused here without it. */
  input: {
    zip: string | null;
    amountCents: number | null;
    locale: "en" | "es";
    news?: boolean;
    ack: boolean;
    /** WHICH acknowledgment wording the form showed when the box was ticked (general | kids; review 2026-12-12). */
    ackKind: DonorAckKind;
    /** A store's single-use gift link (?store=): the ONLY way a store id reaches the checkout (server-side). */
    storeToken?: string;
  },
  origin: string,
  localePath: (p: string) => string,
): Promise<CommunityStart> {
  const { amountCents, zip } = input;
  // Store mode: the link must still be valid (it is used up below, once the checkout exists).
  const store = input.storeToken ? await peekStoreGift(input.storeToken) : null;
  if (input.storeToken && !store) return { ok: false, error: "storeLink" };
  const maxCents = store ? MAX_STORE_GIFT_CENTS : MAX_DONATION_CENTS;
  if (amountCents == null || !Number.isSafeInteger(amountCents) || amountCents < MIN_DONATION_CENTS || amountCents > maxCents) return { ok: false, error: "amount" };
  if (zip !== null && !/^\d{5}$/.test(zip)) return { ok: false, error: "zip" };
  if (input.ack !== true) return { ok: false, error: "ack" };
  // ONE clock reading for the window, the expiry and the pool label, so they can't disagree.
  const now = new Date();
  const win = await donationWindow(now);
  if (!win.open) return { ok: false, error: "closed" };
  // The checkout must END before its pool is shared out, or a gift labelled "this Christmas" could be paid after the
  // share-out and miss it. Stripe needs at least ~30 minutes, so in the last half hour before Dec 1 we ask the donor
  // to come back after midnight (then the gift simply goes to next Christmas). Rare, and never a lost gift.
  const endsAt = Math.min(win.shareAt.getTime(), now.getTime() + MAX_CHECKOUT_MS);
  if (endsAt - now.getTime() < MIN_CHECKOUT_MS) return { ok: false, error: "shareSoon" };

  // sos_ack = the wording version they ticked; the webhook stores it on the Payment (proof for the receipt).
  // sos_pool + sos_pool_at = the pool this checkout is for and when we opened it (the webhook recomputes and compares).
  // What the gift is for, decided HERE (owner 2026-12-12): no ZIP = "whole program" (general, unrestricted) for the
  // public, but a store's gift link keeps today's "all children" split (owner: store gifts go to kids).
  const designation = designationFor(zip, !!store);
  // The tick only counts for the sentence that was on screen: if the form showed the other wording (a stale tab, a
  // hand-made POST), refuse with the "ack" error so the donor ticks again under the right text. Nothing is charged.
  if (input.ackKind !== donorAckKindFor(designation)) return { ok: false, error: "ack" };
  const metadata = buildPaymentMetadata({
    sos_purpose: "donation",
    sos_designation: designation,
    ...(zip ? { sos_zip: zip } : {}),
    sos_locale: input.locale,
    ...(input.news ? { sos_news: "1" as const } : {}),
    sos_ack: DONOR_ACK_VERSIONS[input.ackKind], // one version per wording: the Payment proves which sentence was agreed to
    sos_ack_at: String(Math.floor(now.getTime() / 1000)),
    ...(store ? { sos_store_id: store.storeId } : {}),
    sos_pool: String(win.poolYear),
    sos_pool_at: String(Math.floor(now.getTime() / 1000)),
  });
  try {
    const session = await getStripe().checkout.sessions.create({
      ...paymentMethodConfig(), // Spirit of Santa's own payment-method group (Link off)
      ui_mode: "embedded_page",
      mode: "payment",
      submit_type: "donate",
      excluded_payment_method_types: [...NOT_OFFERED_PAYMENT_METHODS], // owner: no crypto (2026-11-08)
      expires_at: Math.floor(endsAt / 1000),
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: "usd",
            unit_amount: amountCents,
            product_data: {
              name: store
                ? `Christmas Magic gift from ${store.storeName}`
                : designation === "zip"
                  ? `Gift for Spirit of Santa kids in ${zip}`
                  : "Gift to the whole Spirit of Santa program",
            },
          },
        },
      ],
      // Metadata on BOTH the session and the PaymentIntent (the webhook reads the PaymentIntent;
      // receipts read the session's locale).
      metadata,
      payment_intent_data: { metadata },
      return_url: new URL(localePath("/donate/thanks"), origin).toString() + "?session_id={CHECKOUT_SESSION_ID}",
    });
    if (!session.client_secret) return { ok: false, error: "stripe" };
    // Use the store's link up NOW (atomic). If another tab used it first, this checkout is cancelled: one link, one gift.
    if (input.storeToken && (await consumeStoreGift(input.storeToken)) !== store?.storeId) {
      await getStripe().checkout.sessions.expire(session.id).catch(() => undefined);
      return { ok: false, error: "storeLink" };
    }
    return { ok: true, clientSecret: session.client_secret, amountCents };
  } catch (err) {
    console.error("[community] checkout session failed:", err instanceof Error ? err.name : "unknown");
    return { ok: false, error: "stripe" };
  }
}

/** After paying: "received" (in the pool) / "receivedGeneral" (unrestricted gift) / "processing" / "review" / "open" / null. */
export async function communityDonationStatus(sessionId: string): Promise<"received" | "receivedGeneral" | "processing" | "review" | "open" | null> {
  const r = await checkoutReturnStatus(sessionId, (md) => md.sos_purpose === "donation");
  if (!r) return null;
  if (r.state !== "done") return r.state;
  if (r.fulfilment === "general") return "receivedGeneral"; // whole program: no pool, no share-out to promise
  // held (in the pool), credited (shared) or retained (season over): all received.
  return r.fulfilment === "held" || r.fulfilment === "credited" || r.fulfilment === "retained" ? "received" : "review";
}

/**
 * Total given so far for ONE Christmas's pools (all pools together; no per-zip numbers: small zips could identify
 * kids). /donate passes the pool being collected (donationWindow().poolYear), so in December it shows next
 * Christmas's total, not the one already shared out. Never trusts a year from the browser: callers pass ours.
 */
export async function poolDonationTotal(poolYear: number): Promise<{ cents: number; gifts: number }> {
  await connectDb();
  const [row] = await Payment.aggregate<{ cents: number; gifts: number }>([
    // Every kind counts (owner 2026-12-12: whole-program gifts too), but only money that went where it was meant to
    // AND stayed (review 2026-12-12, M3): not held for review, not refunded, not disputed (unless won), not flagged.
    // Same rule as the split and the admin totals (KEPT_MONEY_MATCH). Aggregate stage: raw operators.
    { $match: { purpose: "donation", status: "succeeded", seasonYear: poolYear, fulfilment: { $in: ["held", "credited", "retained", "general"] }, ...KEPT_MONEY_MATCH } },
    { $group: { _id: null, cents: { $sum: "$amountCents" }, gifts: { $sum: 1 } } },
  ]);
  return { cents: row?.cents ?? 0, gifts: row?.gifts ?? 0 };
}
