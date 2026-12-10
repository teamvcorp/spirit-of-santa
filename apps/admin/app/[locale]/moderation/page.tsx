/**
 * /moderation: an OPTIONAL spot-check of "Other" deed texts and family nicknames. Both are ALREADY shown on public
 * pages (the parent approved them; owner 2026-12-09: admins are never a gate, for deed texts and, same day, "yes
 * parents approve nicknames too"). Only the text and date are shown: no child or family details are needed to decide.
 * Each kind has two lists: "not checked yet" ("Looks fine" / "Hide") and "Checked, still shown" (Hide only), so Hide
 * stays reachable after a mistaken "Looks fine" or a later complaint. Items saved before the parent-approval rule are
 * marked "not shown yet" / "waiting for you" and get "Approve" (that is what shows them, as their parent was promised).
 */
import type { Metadata } from "next";
import { connection } from "next/server";
import { getFormatter, getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { requireRole } from "@repo/auth";
import { listCheckedAliases, listCheckedTexts, listPendingAliases, listPendingTexts, MODERATION_LIST_LIMIT, type PendingText } from "@repo/deeds/moderation";
import { authOptions } from "@/auth";
import { ReviewButtons } from "./review-buttons";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Moderation");
  return { title: t("title"), robots: { index: false, follow: false } };
}

async function Content() {
  await connection();
  await requireRole(authOptions, "admin");
  const [rows, checked, aliases, checkedAliases, t, format] = await Promise.all([
    listPendingTexts(),
    listCheckedTexts(),
    listPendingAliases(),
    listCheckedAliases(),
    getTranslations("Moderation"),
    getFormatter(),
  ]);
  const when = (d: Date) => format.dateTime(new Date(d), { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  // kind: "deed" | "alias" = what the item is; checkedList = it was already marked "Looks fine" (still public, Hide only).
  const list = (items: PendingText[], kind: "deed" | "alias", checkedList: boolean, testId: string) =>
    items.length === 0 ? (
      <p className="text-muted">{t(!checkedList ? "empty" : kind === "alias" ? "checkedAliasesEmpty" : "checkedEmpty")}</p>
    ) : (
      <>
        <ul className="flex flex-col divide-y divide-foreground/10 rounded-2xl border border-foreground/15" data-testid={testId}>
          {items.map((r) => {
            // An older item (saved before the parent-approval rule) that is NOT public yet: the admin's Approve shows it.
            const waiting = !checkedList && r.shown === false;
            return (
              <li key={r.id} className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <p className="whitespace-pre-line">{r.text}</p>
                  <p className="text-sm text-muted">{when(r.createdAt)}</p>
                  {waiting && (
                    <p className="text-sm font-medium text-danger" data-testid="not-shown-yet">
                      {t(kind === "alias" ? "aliasNotShownYet" : "notShownYet")}
                    </p>
                  )}
                </div>
                <ReviewButtons id={r.id} kind={kind} hideOnly={checkedList} gate={waiting} seen={kind === "alias" ? r.text : undefined} />
              </li>
            );
          })}
        </ul>
        {items.length >= MODERATION_LIST_LIMIT && <p className="mt-2 text-sm text-muted">{t("moreWaiting", { count: MODERATION_LIST_LIMIT })}</p>}
      </>
    );
  return (
    <div className="flex flex-col gap-8">
      <section>
        <h2 className="mb-1 text-lg font-semibold">{t("deedTexts")}</h2>
        <p className="mb-3 text-sm text-muted">{t("deedTextsIntro")}</p>
        {list(rows, "deed", false, "moderation-list")}
      </section>
      <section>
        <h2 className="mb-1 text-lg font-semibold">{t("checkedTexts")}</h2>
        <p className="mb-3 text-sm text-muted">{t("checkedTextsIntro")}</p>
        {list(checked, "deed", true, "checked-list")}
      </section>
      <section>
        <h2 className="mb-1 text-lg font-semibold">{t("aliases")}</h2>
        <p className="mb-3 text-sm text-muted">{t("aliasesIntro")}</p>
        {list(aliases, "alias", false, "alias-list")}
      </section>
      <section>
        <h2 className="mb-1 text-lg font-semibold">{t("checkedAliases")}</h2>
        <p className="mb-3 text-sm text-muted">{t("checkedAliasesIntro")}</p>
        {list(checkedAliases, "alias", true, "alias-checked-list")}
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
