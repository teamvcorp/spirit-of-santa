/**
 * /donate teaser (owner 2026-12-25): "Fund a family's whole Christmas" + a progress bar. We COUNT every
 * FAMILY_CHRISTMAS_CENTS ($100) given as one family's Christmas; the bar shows how far along the NEXT one is.
 * Server components: the numbers are computed here from our own records, nothing comes from the browser.
 *
 * What it counts (teaching): the SAME total the page already shows as "Given toward the season so far"
 * (poolDonationTotal of the pool being collected: money that arrived and stayed; not held for review, refunded or
 * disputed), read once per request through getDonatePool. In December it counts toward NEXT Christmas.
 *
 * Honest wording (review 2026-12-25): "$100 = one family" is a way to PICTURE the total. It is not where one gift
 * goes: gifts to kids near a donor are shared equally after the fee, whole-program gifts are unrestricted. So the
 * copy says "we count ... as", and the note sits at normal size right under it, never as faint small print.
 *
 * Two parts, so the page doesn't jump (teaching): the title, sentence and note need no database, so they are part
 * of the page that is sent first; only the count and the bar wait for the database, inside <Suspense> with a
 * placeholder of the same height.
 */
import { Suspense } from "react";
import { connection } from "next/server";
import { getLocale, getTranslations } from "next-intl/server";
import { familiesSupported } from "@repo/lib/donations";
import { formatCents } from "@repo/lib/format";
import { FAMILY_CHRISTMAS_CENTS } from "@repo/lib/limits";
import { intlLocale } from "@repo/lib/locales";
import { getPlatformSettings } from "@repo/payments/settings";
import { NIGHT_SCOPE } from "@repo/ui/site-header";
import { getDonatePool } from "./pool";

/** Whole dollars read better in a headline ("$100", not "$100.00"); an amount with cents keeps them. */
const money = (cents: number, locale: string) =>
  cents % 100 === 0 ? new Intl.NumberFormat(intlLocale(locale), { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(cents / 100) : formatCents(cents, intlLocale(locale));

/** The count + bar: the only part that reads the database. */
async function TeaserNumbers() {
  await connection();
  const [{ win, total }, settings, t, locale] = await Promise.all([getDonatePool(), getPlatformSettings(), getTranslations("Community.teaser"), getLocale()]);
  const p = familiesSupported(total.cents, FAMILY_CHRISTMAS_CENTS);
  // Same test as the giving form (page.tsx): never ask for "$65 more" beside "giving is paused / closed".
  const open = win.open && settings.donationFeeBps !== null && settings.charity.legalName !== "";
  if (!open && p.families === 0) return <div className="min-h-24" />;
  return (
    <div className="min-h-24" data-testid="teaser-numbers" data-families={p.families} data-percent={p.percent} data-open={open}>
      <p className="mb-3 text-lg font-semibold" data-testid="teaser-count">
        {t("count", { count: p.families, year: win.poolYear })}
      </p>
      {open && (
        <>
          {/* A div with role=progressbar (not <progress>): it can be styled the same in every browser, and a screen
              reader still hears the label and the amount. The border keeps an empty bar visible on the dark panel. */}
          <div
            role="progressbar"
            aria-label={t("barLabel")}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={p.percent}
            aria-valuetext={t("barValue", { given: money(p.towardNextCents, locale), goal: money(FAMILY_CHRISTMAS_CENTS, locale) })}
            className="h-4 w-full overflow-hidden rounded-full border border-foreground/40 bg-foreground/15"
          >
            <div className="h-full rounded-full bg-accent" style={{ width: `${p.percent}%` }} />
          </div>
          <p className="mt-2 text-sm" data-testid="teaser-next">
            {t("next", { amount: money(p.toGoCents, locale) })}
          </p>
        </>
      )}
    </div>
  );
}

export async function FamilyTeaser({ className }: { className?: string }) {
  const [t, locale] = await Promise.all([getTranslations("Community.teaser"), getLocale()]);
  return (
    <aside style={NIGHT_SCOPE} className={`rounded-3xl bg-[var(--t-band)] p-6 text-foreground shadow-card ${className ?? ""}`} data-testid="family-teaser">
      <h2 className="mb-2 text-2xl font-bold">{t("title")}</h2>
      <p className="mb-2">{t("body", { amount: money(FAMILY_CHRISTMAS_CENTS, locale) })}</p>
      <p className="mb-4 text-sm" data-testid="teaser-note">
        {t("note")}
      </p>
      <Suspense fallback={<div className="min-h-24" aria-hidden />}>
        <TeaserNumbers />
      </Suspense>
    </aside>
  );
}
