/**
 * /donate: public community / corporate gifts (Phase 5 slice 2). No account needed.
 * States the rules plainly before anyone gives (user decisions 2026-11-06): pooled, shared
 * EQUALLY among registered kids at the freeze, the platform fee %, and the 501(c)(3) receipt
 * (only mentioned once receipts are switched on in admin). Needs an admin-set fee + charity name.
 *
 * OPEN ALL YEAR (owner 2026-12-12; the ads land here). So the giving form is NOT wrapped in <SeasonGate> (which
 * hides kid/parent pages Dec 26-31 and during the Jan 1 reset): a pooled gift just waits for its share-out day.
 * From Dec 1 on the page says the gift is for NEXT Christmas and names that share-out day (donationWindow:
 * the one pool-year rule). Only the admin's emergency force-freeze pauses it.
 */
import type { Metadata } from "next";
import { connection } from "next/server";
import { getLocale, getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { CENTS_PER_POINT } from "@repo/lib/constants";
import { formatCents, formatLongDate } from "@repo/lib/format";
import { STORE_GIFT_PRESETS_CENTS } from "@repo/lib/limits";
import { getPlatformSettings } from "@repo/payments/settings";
import { peekStoreGift } from "@repo/stores/store-gifts";
import { Alert } from "@repo/ui/alert";
import { Card } from "@repo/ui/card";
import { intlLocale as toIntlLocale } from "@repo/lib/locales";
import { CommunityDonateForm } from "./donate-form";
import { FamilyTeaser } from "./family-teaser";
import { getDonatePool } from "./pool";
import { HiddenElf } from "@/components/hidden-elf";
import { Illustration } from "@/components/illustration";
import { PICTURES } from "@/lib/illustrations";
import { suggestedDonationZip } from "@/lib/donate-zip";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Community");
  return { title: t("title"), description: t("intro") };
}

/** 1250 basis points → "12.5%" (en) / "12,5 %" (es). */
const percent = (bps: number, locale: string) => new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 2 }).format(bps / 10_000);

type Props = PageProps<"/[locale]/donate">;

async function Content({ searchParams }: Pick<Props, "searchParams">) {
  await connection();
  // ?store=<token>: a store giving as itself through its single-use gift link (founding partners slice 3).
  const raw = (await searchParams).store;
  const storeToken = typeof raw === "string" ? raw.slice(0, 100) : undefined;
  const [settings, { win, total }, t, locale, store, suggestedZip] = await Promise.all([
    getPlatformSettings(),
    // Window + pool total, read once per request and shared with the teaser (./pool.ts).
    getDonatePool(),
    getTranslations("Community"),
    getLocale(),
    storeToken ? peekStoreGift(storeToken) : null,
    // "Kids near me" pre-fill (parent's family ZIP, else Vercel's IP ZIP). Never for a store's gift link.
    storeToken ? undefined : suggestedDonationZip(),
  ]);
  // The share-out moment is Central-Time midnight: show that calendar day in the page language. Next Christmas's day
  // carries its year too ("December 1, 2027"), so nobody reads it as the Dec 1 that just passed.
  const intlLocale = toIntlLocale(locale);
  const shareDay = formatLongDate(win.shareAt, locale, win.nextChristmas ? "long" : "dayMonth");
  // The acknowledgment box names the charity: no name set → no gifts (the action refuses too).
  const open = win.open && settings.donationFeeBps !== null && settings.charity.legalName !== "";
  return (
    <div className="flex flex-col gap-4">
      {/* From the Dec 1 share-out on: say plainly that this Christmas's gifts are already shared and when this one is. */}
      {win.nextChristmas && open && (
        <p className="rounded-xl border border-accent p-3 font-semibold" data-testid="next-christmas" data-pool-year={win.poolYear}>
          {t("nextChristmas", { day: shareDay })}
        </p>
      )}
      {/* The equal split + fee describe ONLY gifts to kids (owner 2026-12-12): "near me" on the public page, all
          children/ZIP for a store's gift. A "whole program" gift is unrestricted: no split, no fee (its hint says so). */}
      {settings.donationFeeBps !== null && (
        <p>{t(storeToken ? "how" : "howNearMe", { day: shareDay, fee: percent(settings.donationFeeBps, intlLocale), rate: formatCents(CENTS_PER_POINT) })}</p>
      )}
      {settings.receiptsReady && (
        <p className="text-sm text-muted">{t("charity", { orgName: settings.charity.legalName, ein: settings.charity.ein })}</p>
      )}
      {total.cents > 0 && (
        <p className="font-semibold" data-testid="season-total">
          {t("raised", { year: win.poolYear, amount: formatCents(total.cents) })}
        </p>
      )}
      {storeToken && !store && <Alert tone="error">{t("storeLinkInvalid")}</Alert>}
      {store && (
        <div className="flex flex-col gap-1 rounded-xl border border-accent p-3" data-testid="store-gift">
          <p className="font-semibold">{t("givingAs", { store: store.storeName })}</p>
          <p className="text-sm text-muted">{t("storeGiftNote", { amount: formatCents(STORE_GIFT_PRESETS_CENTS[0]) })}</p>
        </div>
      )}
      {/* A store link that no longer works: NO public form here, or the store could give without credit (review
          2026-11-19). They ask for a fresh link instead. */}
      {storeToken && !store ? null : open ? (
        <CommunityDonateForm orgName={settings.charity.legalName} {...(store && storeToken ? { storeToken } : {})} {...(suggestedZip ? { suggestedZip } : {})} />
      ) : (
        <Alert>{t(settings.donationFeeBps !== null && settings.charity.legalName !== "" && win.paused ? "errors.paused" : "errors.closed")}</Alert>
      )}
    </div>
  );
}

export default function CommunityDonatePage({ searchParams }: Props) {
  return (
    // Two columns on a wide screen: the teaser on the LEFT, the giving form on the right (owner 2026-12-25). On a
    // phone or tablet they stack, teaser first, both kept to the form's old width (max-w-xl) so nothing stretches.
    // In the page's code the form comes FIRST (its h1 is the page title for screen readers); CSS `order` and the
    // grid columns put the teaser first for the eye. Nothing in the teaser can be focused, so the two orders may differ.
    <main className="relative mx-auto grid w-full max-w-5xl flex-1 items-start gap-6 p-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,36rem)]">
      {/* No <SeasonGate> here on purpose: community gifts are open all year (see the top of this file). */}
      <Card className="max-lg:mx-auto max-lg:w-full max-lg:max-w-xl lg:col-start-2 lg:row-start-1">
        {/* Secret Santa picture (Firefly 2026-12-05), decorative. */}
        <Illustration picture={PICTURES.secretSanta} sizes="(min-width: 640px) 528px, 90vw" className="mb-5 rounded-2xl" />
        <Heading />
        <Suspense fallback={null}>
          <Content searchParams={searchParams} />
        </Suspense>
      </Card>
      <FamilyTeaser className="order-first max-lg:mx-auto max-lg:w-full max-lg:max-w-xl lg:col-start-1 lg:row-start-1" />
      <HiddenElf page="donate" />
    </main>
  );
}

async function Heading() {
  const t = await getTranslations("Community");
  return (
    <>
      <h1 className="mb-1 text-2xl font-bold">{t("title")}</h1>
      <p className="mb-6 text-muted">{t("intro")}</p>
    </>
  );
}
