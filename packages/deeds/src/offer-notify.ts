/**
 * "A good-deed offer is waiting for your answer" email to the PARENT (deed helpers H2; H3's public requests reuse it
 * once a requester confirms their email). SERVER-ONLY. Phase 7 rules: email only, parents only, a notify setting the
 * parent controls ("requests", default ON) with the usual one-click unsubscribe links.
 *
 * Deliberately says NOTHING about the offer (no helper name, no deed, no place): the parent reads it all behind the
 * PIN in the parent area. So the email can't carry text a stranger typed.
 */
import "server-only";
import { hitRateLimit } from "@repo/auth/rate-limit";
import { connectDb, Family, User } from "@repo/db";
import { sendEmail } from "@repo/email";
import { optOutLinksFor } from "@repo/families/notifications";
import { localizePath } from "@repo/i18n/paths";
import { DEFAULT_LOCALE, isLocale } from "@repo/lib/locales";
import { familyAppOrigin } from "@repo/stores/urls";

/**
 * At most ONE such email per family per hour: a helper posting several deeds (up to 5 a day) shouldn't fill the
 * parent's inbox, and the parent-area card lists every waiting offer anyway.
 */
const PER_FAMILY_PER_HOUR = 1;

/** Best-effort: never throws (the offer is already saved; a mail problem must not look like a failed post). */
export async function notifyOfferWaiting(familyId: string, offerId: string): Promise<void> {
  try {
    await connectDb();
    const fam = await Family.findOne({ _id: familyId, deletionRequestedAt: null }).select("ownerUserId notify.requests").lean<{ ownerUserId: unknown; notify?: { requests?: boolean | null } }>();
    if (!fam || fam.notify?.requests === false) return; // missing = ON (Phase 7 default)
    const user = await User.findOne({ _id: fam.ownerUserId, status: "active" }).select("email locale").lean<{ email: string; locale?: string }>();
    if (!user) return;
    if (!(await hitRateLimit(`offer-mail:${familyId}`, PER_FAMILY_PER_HOUR, 3600))) return;
    const locale = isLocale(user.locale) ? user.locale : DEFAULT_LOCALE;
    await sendEmail({
      to: user.email,
      locale,
      template: "deedOfferWaiting",
      values: { link: `${familyAppOrigin()}${localizePath("/parent", locale)}` },
      optOutLinks: optOutLinksFor(familyId, "requests", locale),
      idempotencyKey: `offer-waiting/${offerId}`,
    });
  } catch (err) {
    console.error("[deed-offers] parent email failed:", err instanceof Error ? err.message : "unknown");
  }
}
