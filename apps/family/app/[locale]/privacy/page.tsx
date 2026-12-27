/**
 * /privacy: Privacy Policy, including the Children's Privacy Notice (COPPA). DRAFT: the wording
 * must be reviewed by a lawyer before launch. REGISTERED with the carriers as our privacy policy
 * (docs/vendor/twilio.md): keep it public. Page version = PRIVACY_VERSION (bump with any change);
 * what parents agree to = PARENT_CONSENT_VERSION (@repo/lib/family).
 */
import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { PARENT_CONSENT_VERSION, PRIVACY_VERSION } from "@repo/lib/family";
import { DEED_OFFER_PURGE_DAYS, DEED_REMINDER_EVERY_DAYS, DEED_REMINDERS_MAX, DEED_REQUEST_CONFIRM_HOURS, EXTENSION_DEVICE_IDLE_DAYS, FAMILY_HELPER_PURGE_DAYS, PAGE_REQUEST_RETENTION_DAYS, PAGE_REQUEST_WAITING_DAYS, PHOTO_GIFT_FAVORITE_MIN_COUNT, PHOTO_GIFT_RETENTION_DAYS, PUSH_FAIL_LIMIT } from "@repo/lib/limits";
import { Card } from "@repo/ui/card";
import { LegalSections } from "../../../components/legal-sections";

// "visitors" + "texts" (2026-11-06): people who tip/donate, and pay-later text messages (carrier
// requirement: mobile numbers are not shared for marketing).
// "snap" (2026-12-05, Snap a Gift S7): child-taken product photos (sent once to Anthropic, never stored), what is
// kept and for how long, Kids' favorites totals. WORDING PENDING LAWYER REVIEW (docs/legal/lawyer-packet.md §5c).
// "helpers" (2026-12-09, deed helpers H5): trusted helpers (display names only, parent approves, switch off), public
// "Ask for a good deed" requests (confirmed email, 18+, parent-only contact details + place), default-on sharing, the
// pre-ticked news box, the only text = pay-later, retention. WORDING PENDING LAWYER REVIEW (lawyer-packet.md §5d).
// "reminders" (2026-12-21, good-deed reminders on the phone): parent opt-in per phone + per child, words = display name
// only (lock screen), when, what we keep per phone, who delivers (the phone's push service, encrypted), how long.
// "share" names the push services. WORDING PENDING LAWYER REVIEW (lawyer-packet.md §5e).
const SECTIONS = ["collect", "public", "share", "snap", "helpers", "reminders", "visitors", "texts", "news", "consent", "rights", "keep", "contact"] as const;

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Privacy");
  return { title: t("title") };
}

export default async function PrivacyPage() {
  const t = await getTranslations("Privacy");
  return (
    <main className="mx-auto w-full max-w-3xl flex-1 p-6">
      <Card>
        <h1 className="text-2xl font-bold">{t("title")}</h1>
        <p className="mb-4 mt-1 text-sm text-muted">{t("version", { version: PRIVACY_VERSION, childVersion: PARENT_CONSENT_VERSION })}</p>
        <p className="mb-6">{t("intro")}</p>
        {/* Retention days, hours + the Kids' favorites minimum come from the server constants (never hard-coded in the wording). */}
        <LegalSections
          namespace="Privacy"
          keys={SECTIONS}
          values={{ days: PHOTO_GIFT_RETENTION_DAYS, waitingDays: PAGE_REQUEST_WAITING_DAYS, linkDays: PAGE_REQUEST_RETENTION_DAYS, idleDays: EXTENSION_DEVICE_IDLE_DAYS, min: PHOTO_GIFT_FAVORITE_MIN_COUNT, purgeDays: DEED_OFFER_PURGE_DAYS, helperDays: FAMILY_HELPER_PURGE_DAYS, confirmHours: DEED_REQUEST_CONFIRM_HOURS, every: DEED_REMINDER_EVERY_DAYS, max: DEED_REMINDERS_MAX, failLimit: PUSH_FAIL_LIMIT }}
        />
      </Card>
    </main>
  );
}
