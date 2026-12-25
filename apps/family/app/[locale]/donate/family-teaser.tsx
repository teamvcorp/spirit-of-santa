/**
 * /donate teaser (owner 2026-12-25): "Fund a family's whole Christmas" + a progress bar. Every
 * FAMILY_CHRISTMAS_CENTS ($100) given counts as one more family supported; the bar shows how far along the NEXT
 * family is. Server component: the numbers are computed here from our own records, nothing comes from the browser.
 *
 * What it counts (teaching): the SAME total the page already shows as "Given toward the season so far"
 * (poolDonationTotal of the pool being collected: money that arrived and stayed; not held for review, refunded or
 * disputed). So in December it counts toward NEXT Christmas, like the rest of the page.
 *
 * Honest wording: "$100 = one family" is a way to PICTURE what gifts add up to, not a promise about where one gift
 * goes (gifts to kids are shared equally; whole-program gifts are unrestricted). The small print says so.
 */
import { connection } from "next/server";
import { getLocale, getTranslations } from "next-intl/server";
import { familiesSupported } from "@repo/lib/donations";
import { formatCents } from "@repo/lib/format";
import { FAMILY_CHRISTMAS_CENTS } from "@repo/lib/limits";
import { intlLocale } from "@repo/lib/locales";
import { donationWindow, poolDonationTotal } from "@repo/payments/community";
import { NIGHT_SCOPE } from "@repo/ui/site-header";

export async function FamilyTeaser() {
  await connection();
  const [win, t, locale] = await Promise.all([donationWindow(), getTranslations("Community.teaser"), getLocale()]);
  const total = await poolDonationTotal(win.poolYear);
  const p = familiesSupported(total.cents, FAMILY_CHRISTMAS_CENTS);
  // Whole dollars read better in a headline ("$100", not "$100.00"); an amount with cents keeps them.
  const money = (cents: number) =>
    cents % 100 === 0 ? new Intl.NumberFormat(intlLocale(locale), { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(cents / 100) : formatCents(cents, intlLocale(locale));
  return (
    <aside style={NIGHT_SCOPE} className="rounded-3xl bg-[var(--t-band)] p-6 text-foreground shadow-card" data-testid="family-teaser" data-families={p.families} data-percent={p.percent}>
      <h2 className="mb-2 text-2xl font-bold">{t("title")}</h2>
      <p className="mb-4">{t("body", { amount: money(FAMILY_CHRISTMAS_CENTS) })}</p>
      <p className="mb-3 text-lg font-semibold" data-testid="teaser-count">
        {t("count", { count: p.families, year: win.poolYear })}
      </p>
      {/* A div with role=progressbar (not <progress>): it can be styled the same in every browser, and a screen
          reader still hears the label and the value. */}
      <div role="progressbar" aria-label={t("barLabel")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={p.percent} className="h-4 w-full overflow-hidden rounded-full bg-foreground/15">
        <div className="h-full rounded-full bg-accent" style={{ width: `${p.percent}%` }} />
      </div>
      <p className="mt-2 text-sm" data-testid="teaser-next">
        {t("next", { amount: money(p.toGoCents) })}
      </p>
      <p className="mt-4 text-xs opacity-80">{t("note")}</p>
    </aside>
  );
}
