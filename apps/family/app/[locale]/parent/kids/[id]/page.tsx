import type { Metadata } from "next";
import { connection } from "next/server";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { Card } from "@repo/ui/card";
import { ScrollToSnap } from "./scroll-to-snap";
import { notFound } from "next/navigation";
import { getKid } from "@repo/families/kids";
import { birthYearRange } from "@repo/families/schemas";
import { Link } from "@/i18n/navigation";
import { requireUnlockedPage } from "@/lib/parent";
import { KidForm } from "../../parent-forms";
import { getLocale } from "next-intl/server";
import { parentSnapView } from "@repo/families/photo-gifts";
import { formatLongDate } from "@repo/lib/format";
import { PHOTO_GIFT_RETENTION_DAYS } from "@repo/lib/limits";
import { SnapMaxForm, SnapOptInForm } from "./snap-forms";
import { PublicAsksForm } from "./sharing-form";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Parent");
  // Private pages: never indexed.
  return { title: t("editTitle"), robots: { index: false, follow: false } };
}

async function Guarded({ params }: { params: PageProps<"/[locale]/parent/kids/[id]">["params"] }) {
  await connection();
  const { id } = await params;
  const parent = await requireUnlockedPage(`/parent/kids/${id}`);
  const kid = await getKid(parent, id);
  if (!kid) notFound(); // other families' kids look the same as missing ones
  const { min, max } = birthYearRange();
  return <KidForm id={kid.id} initial={{ firstName: kid.firstName, birthYear: String(kid.birthYear), displayName: kid.displayName, itemCap: String(kid.itemCap) }} minYear={min} maxYear={max} />;
}

/**
 * Snap a Gift (S4): this child's opt-in + optional highest price. Shown only while the kill switch is ON (off = the
 * feature doesn't exist for families). The consent text sits right above the switch.
 */
async function SnapCard({ params }: { params: PageProps<"/[locale]/parent/kids/[id]">["params"] }) {
  await connection();
  const { id } = await params;
  const parent = await requireUnlockedPage(`/parent/kids/${id}`);
  const view = await parentSnapView(parent);
  const kid = view.kids.find((k) => k.id === id);
  if (!view.switchOn || !kid) return null;
  const [t, locale] = await Promise.all([getTranslations("Snap.parent"), getLocale()]);
  return (
    <Card id="snap" className="mt-6 scroll-mt-6" data-testid="snap-card">
      <ScrollToSnap />
      <h2 className="mb-2 text-lg font-semibold">{t("title")}</h2>
      <p className="mb-2 text-sm">{t("intro", { name: kid.firstName })}</p>
      {/* The notice the opt-in records (PHOTO_GIFTS_CONSENT_VERSION: bump it whenever this wording changes). S7: + what is
          kept and for how long, Kids' favorites, and a link to the full Privacy Policy section. PENDING LAWYER REVIEW. */}
      <p className="mb-2 text-sm text-muted" data-testid="snap-consent">{t("consent", { days: PHOTO_GIFT_RETENTION_DAYS })}</p>
      <p className="mb-4 text-sm">
        <Link href="/privacy#snap" className="underline underline-offset-4" data-testid="snap-privacy-link">
          {t("privacyLink")}
        </Link>
      </p>
      <SnapOptInForm kidId={kid.id} name={kid.firstName} optedIn={kid.optedIn} stale={kid.needsReconsent} since={kid.since ? formatLongDate(kid.since, locale, "long") : ""} />
      <hr className="my-5 border-foreground/10" />
      <SnapMaxForm kidId={kid.id} max={kid.maxCents === null ? "" : (kid.maxCents / 100).toFixed(2)} />
    </Card>
  );
}

/**
 * Deed helpers H4: may people holding this child's donation link ask for a good deed (and does the child's page show a
 * Share button)? ON by default; only for registered children (only they have a donation link).
 */
async function SharingCard({ params }: { params: PageProps<"/[locale]/parent/kids/[id]">["params"] }) {
  await connection();
  const { id } = await params;
  const parent = await requireUnlockedPage(`/parent/kids/${id}`);
  const kid = await getKid(parent, id);
  if (!kid?.registered) return null;
  const t = await getTranslations("DeedOffers.sharing");
  return (
    <Card className="mt-6" data-testid="sharing-card">
      <h2 className="mb-2 text-lg font-semibold">{t("title")}</h2>
      <PublicAsksForm kidId={kid.id} name={kid.firstName} on={kid.publicAsks} />
    </Card>
  );
}

export default async function EditKidPage(props: PageProps<"/[locale]/parent/kids/[id]">) {
  const t = await getTranslations("Parent");
  return (
    <main className="mx-auto w-full max-w-lg flex-1 p-6">
      <Link href="/parent" className="mb-4 inline-block text-sm underline underline-offset-4">
        ← {t("back")}
      </Link>
      <Card>
        <h1 className="mb-4 text-2xl font-bold">{t("editTitle")}</h1>
        <Suspense fallback={null}>
          <Guarded params={props.params} />
        </Suspense>
      </Card>
      <Suspense fallback={null}>
        <SharingCard params={props.params} />
      </Suspense>
      <Suspense fallback={null}>
        <SnapCard params={props.params} />
      </Suspense>
    </main>
  );
}
