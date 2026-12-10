/**
 * /helper/accept?token=… (deed helpers H2): opened from the invite email, or from the text the PARENT sent from their
 * own phone. GET only LOOKS at the invite (peek): email scanners pre-fetch links, so opening it must change nothing.
 * The helper's button press (POST) accepts. Public, never indexed, no referrer (the token is in the URL). Says
 * "a Spirit of Santa family": no family name, no children's names before they accept.
 */
import type { Metadata } from "next";
import { headers } from "next/headers";
import { connection } from "next/server";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { peekHelperInvite } from "@repo/deeds/helpers";
import { publicLimit } from "@repo/deeds/public";
import { Alert } from "@repo/ui/alert";
import { Card } from "@repo/ui/card";
import { AcceptForm } from "./accept-form";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Helpers.accept");
  return { title: t("title"), robots: { index: false, follow: false }, referrer: "no-referrer" };
}

async function Content({ searchParams }: { searchParams: PageProps<"/[locale]/helper/accept">["searchParams"] }) {
  await connection();
  const t = await getTranslations("Helpers.accept");
  if (!(await publicLimit(await headers(), "helper-view", 60))) return <Alert tone="error">{t("errors.rateLimited")}</Alert>;
  const raw = (await searchParams).token;
  const token = typeof raw === "string" ? raw.slice(0, 100) : "";
  const invite = await peekHelperInvite(token);
  if (!invite) return <Alert tone="error">{t("invalid")}</Alert>;
  return (
    <div className="flex flex-col gap-4">
      <p className="text-lg font-semibold" data-testid="helper-hello">
        {t("hello", { name: invite.helperName })}
      </p>
      <p>{t("intro")}</p>
      <div>
        <h2 className="mb-2 font-semibold">{t("what")}</h2>
        <ul className="flex list-disc flex-col gap-1 pl-5 text-sm">
          {(["point1", "point2", "point3", "point4", "point5"] as const).map((k) => (
            <li key={k}>{t(k)}</li>
          ))}
        </ul>
      </div>
      <AcceptForm token={token} email={invite.email} />
    </div>
  );
}

export default async function HelperAcceptPage({ searchParams }: PageProps<"/[locale]/helper/accept">) {
  const t = await getTranslations("Helpers.accept");
  return (
    <main className="mx-auto w-full max-w-lg flex-1 p-6">
      <Card>
        <h1 className="mb-4 text-2xl font-bold">{t("title")}</h1>
        <Suspense fallback={null}>
          <Content searchParams={searchParams} />
        </Suspense>
      </Card>
    </main>
  );
}
