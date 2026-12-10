/**
 * Record a good deed for a kid (parent + PIN). Creates the deed and its single-use QR code.
 */
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { getLocale, getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { listDeedTypes, localized } from "@repo/deeds/catalog";
import { getKid } from "@repo/families/kids";
import { listKidBoard } from "@repo/deeds/offers";
import { formatLongDate } from "@repo/lib/format";
import { startOfDayInZone } from "@repo/lib/season";
import { Alert } from "@repo/ui/alert";
import { Card } from "@repo/ui/card";
import { Link } from "@/i18n/navigation";
import { requireUnlockedPage } from "@/lib/parent";
import { RecordDeedForm } from "./deed-form";
import { SeasonGate } from "@/components/season-gate";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Kid");
  return { title: t("recordTitle"), robots: { index: false, follow: false } };
}

async function Content({ params }: { params: PageProps<"/[locale]/kids/[id]/deed">["params"] }) {
  await connection();
  const { id } = await params;
  const parent = await requireUnlockedPage(`/kids/${id}/deed`);
  const [kid, types, t, locale] = await Promise.all([getKid(parent, id), listDeedTypes({ activeOnly: true }), getTranslations("Kid"), getLocale()]);
  if (!kid) notFound();
  if (!kid.registered) return <Alert>{t("notRegistered")}</Alert>;
  const deeds = types.map((d) => ({ id: d.id, title: localized(d.title, locale) ?? "", description: localized(d.description, locale) }));
  // H4 "From an offer": the same list the child's board shows (approved, not expired; never the place or contacts).
  const board = (await listKidBoard(parent, id, locale === "es" ? "es" : "en")) ?? [];
  const tb = await getTranslations("DeedOffers.board");
  const offers = board.map((o) => ({
    id: o.id,
    title: o.deed ?? tb("aDeed"),
    from: o.from.kind === "helper" ? tb("fromHelper", { name: o.from.name }) : tb("fromNeighbor"),
    when: tb("when", { date: formatLongDate(startOfDayInZone(o.when.day), locale === "es" ? "es" : "en"), part: tb(`parts.${o.when.part}`) }),
  }));
  return (
    <>
      <h1 className="mb-1 text-2xl font-bold">{t("recordTitle")}</h1>
      <p className="mb-6 text-muted">{t("recordIntro", { name: kid.firstName })}</p>
      <RecordDeedForm kidId={kid.id} deeds={deeds} offers={offers} />
    </>
  );
}

export default async function RecordDeedPage(props: PageProps<"/[locale]/kids/[id]/deed">) {
  const t = await getTranslations("Kid");
  return (
    <main className="mx-auto w-full max-w-xl flex-1 p-6">
      <Link href="/" className="mb-4 inline-block text-sm underline underline-offset-4">
        ← {t("back")}
      </Link>
      <SeasonGate>
        <Card>
          <Suspense fallback={null}>
            <Content params={props.params} />
          </Suspense>
        </Card>
      </SeasonGate>
    </main>
  );
}
