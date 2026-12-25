/**
 * /fulfilment/labels (Snap a Gift S3; owner 2026-12-15 update): printable INTERNAL sort labels for gifts Spirit of
 * Santa bought online (house store), bought or received but not yet sent on. Admin only (requireRole: MFA admins).
 *
 * A label = numbered ref + its SoS- note, family name, child's first name, the item, and (owner 2026-12-15) the FULL
 * delivery address, sorted by state, then family, then child, then ref, so packers can work state by state. Families
 * without an address print last ("Address not given yet"). The retailer never sees any of it: its order carries only
 * SoS-<ref>, which is how a package is matched to its label when it arrives.
 *
 * PRIVACY (child's first name + home address on paper):
 *  - addresses are decrypted only by houseSortLabels → deliveryAddresses (@repo/wishlists/fulfilment), which audits
 *    "family.address_view" for this admin and never logs an address;
 *  - the page is DYNAMIC: `connection()` + the session check make Next send `Cache-Control: private, no-store`, so no
 *    browser or CDN cache keeps a copy; the static shell (heading, warning) holds no personal data;
 *  - the intro warns to keep printed sheets in the warehouse and shred spares.
 *
 * Plain HTML + print CSS (no PDF library: owner rule "no new dependencies"). The small <style> below only hides the
 * site header while printing THIS page (the CSP allows inline styles), so other pages print as before.
 */
import type { Metadata } from "next";
import { connection } from "next/server";
import { getFormatter, getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { requireRole } from "@repo/auth";
import { retailerOrderNote } from "@repo/lib/photo-gifts";
import { houseSortLabels, type SortLabel } from "@repo/wishlists/fulfilment";
import { authOptions } from "@/auth";
import { Link } from "@/i18n/navigation";
import { PrintButton } from "./print-button";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("SortLabels");
  return { title: t("title"), robots: { index: false, follow: false } };
}

const PRINT_CSS = "@media print { header { display: none !important; } }";

/** The address block of one label: the lines, or why there are none (deleted families show their own note). */
function AddressBlock({ label, missing, unreadable, asOf }: { label: SortLabel; missing: string; unreadable: string; asOf: string }) {
  if (label.address === null) return null;
  if (label.address === "missing") return <p className="font-semibold" data-address="missing">{missing}</p>;
  if (label.address === "unreadable") return <p className="font-semibold" data-address="unreadable">{unreadable}</p>;
  // <address> = the right element for contact details; not-italic keeps it readable on paper.
  return (
    <address className="not-italic leading-snug" data-address="ok" data-state={label.state ?? ""}>
      {label.address.map((line, i) => (
        <span key={i} className="block">
          {line}
        </span>
      ))}
      {/* Gifts wait months: say how old this address is (the intro sends packers to "To send" for the latest). */}
      <span className="block text-sm" data-testid="address-as-of">
        {asOf}
      </span>
    </address>
  );
}

async function Labels() {
  await connection();
  const admin = await requireRole(authOptions, "admin");
  const [{ labels, total, limit }, t, format] = await Promise.all([houseSortLabels(admin.id), getTranslations("SortLabels"), getFormatter()]);
  // Review 2026-12-15: a label printed in June may be shipped in December. Each address says when the parent saved it;
  // an older record without that date says when the sheet was printed instead.
  const day = (d: Date) => format.dateTime(new Date(d), { year: "numeric", month: "short", day: "numeric" });
  const printed = t("printedOn", { date: day(new Date()) });
  const asOf = (l: SortLabel) => (l.addressAsOf ? t("addressAsOf", { date: day(l.addressAsOf) }) : printed);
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
              <AddressBlock label={l} missing={t("addressMissing")} unreadable={t("addressUnreadable")} asOf={asOf(l)} />
              {l.surprise && <p className="font-semibold">{t("surprise")}</p>}
              {/* Gift wrapping (owner 2026-12-25): from the snapshot taken at full funding. A surprise keeps its own line above. */}
              {(l.wrap || !l.surprise) && (
                <p className={l.wrap ? "text-lg font-bold" : "text-sm"} data-testid="label-wrap" data-wrap={l.wrap ? "yes" : "no"}>
                  {t(l.wrap ? "wrap" : "noWrap")}
                </p>
              )}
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
        <p className="mb-2 text-muted">{t("intro")}</p>
        <p className="mb-2 text-muted" data-testid="labels-check-send">
          {t("checkToSend")}
        </p>
        <p className="mb-6 font-semibold" role="note" data-testid="labels-warning">
          {t("warning")}
        </p>
      </div>
      <Suspense fallback={null}>
        <Labels />
      </Suspense>
    </main>
  );
}
