/**
 * /moderation: an OPTIONAL spot-check of "Other" deed texts, which are ALREADY shown on public QR pages (the parent
 * approved them; owner 2026-12-09: admins are never a gate), plus family nicknames, which DO wait for an admin here.
 * Only the text and date are shown: no child or family details are needed to decide.
 * Review fix: a "Checked, still shown" list keeps Hide reachable after "Looks fine" (a mistaken click or a later
 * complaint), and older texts saved before the parent-approval rule are marked "not shown yet" (Approve shows them).
 */
import type { Metadata } from "next";
import { connection } from "next/server";
import { getFormatter, getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { requireRole } from "@repo/auth";
import { listCheckedTexts, listPendingAliases, listPendingTexts, MODERATION_LIST_LIMIT } from "@repo/deeds/moderation";
import { authOptions } from "@/auth";
import { ReviewButtons } from "./review-buttons";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Moderation");
  return { title: t("title"), robots: { index: false, follow: false } };
}

async function Content() {
  await connection();
  await requireRole(authOptions, "admin");
  const [rows, checked, aliases, t, format] = await Promise.all([listPendingTexts(), listCheckedTexts(), listPendingAliases(), getTranslations("Moderation"), getFormatter()]);
  const when = (d: Date) => format.dateTime(new Date(d), { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  // "deed" = not checked yet; "checked" = marked "Looks fine", still public, Hide only; "alias" = family nickname.
  const list = (items: typeof rows, kind: "deed" | "checked" | "alias", testId: string) =>
    items.length === 0 ? (
      <p className="text-muted">{t(kind === "checked" ? "checkedEmpty" : "empty")}</p>
    ) : (
      <>
      <ul className="flex flex-col divide-y divide-foreground/10 rounded-2xl border border-foreground/15" data-testid={testId}>
        {items.map((r) => (
          <li key={r.id} className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="whitespace-pre-line">{r.text}</p>
              <p className="text-sm text-muted">{when(r.createdAt)}</p>
              {kind === "deed" && r.shown === false && (
                <p className="text-sm font-medium text-danger" data-testid="not-shown-yet">
                  {t("notShownYet")}
                </p>
              )}
            </div>
            <ReviewButtons id={r.id} kind={kind === "alias" ? "alias" : "deed"} hideOnly={kind === "checked"} gate={kind === "deed" && r.shown === false} />
          </li>
        ))}
      </ul>
      {items.length >= MODERATION_LIST_LIMIT && <p className="mt-2 text-sm text-muted">{t("moreWaiting", { count: MODERATION_LIST_LIMIT })}</p>}
      </>
    );
  return (
    <div className="flex flex-col gap-8">
      <section>
        <h2 className="mb-1 text-lg font-semibold">{t("deedTexts")}</h2>
        <p className="mb-3 text-sm text-muted">{t("deedTextsIntro")}</p>
        {list(rows, "deed", "moderation-list")}
      </section>
      <section>
        <h2 className="mb-1 text-lg font-semibold">{t("checkedTexts")}</h2>
        <p className="mb-3 text-sm text-muted">{t("checkedTextsIntro")}</p>
        {list(checked, "checked", "checked-list")}
      </section>
      <section>
        <h2 className="mb-1 text-lg font-semibold">{t("aliases")}</h2>
        <p className="mb-3 text-sm text-muted">{t("aliasesIntro")}</p>
        {list(aliases, "alias", "alias-list")}
      </section>
    </div>
  );
}

export default async function ModerationPage() {
  const t = await getTranslations("Moderation");
  return (
    <main className="mx-auto w-full max-w-3xl flex-1 p-6">
      <h1 className="mb-1 text-2xl font-bold">{t("title")}</h1>
      <p className="mb-6 text-muted">{t("intro")}</p>
      <Suspense fallback={<p className="text-muted">{t("loading")}</p>}>
        <Content />
      </Suspense>
    </main>
  );
}
