/**
 * /ask/confirm?token=… (deed helpers H3): opened from the "confirm your good-deed request" email. Shows one button;
 * the Server Action checks and uses the single-use link (this page gives no valid/invalid hint before acting, like
 * /news/confirm). Says nothing about the family or the child. Not indexed, and no referrer, so the token never leaks.
 */
import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { Card } from "@repo/ui/card";
import { ConfirmRequestForm } from "./confirm-form";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("DeedRequest.confirm");
  return { title: t("title"), robots: { index: false, follow: false }, referrer: "no-referrer" };
}

/** Reading searchParams is request-time data: kept in a Suspense hole so the page shell stays prerendered. */
async function TokenForm({ searchParams }: { searchParams: PageProps<"/[locale]/ask/confirm">["searchParams"] }) {
  const raw = (await searchParams).token;
  return <ConfirmRequestForm token={typeof raw === "string" ? raw.slice(0, 100) : ""} />;
}

export default async function ConfirmRequestPage({ searchParams }: PageProps<"/[locale]/ask/confirm">) {
  const t = await getTranslations("DeedRequest.confirm");
  return (
    <main className="flex flex-1 items-center justify-center p-6">
      <Card className="w-full max-w-sm">
        <h1 className="mb-4 text-2xl font-bold">{t("title")}</h1>
        <Suspense fallback={null}>
          <TokenForm searchParams={searchParams} />
        </Suspense>
      </Card>
    </main>
  );
}
