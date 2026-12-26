/**
 * /photo-gifts (Snap a Gift S5): the elves' queue. Admin only (requireRole here AND in every action).
 *  1. Waiting for the elves (pending_admin), oldest first: what the child asked for (a barcode, or a link their parent
 *     approved), the child's AGE (never a name: plan §7, S5 review), how long it has waited, the child's BACKED Christmas
 *     Magic. A link to one of our stores is ready to buy; otherwise "Search the stores" suggests pages (AI, costs money, so
 *     only when an admin asks). The admin checks and approves (the server prices it) or closes it with a reason.
 *  2. Waiting for a parent's Yes (close matches).
 *  3. Priced, waiting for Christmas Magic (retried daily; "Try adding now"; an old price must be re-priced).
 *  4. Closed in the last 7 days (where each one ended up).
 * Barcode tick: when an approval's "save this barcode" tick saved nothing, lists 2 – 4 say so on that request's row
 * (read back from the approval's audit row: adminPhotoGiftQueue `barcodeNote`).
 * Owner 2026-12-25: from Dec 26 children snap for NEXT Christmas. Those rows are marked "For next Christmas"; they can be
 * found and priced in the closed week, but the server only parks them (nothing is added before the new season opens).
 */
import type { Metadata } from "next";
import { connection } from "next/server";
import { getLocale, getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { requireRole } from "@repo/auth";
import { barcodeHolders } from "@repo/families/elf-shop";
import { adminPhotoGiftQueue, type AdminQueueRow } from "@repo/families/photo-gift-admin";
import { formatCents, formatPoints } from "@repo/lib/format";
import { intlLocale } from "@repo/lib/locales";
import { PHOTO_GIFT_LISTING_DAYS } from "@repo/lib/limits";
import { barcodeOnlyUpc, checkedBarcode, retailerName } from "@repo/lib/photo-gifts";
import { itemPriceCentsToCentipoints } from "@repo/lib/points";
import { Alert } from "@repo/ui/alert";
import { Card } from "@repo/ui/card";
import { authOptions } from "@/auth";
import { RejectForm, RequestTools, RetryButton } from "./forms";

/** "Find it" can take a few minutes (web search, resumed up to 3 times): the Server Actions on this page need it. */
export const maxDuration = 300;

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("PhotoGifts");
  return { title: t("title"), robots: { index: false, follow: false } };
}

async function Content() {
  await connection();
  await requireRole(authOptions, "admin");
  const [q, t] = await Promise.all([adminPhotoGiftQueue(), getTranslations("PhotoGifts")]);
  const numbers = intlLocale(await getLocale());
  const magic = (cp: number) => formatPoints(cp, numbers);
  const pending = q.rows.filter((r) => r.status === "pending_admin");
  const parent = q.rows.filter((r) => r.status === "pending_parent");
  const ready = q.rows.filter((r) => r.status === "ready_needs_magic");
  // Barcode on Elf Shop items (docs/plans/upc-match.md): which waiting barcodes are ALREADY on a shop item? Told on the
  // row before the admin decides (a note after approving would be lost: the row leaves this list). One read for all rows.
  const held = await barcodeHolders(pending.map((r) => r.ai.upc));
  const empty = <p className="text-muted">{t("none")}</p>;

  /** The facts every row shows. AI words are plain text (React escapes them); admin + parent only. */
  const facts = (r: AdminQueueRow) => (
    <div className="flex flex-col gap-1 text-sm">
      <p className="font-semibold" data-testid="who">{t("who", { age: r.kidAge ?? "?", days: r.ageDays })}</p>
      {/* An early snap (season not open yet): the age above is the child's age NEXT Christmas. */}
      {r.early && <p className="font-semibold" data-testid="early-snap">{t("early")}</p>}
      {/* Barcode first (2026-12-25): the checked number from the child's picture. One number = one exact product. */}
      {r.ai.upc && (
        <p className="font-semibold" data-testid="ai-upc" data-upc={r.ai.upc}>
          {t("barcode", { upc: r.ai.upc })}
        </p>
      )}
      {r.status === "pending_admin" && r.ai.upc && held.get(checkedBarcode(r.ai.upc) ?? "") && (
        // The shop item's name is admin-typed text (React escapes it). Admin page only.
        <p className="font-semibold" data-testid="barcode-held" data-item={held.get(checkedBarcode(r.ai.upc) ?? "")!.id}>
          {t("barcodeHeld", { name: held.get(checkedBarcode(r.ai.upc) ?? "")!.name })}
        </p>
      )}
      {/* The admin ticked "save this barcode" when approving and NOTHING was saved: said here, on the row the request
          moved to, because the approve form left the page with the approval (review 2026-12-26). An enum → a fixed
          sentence; no number. */}
      {r.barcodeNote && (
        <p className="font-semibold text-berry" data-testid="barcode-note" data-outcome={r.barcodeNote}>
          {t(`barcodeBound.${r.barcodeNote}`)}
        </p>
      )}
      {r.ai.upcTitle && (
        <p data-testid="ai-upc-title">{t("barcodeSays", { product: [r.ai.upcBrand, r.ai.upcTitle].filter(Boolean).join(" ") })}</p>
      )}
      {r.ai.upc && barcodeOnlyUpc(r.ai.productName) && (
        <p className="font-semibold text-berry" data-testid="ai-barcode-only">
          {t("barcodeOnly")}
        </p>
      )}
      {/* The AI never refuses a product (owner 2026-12-26): it only warns here, and the admin decides. */}
      {r.ai.flag && (
        <p className="font-semibold text-berry" data-testid="ai-flag" data-flag={r.ai.flag}>
          {t("aiFlag", { kind: t(`aiFlags.${r.ai.flag}`) })}
        </p>
      )}
      <p data-testid="ai-product">{t("aiProduct", { product: [r.ai.brand, r.ai.productName].filter(Boolean).join(" ") })}</p>
      {r.page && (
        // The page the child found it on. ANY website: a link only for our own stores, plain text for the rest.
        <p data-testid="page-link" data-ours={r.page.ours}>
          {t("pageFrom", { host: r.page.host })} {r.page.priceCents !== null && t("candidatePrice", { price: formatCents(r.page.priceCents) })}{" "}
          {r.page.ours ? (
            <a href={r.page.url} target="_blank" rel="noreferrer noopener" className="underline">
              {t("openPage")}
            </a>
          ) : (
            <>
              <span className="break-all">{r.page.url}</span> <span className="font-semibold text-berry">{t("pageNotOurs")}</span>
            </>
          )}
        </p>
      )}
      {/* Older requests came from a picture an AI described; newer ones have nothing to say here. */}
      {(r.ai.category !== "other" || r.ai.ageGrade !== "unknown") && <p className="text-muted">{t("aiDetails", { category: r.ai.category, age: r.ai.ageGrade, confidence: r.ai.confidence })}</p>}
      {r.ai.visibleIdentifiers.length > 0 && <p className="text-muted">{t("identifiers", { ids: r.ai.visibleIdentifiers.join(", ") })}</p>}
      {r.ai.screenPhoto && <p className="text-muted">{t("screenPhoto")}</p>}
      {/* Early row: no magic figure (it would be LAST season's, which resets on Jan 1). */}
      {r.backedCentipoints !== null && <p data-testid="backed">{t("backed", { magic: magic(r.backedCentipoints) })}</p>}
      {r.parentMaxCents !== null && <p>{t("parentMax", { max: formatCents(r.parentMaxCents) })}</p>}
      {r.listing && (
        <p data-testid="listing">
          {t("listing", { title: r.listing.title, retailer: retailerName(r.listing.retailer), price: formatCents(r.listing.priceCents), list: formatCents(r.listing.listPriceCents), taxShip: formatCents(r.listing.taxShipCents) })} ·{" "}
          {r.listing.exactMatch ? t("exact") : t("close")}
        </p>
      )}
    </div>
  );

  return (
    <div className="flex flex-col gap-6">
      {!q.switchOn && <Alert tone="error">{t("switchOff")}</Alert>}
      {/* Closed week / Jan 1 reset wait: not an error, the elves can price early snaps (the server parks them). */}
      {!q.seasonOpen && (q.earlyWindow ? <Alert><span data-testid="early-window">{t("earlyWindow")}</span></Alert> : <Alert tone="error">{t("seasonShut")}</Alert>)}

      <Card data-testid="pending-admin">
        <h2 className="mb-3 text-lg font-semibold">{t("pendingTitle")}</h2>
        {pending.length === 0
          ? empty
          : (
            <ul className="flex flex-col gap-6">
              {pending.map((r) => (
                <li key={r.id} className="flex flex-col gap-3 border-t border-current/20 pt-4 first:border-0 first:pt-0" data-testid="photo-request" data-id={r.id}>
                  {facts(r)}
                  <RequestTools id={r.id} mode="approve" canFind={q.switchOn} upc={r.ai.upc} search={r.search} />
                  <RejectForm id={r.id} />
                </li>
              ))}
            </ul>
          )}
      </Card>

      <Card data-testid="pending-parent">
        <h2 className="mb-3 text-lg font-semibold">{t("parentTitle")}</h2>
        {parent.length === 0
          ? empty
          : (
            <ul className="flex flex-col gap-6">
              {parent.map((r) => (
                <li key={r.id} className="flex flex-col gap-3 border-t border-current/20 pt-4 first:border-0 first:pt-0" data-testid="photo-request" data-id={r.id}>
                  {facts(r)}
                  <RejectForm id={r.id} />
                </li>
              ))}
            </ul>
          )}
      </Card>

      <Card data-testid="ready">
        <h2 className="mb-3 text-lg font-semibold">{t("readyTitle")}</h2>
        {ready.length === 0
          ? empty
          : (
            <ul className="flex flex-col gap-6">
              {ready.map((r) => {
                // Price + the family's wrapping part: the sum the engine checks before it adds the gift.
                const need = r.listing ? itemPriceCentsToCentipoints(r.listing.priceCents + r.wrapCents) : 0;
                return (
                  <li key={r.id} className="flex flex-col gap-3 border-t border-current/20 pt-4 first:border-0 first:pt-0" data-testid="photo-request" data-id={r.id}>
                    {facts(r)}
                    {r.backedCentipoints !== null && <p className="text-sm" data-testid="needs">{t("needs", { magic: magic(need), backed: magic(r.backedCentipoints) })}{r.wrapCents > 0 && <> <span data-testid="needs-wrap">{t("needsWrap", { magic: magic(itemPriceCentsToCentipoints(r.wrapCents)) })}</span></>}</p>}
                    {r.listing?.stale ? (
                      <>
                        {/* Soft prices rule 8: an old price no longer blocks the add (it is checked before the gift is secured); re-pricing by hand is optional. */}
                        <Alert>{t("stale", { days: PHOTO_GIFT_LISTING_DAYS })}</Alert>
                        <RequestTools
                          id={r.id}
                          mode="reprice"
                          canFind={false}
                          seenItemId={r.itemId ?? undefined}
                          initial={{ retailer: r.listing.retailer ?? "", title: r.listing.title, titleEs: r.listing.titleEs, exactMatch: r.listing.exactMatch, shareFavorite: r.listing.shareFavorite }}
                        />
                      </>
                    ) : (
                      <RetryButton id={r.id} />
                    )}
                    <RejectForm id={r.id} />
                  </li>
                );
              })}
            </ul>
          )}
      </Card>

      <Card data-testid="recent">
        <h2 className="mb-3 text-lg font-semibold">{t("recentTitle")}</h2>
        {q.recent.length === 0
          ? empty
          : (
            <ul className="flex flex-col gap-2 text-sm">
              {q.recent.map((r) => (
                <li key={r.id} data-testid="recent-row" data-id={r.id} data-status={r.status} data-reason={r.reason ?? ""}>
                  <span className="font-semibold">{t(`status.${r.status}`)}</span>
                  {r.reason && <> ({t(`reasons.${r.reason}` as never)})</>} · {r.title || r.product}
                  {/* Same note as on the open rows: the barcode tick of this approval saved nothing, and why. */}
                  {r.barcodeNote && (
                    <>
                      {" · "}
                      <span className="text-berry" data-testid="barcode-note" data-outcome={r.barcodeNote}>
                        {t(`barcodeBound.${r.barcodeNote}`)}
                      </span>
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
      </Card>
    </div>
  );
}

export default async function PhotoGiftsPage() {
  const t = await getTranslations("PhotoGifts");
  return (
    <main className="mx-auto w-full max-w-4xl flex-1 p-6">
      <h1 className="mb-2 text-2xl font-bold">{t("title")}</h1>
      <p className="mb-6 text-muted">{t("intro")}</p>
      <Suspense fallback={null}>
        <Content />
      </Suspense>
    </main>
  );
}
