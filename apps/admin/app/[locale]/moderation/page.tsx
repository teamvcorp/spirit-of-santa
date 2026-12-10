/**
 * /moderation: an OPTIONAL spot-check of "Other" deed texts and family nicknames. Both are ALREADY shown on public
 * pages (the parent approved them; owner 2026-12-09: admins are never a gate, for deed texts and, same day, "yes
 * parents approve nicknames too"). Only the text and date are shown: no child or family details are needed to decide.
 * Deed texts have two lists: "not checked yet" ("Looks fine" / "Hide") and "Checked, still shown" (Hide only), so Hide
 * stays reachable after a mistaken "Looks fine" or a later complaint. An older deed text saved before the
 * parent-approval rule is marked "not shown yet" and gets "Approve" (that is what shows it, as its parent was promised).
 * Nicknames have THREE lists (review fix 2026-12-10, see aliasListFilter in @repo/deeds/moderation): shown and not
 * checked yet (NEWEST first, so the newest public nickname is never past the list cap), older ones waiting for an
 * admin's Approve, and checked-still-shown; plus a search box (GET ?nick=) so ANY public nickname can be found and
 * hidden, however many there are.
 */
import type { Metadata } from "next";
import { connection } from "next/server";
import { getFormatter, getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { requireRole } from "@repo/auth";
import { ALIAS_SEARCH_MAX, listAliases, listCheckedTexts, listPendingTexts, MODERATION_LIST_LIMIT, type PendingText } from "@repo/deeds/moderation";
import { buttonClass } from "@repo/ui/button";
import { authOptions } from "@/auth";
import { ReviewButtons } from "./review-buttons";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Moderation");
  return { title: t("title"), robots: { index: false, follow: false } };
}

/** A search param as one string (an array or missing → ""), cut to the longest possible nickname. */
const first = (v: string | string[] | undefined) => (typeof v === "string" ? v.trim().slice(0, ALIAS_SEARCH_MAX) : "");

/** Messages for an empty list (typed, so a missing key fails the type check). */
type EmptyKey = "empty" | "checkedEmpty" | "aliasesEmpty" | "waitingAliasesEmpty" | "checkedAliasesEmpty" | "aliasSearchNone";

async function Content({ searchParams }: { searchParams: PageProps<"/[locale]/moderation">["searchParams"] }) {
  await connection();
  await requireRole(authOptions, "admin");
  const nick = first((await searchParams).nick);
  const [rows, checked, aliases, waitingAliases, checkedAliases, t, format] = await Promise.all([
    listPendingTexts(),
    listCheckedTexts(),
    listAliases("public", nick),
    listAliases("waiting", nick),
    listAliases("checked", nick),
    getTranslations("Moderation"),
    getFormatter(),
  ]);
  const when = (d: Date) => format.dateTime(new Date(d), { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  // kind: "deed" | "alias" = what the item is; checkedList = it was already marked "Looks fine" (still public, Hide only).
  const list = (items: PendingText[], kind: "deed" | "alias", checkedList: boolean, testId: string, emptyKey: EmptyKey, moreKey: "moreWaiting" | "aliasMore" = "moreWaiting") =>
    items.length === 0 ? (
      <p className="text-muted">{t(emptyKey)}</p>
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
        {items.length >= MODERATION_LIST_LIMIT && <p className="mt-2 text-sm text-muted">{t(moreKey, { count: MODERATION_LIST_LIMIT })}</p>}
      </>
    );
  // With a search, an empty list says "none match" (not "nothing here"), so the admin doesn't think the list is empty.
  const aliasEmpty = (key: EmptyKey): EmptyKey => (nick ? "aliasSearchNone" : key);
  return (
    <div className="flex flex-col gap-8">
      <section>
        <h2 className="mb-1 text-lg font-semibold">{t("deedTexts")}</h2>
        <p className="mb-3 text-sm text-muted">{t("deedTextsIntro")}</p>
        {list(rows, "deed", false, "moderation-list", "empty")}
      </section>
      <section>
        <h2 className="mb-1 text-lg font-semibold">{t("checkedTexts")}</h2>
        <p className="mb-3 text-sm text-muted">{t("checkedTextsIntro")}</p>
        {list(checked, "deed", true, "checked-list", "checkedEmpty")}
      </section>
      <section>
        <h2 className="mb-1 text-lg font-semibold">{t("aliases")}</h2>
        <p className="mb-3 text-sm text-muted">{t("aliasesIntro")}</p>
        {/* Plain GET form: works before JavaScript; the search lives in the URL. It narrows all three nickname lists. */}
        <form method="get" className="mb-4 flex flex-wrap items-end gap-3" data-testid="alias-search">
          <label className="flex flex-col gap-1 text-sm font-medium">
            {t("aliasSearchLabel")}
            <input name="nick" type="search" defaultValue={nick} maxLength={ALIAS_SEARCH_MAX} className="min-h-11 rounded-lg border border-input bg-background px-3" />
          </label>
          <button type="submit" className={buttonClass()}>
            {t("aliasSearch")}
          </button>
        </form>
        {nick && <p className="mb-3 text-sm text-muted">{t("aliasSearchShowing", { text: nick })}</p>}
        {list(aliases, "alias", false, "alias-list", aliasEmpty("aliasesEmpty"), "aliasMore")}
      </section>
      <section>
        <h2 className="mb-1 text-lg font-semibold">{t("waitingAliases")}</h2>
        <p className="mb-3 text-sm text-muted">{t("waitingAliasesIntro")}</p>
        {list(waitingAliases, "alias", false, "alias-waiting-list", aliasEmpty("waitingAliasesEmpty"))}
      </section>
      <section>
        <h2 className="mb-1 text-lg font-semibold">{t("checkedAliases")}</h2>
        <p className="mb-3 text-sm text-muted">{t("checkedAliasesIntro")}</p>
        {list(checkedAliases, "alias", true, "alias-checked-list", aliasEmpty("checkedAliasesEmpty"), "aliasMore")}
      </section>
    </div>
  );
}

export default async function ModerationPage(props: PageProps<"/[locale]/moderation">) {
  const t = await getTranslations("Moderation");
  return (
    <main className="mx-auto w-full max-w-3xl flex-1 p-6">
      <h1 className="mb-1 text-2xl font-bold">{t("title")}</h1>
      <p className="mb-6 text-muted">{t("intro")}</p>
      <Suspense fallback={<p className="text-muted">{t("loading")}</p>}>
        <Content searchParams={props.searchParams} />
      </Suspense>
    </main>
  );
}
