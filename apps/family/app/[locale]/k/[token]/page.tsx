/**
 * /k/<token>: a kid's shareable donation page (no deed). PUBLIC (no account). Shows only the kid's
 * DISPLAY NAME (+ approved family nickname). Never indexed; no referrer (the token is in the URL).
 * Two things a visitor can do: "Send a tip" (DonateForm, unchanged) and, deed helpers H3, "Ask for a good deed"
 * (RequestForm): the parent approves before the child ever sees it, and the confirm email comes first.
 * Link previews: this page sets only a title ("A Christmas gift", no name), so shared links show the site's generic
 * brand card from the layout (never the child's name or picture; checked by scripts/e2e/browser-deed-board.ts).
 */
import type { Metadata } from "next";
import { headers } from "next/headers";
import { connection } from "next/server";
import { getLocale, getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { getDonationPage } from "@repo/deeds/donate";
import { publicLimit } from "@repo/deeds/public";
import { requestFormFor } from "@repo/deeds/requests";
import { RequestForm } from "./request-form";
import { Alert } from "@repo/ui/alert";
import { Card } from "@repo/ui/card";
import { DonateForm } from "./donate-form";
import { GivingClosed, GivingNote } from "../../../../components/giving-note";
import { SeasonGate } from "@/components/season-gate";
import { HiddenElf } from "@/components/hidden-elf";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Donate");
  return { title: t("title"), robots: { index: false, follow: false }, referrer: "no-referrer" };
}

async function Content({ params }: { params: PageProps<"/[locale]/k/[token]">["params"] }) {
  await connection();
  const [{ token }, t, tr, locale] = await Promise.all([params, getTranslations("Donate"), getTranslations("DeedRequest"), getLocale()]);
  if (!(await publicLimit(await headers(), "view", 120))) return <Alert tone="error">{t("errors.rateLimited")}</Alert>;
  const page = await getDonationPage(token);
  if (page.state !== "open") return <Alert tone="error">{t("invalid")}</Alert>;
  // Deed helpers H3: "Ask for a good deed" (null = this link can't take requests, including H4: the parent switched
  // "people may ask" off for this child; the engine refuses too). The tip above works either way.
  const ask = await requestFormFor(token, locale === "es" ? "es" : "en");
  return (
    <div className="flex flex-col gap-4">
      <h1 className="text-3xl font-bold" data-testid="kid-name">
        {t("heading", { name: page.kidName })}
      </h1>
      {page.familyAlias && <p className="text-muted">{t("family", { family: page.familyAlias })}</p>}
      <p>{t("intro", { name: page.kidName })}</p>
      {page.givingOpen ? (
        <>
          <DonateForm token={token} />
          <GivingNote lastDay={page.givingLastDay} />
        </>
      ) : (
        <GivingClosed paused={page.givingPaused} />
      )}
      {ask && (
        <section className="mt-2 flex flex-col gap-3 border-t border-foreground/10 pt-4" data-testid="ask-section">
          <h2 className="text-xl font-semibold">{tr("title")}</h2>
          <p>{tr("intro", { name: page.kidName })}</p>
          {ask.canAsk ? <RequestForm token={token} deeds={ask.deeds} minDay={ask.minDay} maxDay={ask.maxDay} /> : <p className="text-muted">{tr("closed")}</p>}
        </section>
      )}
    </div>
  );
}

export default async function DonatePage(props: PageProps<"/[locale]/k/[token]">) {
  return (
    <main className="relative mx-auto w-full max-w-lg flex-1 p-6">
      <SeasonGate>
        <Card>
          <Suspense fallback={null}>
            <Content params={props.params} />
          </Suspense>
        </Card>
      </SeasonGate>
      <HiddenElf page="kidLink" />
    </main>
  );
}
