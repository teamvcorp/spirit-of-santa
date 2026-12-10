/**
 * /d/<token>: the page a neighbour sees after scanning a kid's QR code. PUBLIC (no account).
 * Shows only the deed + the kid's DISPLAY NAME (+ family alias if switched on). Never indexed; the
 * token isn't leaked to other sites (no-referrer).
 * Deed helpers H4: the same single-use link is also on the helper's /h/ page and in a public requester's "done" email
 * when the deed came from their offer. Whoever uses it first (thanks, a paid tip) confirms the deed; everyone else
 * then sees "already used". A deed from an offer pre-selects the asker's suggested tip (never required).
 */
import type { Metadata } from "next";
import { headers } from "next/headers";
import { connection } from "next/server";
import { getLocale, getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { payLaterForDeed } from "@repo/deeds/pay-later";
import { getPublicDeed, publicLimit } from "@repo/deeds/public";
import { CENTS_PER_POINT } from "@repo/lib/constants";
import { formatCents } from "@repo/lib/format";
import { Alert } from "@repo/ui/alert";
import { Card } from "@repo/ui/card";
import { PayLaterSection } from "./pay-later-section";
import { QrActions } from "./qr-actions";
import { GivingClosed, GivingNote } from "../../../../components/giving-note";
import { SeasonGate } from "@/components/season-gate";
import { HiddenElf } from "@/components/hidden-elf";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Qr");
  return { title: t("title"), robots: { index: false, follow: false }, referrer: "no-referrer" };
}

async function Content({ params }: { params: PageProps<"/[locale]/d/[token]">["params"] }) {
  await connection();
  const [{ token }, t, locale] = await Promise.all([params, getTranslations("Qr"), getLocale()]);
  if (!(await publicLimit(await headers(), "view", 120))) return <Alert tone="error">{t("errors.rateLimited")}</Alert>;
  const view = await getPublicDeed(token, locale);
  if (view.state === "invalid") return <Alert tone="error">{t("invalid")}</Alert>;
  if (view.state === "used") return <Alert>{view.outcome === "paid" ? t("usedPaid") : t("used")}</Alert>;
  if (view.state === "expired") return <Alert>{t("expired")}</Alert>;
  const payLater = view.givingOpen ? await payLaterForDeed(view.deedId) : null;
  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-3xl font-bold" data-testid="kid-name">
          {t("heading", { name: view.kidName })}
        </h1>
        {view.familyAlias && <p className="text-muted">{t("family", { family: view.familyAlias })}</p>}
        <p className="mt-3 text-xl" data-testid="deed-text">
          {view.deed ?? t("aGoodDeed")}
        </p>
      </div>
      {/* Thanks stay possible Dec 1-25; money only until the freeze date (one small line either way). */}
      {view.seasonOpen ? (
        <QrActions token={token} kidName={view.kidName} rate={formatCents(CENTS_PER_POINT)} canTip={view.givingOpen} suggestedCents={view.suggestedTipCents}
          giving={view.givingOpen ? <GivingNote lastDay={view.givingLastDay} /> : <GivingClosed paused={view.givingPaused} />}
          payLater={view.givingOpen && <PayLaterSection token={token} sent={payLater ? { masked: payLater.masked, expiresAt: payLater.expiresAt.toISOString() } : null} suggestedCents={view.suggestedTipCents} />}
        />
      ) : (
        <Alert>{t("errors.seasonClosed")}</Alert>
      )}
    </div>
  );
}

export default async function QrPage(props: PageProps<"/[locale]/d/[token]">) {
  return (
    <main className="relative mx-auto w-full max-w-lg flex-1 p-6">
      <SeasonGate>
        <Card>
          <Suspense fallback={null}>
            <Content params={props.params} />
          </Suspense>
        </Card>
      </SeasonGate>
      <HiddenElf page="tip" />
    </main>
  );
}
