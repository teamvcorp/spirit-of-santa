/**
 * Terms of Service. DRAFT: the wording must be reviewed by a lawyer before launch. Includes the
 * text-message (SMS) terms registered with the carriers (docs/vendor/twilio.md). Bump TERMS_VERSION
 * with any change.
 */
import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { TERMS_VERSION } from "@repo/lib/family";
import { CENTS_PER_POINT } from "@repo/lib/constants";
import { formatCents } from "@repo/lib/format";
import { PAY_LATER_LINK_DAYS, PHOTO_GIFT_CREDIT_HOLD_DAYS } from "@repo/lib/limits";
import { Card } from "@repo/ui/card";
import { LegalSections } from "../../../components/legal-sections";

// "snap" (2026-12-05, Snap a Gift S7): owner disclosure, banned categories, Spirit of Santa buys + holds + ships in
// December, substitutes, no cash refunds. WORDING PENDING LAWYER REVIEW (docs/legal/lawyer-packet.md §5c).
// "helpers" (2026-12-09, deed helpers H5): rules for helpers + people who ask (18+, safe public places, the parent
// decides and contacts them, never contact a child, tips optional, no background checks: the parent decides whom to
// trust and supervises). WORDING PENDING LAWYER REVIEW (docs/legal/lawyer-packet.md §5d).
const SECTIONS = ["about", "accounts", "points", "payments", "donations", "season", "snap", "helpers", "texts", "conduct", "changes", "contact"] as const;

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Terms");
  return { title: t("title") };
}

export default async function TermsPage() {
  const t = await getTranslations("Terms");
  return (
    <main className="mx-auto w-full max-w-3xl flex-1 p-6">
      <Card>
        <h1 className="text-2xl font-bold">{t("title")}</h1>
        <p className="mb-4 mt-1 text-sm text-muted">{t("version", { version: TERMS_VERSION })}</p>
        {/* Rate + days from the server constants (never hard-coded in the wording). */}
        <LegalSections namespace="Terms" keys={SECTIONS} values={{ days: PAY_LATER_LINK_DAYS, rate: formatCents(CENTS_PER_POINT), holdDays: PHOTO_GIFT_CREDIT_HOLD_DAYS }} />
      </Card>
    </main>
  );
}
