/**
 * The PUBLIC deed page behind a QR code (/d/<token>, family app). SERVER-ONLY. No account needed.
 *
 * What a stranger can learn (Phase 4 decisions): the deed (catalog title, or "Other" text unless an
 * admin HID it: `otherTextShown`), the kid's DISPLAY NAME and the family alias if the parent switched it
 * on. Never a first name, age, town or anything else.
 * Rules: code must exist (hash lookup), be unused, unexpired, the kid registered, the season open
 * or frozen. "Thank you" confirms the deed (single use, atomic). Tips use Stripe Embedded
 * Checkout; the existing webhook credits points ($1.50 = 1 point) and marks the deed paid.
 */
import "server-only";
import { clientIp, hitRateLimit, ipKey } from "@repo/auth/rate-limit";
import { connectDb, Deed, DeedType, Family, Kid, trusted } from "@repo/db";
import { parseDollarsToCents } from "@repo/lib/format";
import { MAX_CHECKOUT_MS, MAX_TIP_CENTS, MIN_CHECKOUT_MS, MIN_TIP_CENTS, TIP_PRESETS_CENTS } from "@repo/lib/limits";
import { buildPaymentMetadata, checkoutReturnStatus, creditReturnState, CHECKOUT_EXCLUDED_METHODS, getStripe, paymentMethodConfig } from "@repo/payments/checkout";
import { closePayLaterForDeed } from "@repo/payments/pay-later-links";
import { getSeasonState, giftWindow } from "@repo/stores/season";
import { localized } from "./catalog.ts";
import { hashDeedToken, isDeedToken } from "./qr.ts";
import { isThankNote, type ThankNote } from "@repo/lib/thank-notes";
import { suggestedPreset } from "@repo/lib/deed-offers";

export type PublicDeed =
  | { state: "invalid" }
  | { state: "used"; outcome?: string }
  | { state: "expired" }
  | {
      state: "open";
      kidName: string;
      familyAlias?: string;
      deed?: string;
      seasonOpen: boolean;
      givingOpen: boolean;
      givingPaused: boolean;
      givingEndsAt: Date;
      givingLastDay: Date;
      /** server-side only (never rendered) */
      deedId: string;
      /**
       * Deed helpers H4: the deed came from an offer whose asker suggested this tip (a current preset): the tip form
       * pre-selects it, with "Suggested by the person who asked. Tips are never required." Thanks stay free.
       */
      suggestedTipCents?: number;
    };

type DeedLite = {
  _id: unknown;
  kidId: unknown;
  familyId: unknown;
  deedTypeId?: unknown;
  customDescription?: string | null;
  customReview?: string | null;
  status: string;
  outcome?: string | null;
  qrUsedAt?: Date | null;
  expiresAt?: Date | null;
  suggestedTipCents?: number | null;
};

/**
 * THE rule for "may the public /d/ page show this deed's 'Other' text?" (single source; unit-tested).
 *
 * Owner decision 2026-12-09 ("parents approve good deeds, admin won't be able to keep up"): the PARENT's approval
 * counts. A parent typed the text themselves, or said Yes to a helper's / requester's offer that carried it, so the
 * text is shown straight away. The admin /moderation queue is an OPTIONAL spot-check, never a gate:
 *   - "pending"  = shown, not spot-checked yet;
 *   - "approved" = an admin checked it and it's fine (still shown);
 *   - "rejected" = an admin HID it: never shown again (the page says "A good deed").
 * Anything else (a missing or unknown value on hand-made/old data) is NOT shown: fail closed, so a typo in a
 * migration can never publish text nobody approved.
 */
export function otherTextShown(review: string | null | undefined): boolean {
  return review === "pending" || review === "approved";
}

/** Visitor-level limit on QR lookups/actions (tokens are unguessable; this just blunts scripts). */
export async function publicLimit(headers: Headers, scope: string, limit: number): Promise<boolean> {
  return hitRateLimit(`qr-${scope}:${ipKey(clientIp(headers))}`, limit, 900);
}

async function findDeed(token: unknown): Promise<DeedLite | null> {
  if (!isDeedToken(token)) return null;
  await connectDb();
  return Deed.findOne({ qrTokenHash: hashDeedToken(token) })
    .select("kidId familyId deedTypeId customDescription customReview status outcome qrUsedAt expiresAt suggestedTipCents")
    .lean<DeedLite>();
}

type View = { view: PublicDeed; deed: DeedLite | null };

/** One lookup → what the page shows + the deed (for actions). A missing expiry counts as expired. */
async function view(token: unknown, locale: string): Promise<View> {
  const d = await findDeed(token);
  if (!d) return { view: { state: "invalid" }, deed: null };
  if (d.status === "confirmed" || d.qrUsedAt) return { view: { state: "used", outcome: d.outcome ?? undefined }, deed: d };
  if (d.status !== "pending") return { view: { state: "invalid" }, deed: d };
  if (!d.expiresAt || new Date(d.expiresAt).getTime() <= Date.now()) return { view: { state: "expired" }, deed: d };
  const [kid, fam, type, season] = await Promise.all([
    Kid.findOne({ _id: String(d.kidId), familyId: String(d.familyId), archivedAt: null })
      .select("displayName registration.status")
      .lean<{ displayName: string; registration?: { status?: string | null } | null }>(),
    Family.findById(d.familyId).select("alias showAliasPublicly aliasReview").lean(),
    d.deedTypeId ? DeedType.findById(d.deedTypeId).select("title").lean() : null,
    publicSeason(),
  ]);
  // Only registered kids (consent verified) ever appear publicly.
  if (!kid || kid.registration?.status !== "registered") return { view: { state: "invalid" }, deed: d };
  const deed = type ? localized(type.title ?? undefined, locale) : otherTextShown(d.customReview) ? (d.customDescription ?? undefined) : undefined;
  return {
    view: {
      state: "open",
      deedId: String(d._id),
      kidName: kid.displayName,
      familyAlias: publicFamilyAlias(fam),
      deed,
      ...season,
      ...(suggestedPreset(d.suggestedTipCents) ? { suggestedTipCents: suggestedPreset(d.suggestedTipCents) } : {}),
    },
    deed: d,
  };
}

/** What the public page shows for this token. `locale` = the visitor's language. */
export async function getPublicDeed(token: unknown, locale: string): Promise<PublicDeed> {
  return (await view(token, locale)).view;
}

export type ThankResult = { ok: true } | { ok: false; error: "invalid" | "used" | "expired" | "seasonClosed" };
const viewError = (v: PublicDeed) => (v.state === "used" ? "used" : v.state === "expired" ? "expired" : "invalid") as "used" | "expired" | "invalid";

/**
 * "Say thank you": confirm the deed (no money, no points). Single use: one atomic update. `note` = an optional
 * READY-MADE thank-you note (@repo/lib/thank-notes; owner 2026-11-07): stored as a key, shown to the child only once
 * the parent approves it. The parent may then add Christmas Magic for the deed later (bonus).
 */
export async function thankDeed(token: unknown, note?: ThankNote): Promise<ThankResult> {
  const { view: v } = await view(token, "en");
  if (v.state !== "open") return { ok: false, error: viewError(v) };
  if (!v.seasonOpen) return { ok: false, error: "seasonClosed" };
  const now = new Date();
  const res = await Deed.updateOne(
    { qrTokenHash: hashDeedToken(token as string), status: "pending", qrUsedAt: null, expiresAt: trusted({ $gt: now }) },
    { $set: { status: "confirmed", outcome: "thanked", qrUsedAt: now, confirmedAt: now, ...(isThankNote(note) ? { thankNote: note, thankNoteReview: "pending" } : {}) } },
  );
  if (res.modifiedCount !== 1) return { ok: false, error: "used" };
  // Thanked: a texted pay-later link for this deed must not take money any more.
  if (v.deedId) await closePayLaterForDeed(v.deedId).catch((e: unknown) => console.error("[pay-later] close after thanks failed:", e instanceof Error ? e.name : "unknown"));
  return { ok: true };
}

/** Tip amount from the form: a preset ("500") or "other" + dollars ("12.50"). Server-side bounds. */
export function tipAmountCents(choice: string, otherDollars: string): number | null {
  if (choice === "other") {
    const c = parseDollarsToCents(otherDollars.trim());
    return c != null && c >= MIN_TIP_CENTS && c <= MAX_TIP_CENTS ? c : null;
  }
  const preset = Number(choice);
  return (TIP_PRESETS_CENTS as readonly number[]).includes(preset) ? preset : null;
}

export type TipStart = { ok: true; clientSecret: string; amountCents: number } | { ok: false; error: "invalid" | "used" | "expired" | "seasonClosed" | "amount" | "stripe" };

/** Family nickname shown publicly ONLY when switched on AND approved by an admin (single source of truth). */
export function publicFamilyAlias(fam: { alias?: string | null; showAliasPublicly?: boolean | null; aliasReview?: string | null } | null): string | undefined {
  return fam?.showAliasPublicly && fam.alias && fam.aliasReview === "approved" ? fam.alias : undefined;
}

/**
 * seasonOpen = a deed can be THANKED (no money) while the season is open or frozen (Dec 1-25 too).
 * givingOpen = money (tips, donation links) only until the freeze date (giftWindow, owner 2026-11-07: gifts
 * must arrive by Christmas); checkouts end by givingEndsAt. givingLastDay is for the small "closes after" line.
 */
export async function publicSeason(): Promise<{ seasonOpen: boolean; givingOpen: boolean; givingPaused: boolean; givingEndsAt: Date; givingLastDay: Date }> {
  const [s, w] = await Promise.all([getSeasonState(), giftWindow()]); // shared rules (@repo/stores/season)
  return { seasonOpen: s.phase === "open" || s.phase === "frozen", givingOpen: w.open, givingPaused: w.paused, givingEndsAt: w.closeAt, givingLastDay: w.lastDay };
}


/**
 * Start a tip: Embedded Checkout for the chosen amount. The QR is NOT used up here (an abandoned
 * checkout mustn't burn the code); the webhook confirms a still-pending deed when the money
 * arrives. The checkout EXPIRES with the code (or at season close, or after 23.5 h), so it can't
 * be paid after the code stopped working (review 2026-11-05).
 */
export type TipTarget =
  | { ok: true; deedId: string; kidId: string; familyId: string; kidName: string; payableUntil: number }
  | { ok: false; error: "invalid" | "used" | "expired" | "seasonClosed" };

/**
 * THE check for "can this deed take money right now, and until when?" (single source: the tip
 * checkout AND pay-later texts). Open deed, registered kid, GIVING open (until the freeze date); payable until
 * the deed's QR expiry or the end of giving, whichever is first.
 */
export async function tipTarget(token: unknown): Promise<TipTarget> {
  const { view: v, deed: d } = await view(token, "en");
  if (!d || v.state !== "open") return { ok: false, error: viewError(v) };
  if (!v.givingOpen) return { ok: false, error: "seasonClosed" };
  return {
    ok: true,
    deedId: String(d._id),
    kidId: String(d.kidId),
    familyId: String(d.familyId),
    kidName: v.kidName,
    payableUntil: Math.min(new Date(d.expiresAt!).getTime(), v.givingEndsAt.getTime()),
  };
}

export async function startTip(
  token: unknown,
  amountCents: number | null,
  origin: string,
  localePath: (p: string) => string,
  /** news = the payer ticked "send me news" (a confirm link goes to their Stripe email after paying). */
  opts: { news?: boolean; locale?: "en" | "es" } = {},
): Promise<TipStart> {
  if (amountCents == null) return { ok: false, error: "amount" };
  const target = await tipTarget(token);
  if (!target.ok) return target;
  // Stripe: expires_at must be 30 min .. STRICTLY under 24 h from creation (exactly 24 h is refused).
  const endsAt = Math.min(target.payableUntil, Date.now() + MAX_CHECKOUT_MS);
  if (endsAt - Date.now() < MIN_CHECKOUT_MS) return { ok: false, error: "expired" };
  const metadata = buildPaymentMetadata({
    sos_purpose: "tip",
    sos_kid_id: target.kidId,
    sos_family_id: target.familyId,
    sos_deed_id: target.deedId,
    ...(opts.news ? { sos_news: "1" as const } : {}),
    ...(opts.locale ? { sos_locale: opts.locale } : {}),
  });
  try {
    const session = await getStripe().checkout.sessions.create({
      ...paymentMethodConfig(), // Spirit of Santa's own payment-method group (Link off)
      ui_mode: "embedded_page",
      mode: "payment",
      submit_type: "donate",
      excluded_payment_method_types: [...CHECKOUT_EXCLUDED_METHODS], // money must arrive while the magic is spendable
      expires_at: Math.floor(endsAt / 1000),
      line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: amountCents, product_data: { name: `Thank-you tip for ${target.kidName}` } } }],
      metadata,
      payment_intent_data: { metadata },
      return_url: new URL(localePath(`/d/${token as string}/thanks`), origin).toString() + "?session_id={CHECKOUT_SESSION_ID}",
    });
    return session.client_secret ? { ok: true, clientSecret: session.client_secret, amountCents } : { ok: false, error: "stripe" };
  } catch (err) {
    console.error("[tip] checkout session failed:", err instanceof Error ? err.name : "unknown");
    return { ok: false, error: "stripe" };
  }
}
/** After paying: "credited" / "processing" / "review" / "open" / null (only this deed's tip sessions). */
export async function tipStatus(token: unknown, sessionId: string): Promise<"credited" | "processing" | "review" | "open" | null> {
  const d = await findDeed(token);
  if (!d) return null;
  return creditReturnState(await checkoutReturnStatus(sessionId, (md) => md.sos_purpose === "tip" && md.sos_deed_id === String(d._id)));
}
