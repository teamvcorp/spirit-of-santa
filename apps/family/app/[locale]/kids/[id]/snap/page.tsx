/**
 * /kids/<id>/snap: "Snap a gift" (docs/plans/snap-simple.md). The CHILD's own page (no PIN, owner 2026-12-05): same access
 * as the child's other pages. Three steps, cheapest first: 1. search the gifts we already have (our own database),
 * 2. scan the barcode, 3. send a link to the present's page. No picture is taken or sent, and no AI is involved.
 * Owner 2026-12-25: this page is also reachable in the closed week (Dec 26 - 31) for a child who may snap early
 * (<SeasonGate earlySnap>, an allow-list). The request is then for NEXT Christmas: the page says so and shows no
 * "last day". Step 1 stays: the gift shop can be looked at all year (owner 2026-12-26).
 */
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { getLocale, getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { snapStatus } from "@repo/families/photo-gifts";
import { formatLongDate } from "@repo/lib/format";
import { normalizeObjectId } from "@repo/lib/ids";
import { startOfDayInZone } from "@repo/lib/season";
import { Alert } from "@repo/ui/alert";
import { buttonClass } from "@repo/ui/button";
import { Card } from "@repo/ui/card";
import { TextField } from "@repo/ui/text-field";
import { getPathname, Link } from "@/i18n/navigation";
import { requireParent } from "@/lib/parent";
import { SeasonGate } from "@/components/season-gate";
import { SnapForm } from "./snap-form";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Snap");
  return { title: t("title"), robots: { index: false, follow: false } };
}

async function Content({ params }: { params: PageProps<"/[locale]/kids/[id]/snap">["params"] }) {
  await connection();
  const kidId = normalizeObjectId((await params).id);
  if (!kidId) notFound();
  const parent = await requireParent();
  const status = await snapStatus(parent, kidId);
  if (!status) notFound(); // another family's child looks the same as a missing one
  const [t, locale] = await Promise.all([getTranslations("Snap"), getLocale()]);
  return (
    <Card>
      <h1 className="mb-2 text-2xl font-bold">{t("title")}</h1>
      <p className="mb-2">{t("intro")}</p>
      {/* "tooMany" and "full" are NOT errors and keep the form on screen: both are what a child sees right after a
          SUCCESSFUL scan, so the answer must stay. Only off / closed replace the form. */}
      {status.block === "off" || status.block === "closed" ? (
        <Alert tone="error">
          <span data-testid="snap-blocked" data-block={status.block}>
            {t(`errors.${status.block}`)}
          </span>
        </Alert>
      ) : (
        <>
          <section className="mb-6 flex flex-col gap-3" aria-labelledby="snap-search">
            <h2 id="snap-search" className="text-lg font-semibold">{t("searchTitle")}</h2>
            {/* A plain GET form to the gift page's own search (works without JavaScript). */}
            <form method="get" action={getPathname({ href: `/kids/${kidId}/gifts`, locale })} role="search" className="flex flex-wrap items-end gap-3">
              <TextField label={t("searchLabel")} name="q" type="search" required maxLength={60} className="max-w-md grow" />
              <button type="submit" className={buttonClass("secondary")}>{t("searchGo")}</button>
            </form>
          </section>
          <SnapForm kidId={kidId} leftToday={status.leftToday} paused={status.block === "tooMany" || status.block === "full" ? status.block : status.leftToday === 0 ? "limit" : null} />
          {status.early ? (
            <p className="mt-4 text-sm font-semibold" data-testid="snap-early-note">
              {t("early.note")}
            </p>
          ) : (
            <p className="mt-4 text-sm text-muted">{t("lastDay", { date: formatLongDate(startOfDayInZone(status.lastDay), locale) })}</p>
          )}
        </>
      )}
      {/* Owner wording (EN+ES), always on the snap screen. Small print UNDER the buttons since 2026-12-26: in bold at the
          top it read like an answer to the picture ("this item cannot be a present"). */}
      <p className="mt-4 text-sm text-muted" data-testid="snap-disclosure">
        {t("disclosure")}
      </p>
      <p className="mt-2 text-sm text-muted">{t("privacy")}</p>
      <Link href={`/kids/${kidId}#wishlist`} className="mt-4 inline-block text-sm underline underline-offset-4">
        ← {status.early ? t("early.back") : t("back")}
      </Link>
    </Card>
  );
}

export default async function SnapPage(props: PageProps<"/[locale]/kids/[id]/snap">) {
  return (
    <main className="mx-auto w-full max-w-2xl flex-1 p-6">
      {/* earlySnap = this page's entry on the closed-week allow-list (season-gate.tsx): same content, early words. */}
      <SeasonGate earlySnap={{ params: props.params }}>
        <Suspense fallback={null}>
          <Content params={props.params} />
        </Suspense>
      </SeasonGate>
    </main>
  );
}
