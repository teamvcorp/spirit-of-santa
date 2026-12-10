/**
 * /parent/helpers (deed helpers H2, PIN): invite trusted helpers by email or by text from the parent's own phone,
 * see who is invited / active / switched off, switch them off or back on, change which children they may post for.
 * Never indexed. All the rules live in @repo/deeds/helpers; this page only shows and posts.
 */
import type { Metadata } from "next";
import { connection } from "next/server";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { listHelpers } from "@repo/deeds/helpers";
import { listKids } from "@repo/families/kids";
import { MAX_HELPERS_PER_FAMILY } from "@repo/lib/limits";
import { Alert } from "@repo/ui/alert";
import { Card } from "@repo/ui/card";
import { Link } from "@/i18n/navigation";
import { requireUnlockedPage } from "@/lib/parent";
import { HelperRow, InviteForm } from "./helper-forms";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Helpers.parent");
  return { title: t("title"), robots: { index: false, follow: false } };
}

async function Content() {
  await connection();
  const parent = await requireUnlockedPage("/parent/helpers");
  const [helpers, allKids, t] = await Promise.all([listHelpers(parent), listKids(parent), getTranslations("Helpers.parent")]);
  if (!helpers) return <Alert tone="error">{t("errors.notFound")}</Alert>;
  // The parent sees first names here (their own children); helpers themselves only ever see display names.
  const kids = allKids.filter((k) => k.registered).map((k) => ({ id: k.id, name: k.firstName }));
  const counted = helpers.filter((h) => h.status !== "off").length;
  return (
    <>
      <Card className="mb-6">
        <h2 className="mb-3 text-lg font-semibold">{t("inviteTitle")}</h2>
        {kids.length === 0 ? (
          <p className="text-muted">{t("noKids")}</p>
        ) : counted >= MAX_HELPERS_PER_FAMILY ? (
          <p className="text-muted">{t("limit", { max: MAX_HELPERS_PER_FAMILY })}</p>
        ) : (
          <InviteForm kids={kids} />
        )}
      </Card>
      <Card data-testid="helpers-list">
        <h2 className="mb-1 text-lg font-semibold">{t("listTitle")}</h2>
        {helpers.length === 0 ? (
          <p className="text-muted">{t("none")}</p>
        ) : (
          <ul className="flex flex-col divide-y divide-foreground/10">
            {helpers.map((h) => (
              <HelperRow key={h.id} helper={h} kids={kids} />
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}

export default async function HelpersPage() {
  const t = await getTranslations("Helpers.parent");
  return (
    <main className="mx-auto w-full max-w-2xl flex-1 p-6">
      <Link href="/parent" className="mb-4 inline-block text-sm underline underline-offset-4">
        ← {t("back")}
      </Link>
      <h1 className="mb-1 text-2xl font-bold">{t("title")}</h1>
      <p className="mb-6 text-muted">{t("intro")}</p>
      <Suspense fallback={null}>
        <Content />
      </Suspense>
    </main>
  );
}
