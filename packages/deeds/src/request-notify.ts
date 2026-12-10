/**
 * Transactional emails to a PUBLIC REQUESTER (deed helpers H3, plan docs/plans/deed-helpers.md "Notifications").
 * SERVER-ONLY. The requester is an adult who asked a family for a good deed on the child's /k/ page.
 *
 *   sendRequestConfirmEmail   "confirm your request" link (48 h): until it is clicked the parent sees nothing
 *   notifyRequesterDecision   the parent's answer: "The family said yes. A parent will contact you." / "not this time"
 *   notifyRequesterDeedDone   H4: the child did the deed: a link to its thank-you page (/d/<token>) to thank or tip
 *
 * Privacy + anti-spam rules (why the templates take ONLY a link):
 *  - NO user-typed text in any of them: not the requester's name, not the deed, not the place. The confirm email goes
 *    to an address nobody has proven yet; if it echoed the form, a stranger could use our form to deliver their own
 *    words (spam, abuse) to someone else's inbox with our domain's reputation.
 *  - Never the family name, a child's name or the place: the requester never learns who the family is from us (owner
 *    2026-12-09: the PARENT contacts them after a Yes).
 *  - Idempotency keys per offer, so a retried request can't send twice.
 * Best-effort: these never throw (the request / the parent's answer is already saved; a mail problem must not look
 * like a failure to the person who pressed the button).
 */
import "server-only";
import { connectDb, DeedOffer } from "@repo/db";
import { sendEmail } from "@repo/email";
import { localizePath } from "@repo/i18n/paths";
import { DEFAULT_LOCALE, isLocale, type Locale } from "@repo/lib/locales";
import { familyAppOrigin } from "@repo/stores/urls";
import { deedToken } from "./qr.ts";

/** The confirm email (link = the /ask/confirm page with the single-use token). */
export async function sendRequestConfirmEmail(to: string, locale: Locale, link: string, offerId: string): Promise<boolean> {
  try {
    await sendEmail({ to, locale, template: "deedRequestConfirm", values: { link }, idempotencyKey: `deed-request-confirm/${offerId}` });
    return true;
  } catch (err) {
    // Message only: never the address or the link (the link is a secret) in logs.
    console.error("[deed-requests] confirm email failed:", err instanceof Error ? err.message : "unknown");
    return false;
  }
}

/**
 * The parent answered a public request: email the requester in THEIR language. Reads only the requester's own email
 * (select:false field, named on purpose) and the request's language.
 */
export async function notifyRequesterDecision(offerId: string, answer: "yes" | "no"): Promise<void> {
  try {
    await connectDb();
    const offer = await DeedOffer.findOne({ _id: offerId, source: "public" }).select("+requester locale").lean<{ requester?: { email?: string }; locale?: string }>();
    const to = offer?.requester?.email;
    if (!to) return;
    const locale = isLocale(offer.locale) ? offer.locale : DEFAULT_LOCALE;
    await sendEmail({
      to,
      locale,
      template: answer === "yes" ? "deedRequestYes" : "deedRequestNo",
      values: { link: `${familyAppOrigin()}${localizePath("/", locale)}` },
      idempotencyKey: `deed-request-decision/${offerId}`,
    });
  } catch (err) {
    console.error("[deed-requests] answer email failed:", err instanceof Error ? err.message : "unknown");
  }
}

/**
 * H4: the parent recorded the deed this requester asked for (offer → done). Email them, in THEIR language, the deed's
 * thank-you page: the SAME single-use /d/<token> link the child's QR code holds. Whoever uses it first (the requester
 * from this email, or someone scanning the child's code) says thanks or tips; after that the page says it was already
 * used. The email carries ONLY that link: no family, child, deed text or place (the requester still never learns who
 * the family is from us). Called after recordDeed's transaction committed; idempotent per offer; never throws.
 */
export async function notifyRequesterDeedDone(offerId: string, deedId: string): Promise<void> {
  try {
    await connectDb();
    const offer = await DeedOffer.findOne({ _id: offerId, source: "public", status: "done", deedId }).select("+requester locale").lean<{ requester?: { email?: string }; locale?: string }>();
    const to = offer?.requester?.email;
    if (!to) return;
    const locale = isLocale(offer.locale) ? offer.locale : DEFAULT_LOCALE;
    await sendEmail({
      to,
      locale,
      template: "deedOfferDone",
      values: { link: `${familyAppOrigin()}${localizePath(`/d/${deedToken(deedId)}`, locale)}` },
      idempotencyKey: `deed-offer-done/${offerId}`,
    });
  } catch (err) {
    // Message only: never the address or the link (the link is a secret: it can thank or tip once).
    console.error("[deed-requests] deed-done email failed:", err instanceof Error ? err.message : "unknown");
  }
}
