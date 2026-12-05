/**
 * /fulfilment/labels (Snap a Gift S3): printable INTERNAL sort labels for gifts Spirit of Santa bought online
 * (house store), bought or received but not yet sent on. Admin only.
 *
 * Owner default (docs/plans/photo-gifts.md): a label = ref + family name + child's first name (+ the item, so the
 * packer can check the box). The retailer never sees any of it: its order carries only SoS-<ref>, which is how a
 * package is matched to its label when it arrives.
 *
 * Plain HTML + print CSS (no PDF library: owner rule "no new dependencies"). The small <style> below only hides the
 * site header while printing THIS page (the CSP allows inline styles), so other pages print as before.
 */
import type { Metadata } from "next";
import { connection } from "next/server";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { requireRole } from "@repo/auth";
import { retailerOrderNote } from "@repo/lib/photo-gifts";
import { houseSortLabels } from "@repo/wishlists/fulfilment";
import { authOptions } from "@/auth";
import { Link } from "@/i18n/navigation";
import { PrintButton } from "./print-button";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("SortLabels");
  return { title: t("title"), robots: { index: false, follow: false } };
}

const PRINT_CSS = "@media print { header { display: none !important; } }";

async function Labels() {
  await connection();
  await requireRole(authOptions, "admin");
  const [{ labels, total, limit }, t] = await Promise.all([houseSortLabels(), getTranslations("SortLabels")]);
  return (
    <>
      <style>{PRINT_CSS}</style>
      <div className="mb-4 flex flex-wrap items-center gap-4 print:hidden">
        <PrintButton label={t("print")} />
        {total > limit && <p className="text-sm font-semibold">{t("capped", { shown: limit, total })}</p>}
      </div>
      {labels.length === 0 ? (
        <p className="text-muted print:hidden">{t("none")}</p>
      ) : (
        // Two labels across on paper; each one never splits over a page break. On paper the label is black on white
        // whatever the screen theme (a dark-mode admin would otherwise print light text): print-only colours on purpose.
        <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 print:grid-cols-2 print:gap-2" data-testid="labels">
          {labels.map((l) => (
            <li
              key={l.id}
              data-ref={l.ref}
              className="flex break-inside-avoid flex-col gap-1 rounded-lg border-2 border-dashed border-foreground/40 bg-surface p-4 text-foreground print:border-black print:bg-white print:text-black"
            >
              <p className="font-mono text-2xl font-bold">
                {t("ref")} {l.ref} <span className="text-base font-semibold">({retailerOrderNote(l.ref)})</span>
              </p>
              {l.familyDeleted ? (
                <p className="font-semibold">{t("familyDeleted")}</p>
              ) : (
                <>
                  <p className="text-lg font-semibold">{t("family", { family: l.familyName })}</p>
                  <p className="text-lg">{t("kid", { kid: l.kidName })}</p>
                </>
              )}
              <p>{l.itemName}</p>
              {l.surprise && <p className="font-semibold">{t("surprise")}</p>}
              <p className="text-sm text-muted print:text-black" data-stage={l.stage}>
                {t(l.stage)}
              </p>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export default async function SortLabelsPage() {
  const t = await getTranslations("SortLabels");
  return (
    <main className="mx-auto w-full max-w-4xl flex-1 p-6 print:max-w-none print:p-0">
      <div className="print:hidden">
        <Link href="/fulfilment" className="mb-4 inline-block text-sm underline underline-offset-4">
          ← {t("back")}
        </Link>
        <h1 className="mb-2 text-2xl font-bold">{t("title")}</h1>
        <p className="mb-6 text-muted">{t("intro")}</p>
      </div>
      <Suspense fallback={null}>
        <Labels />
      </Suspense>
    </main>
  );
}
