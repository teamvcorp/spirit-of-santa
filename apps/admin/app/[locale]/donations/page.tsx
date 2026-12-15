/**
 * /donations: community-donation pools and the Dec 1 split (Phase 5 slice 2b). Admin only.
 * Shows what a run would do RIGHT NOW (per pool: gifts, total, fee, kids, points each), past runs,
 * a "Split now" button (season frozen/closed + fee set; the daily cron does the same) and the
 * tax-receipt counts with "retry failed".
 * Year-round /donate (owner 2026-12-12): every pool shows its Christmas (pool year). From the Dec 1 share-out on, new
 * gifts are held for NEXT Christmas: their own card shows them so that money is visible all December. Paid gifts held
 * for a check (needsReview, incl. a pool label the webhook couldn't confirm) are listed too, a page at a time
 * (?reviewPage=N), each with the admin's decision form (release / general fund / keep: review 2026-12-12, M1).
 */
import type { Metadata } from "next";
import { connection } from "next/server";
import { getFormatter, getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { requireRole } from "@repo/auth";
import { formatCents, formatPoints } from "@repo/lib/format";
import { MAX_LOOKUP_ATTEMPTS } from "@repo/lib/limits";
import { receiptCounts } from "@repo/payments/receipts";
import { listSeasonResets } from "@repo/payments/season-end";
import { generalFundTotals, listDonationSplits, nextPoolTotals, previewDonationSplit } from "@repo/payments/split";
import { listDonationsForReview } from "@repo/payments/donation-review";
import { Alert } from "@repo/ui/alert";
import { Card } from "@repo/ui/card";
import { authOptions } from "@/auth";
import { Link } from "@/i18n/navigation";
import { RetryReceiptsForm, ClearResetAttentionForm, ReviewDecisionForm, SplitForm } from "./donation-forms";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Donations");
  return { title: t("title"), robots: { index: false, follow: false } };
}

async function Content({ searchParams }: Pick<PageProps<"/[locale]/donations">, "searchParams">) {
  await connection();
  await requireRole(authOptions, "admin");
  // ?reviewPage=1,2,… (1-based). Junk → 1; past the end → the last page (clamped in listDonationsForReview).
  const sp = await searchParams;
  const reviewPage = Math.max(1, Math.min(10_000, Number.parseInt(String(sp.reviewPage ?? "1"), 10) || 1));
  const [preview, runs, counts, resets, next, review, general, t, format] = await Promise.all([
    previewDonationSplit(),
    listDonationSplits(),
    receiptCounts(),
    listSeasonResets(),
    nextPoolTotals(),
    listDonationsForReview(reviewPage),
    generalFundTotals(),
    getTranslations("Donations"),
    getFormatter(),
  ]);
  const when = (d: Date) => format.dateTime(new Date(d), { dateStyle: "medium", timeStyle: "short", timeZone: "America/Chicago" });
  const pct = (bps: number) => `${bps / 100}%`;
  const willShare = preview.pools.some((p) => p.status === "split");
  return (
    <div className="flex flex-col gap-6">
      <Card>
        <h2 className="mb-1 text-lg font-semibold">{t("poolsTitle", { year: preview.seasonYear })}</h2>
        <p className="mb-4 text-sm text-muted">{t("poolsIntro", { fee: preview.feeBps === null ? "?" : pct(preview.feeBps) })}</p>
        {preview.pools.length === 0 ? (
          <p className="text-muted">{t("noPools")}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm" data-testid="pools">
              <thead>
                <tr className="border-b border-foreground/20">
                  <th className="py-2 pr-3">{t("pool")}</th>
                  <th className="py-2 pr-3">{t("gifts")}</th>
                  <th className="py-2 pr-3">{t("total")}</th>
                  <th className="py-2 pr-3">{t("fee")}</th>
                  <th className="py-2 pr-3">{t("kids")}</th>
                  <th className="py-2 pr-3">{t("each")}</th>
                  <th className="py-2">{t("statusCol")}</th>
                </tr>
              </thead>
              <tbody>
                {preview.pools.map((p) => (
                  <tr key={p.zip ?? "all"} className="border-b border-foreground/10" data-pool={p.zip ?? "all"}>
                    <td className="py-2 pr-3">{p.zip ?? t("allKids")}</td>
                    <td className="py-2 pr-3">{p.paymentCount}</td>
                    <td className="py-2 pr-3">{formatCents(p.totalCents)}</td>
                    {/* No fee chosen yet: fee/points would be misleading, show "—". */}
                    <td className="py-2 pr-3">{preview.feeBps === null ? "—" : formatCents(p.feeCents)}</td>
                    <td className="py-2 pr-3">{p.kids}</td>
                    <td className="py-2 pr-3">{preview.feeBps === null ? "—" : formatPoints(p.perKidCentipoints)}</td>
                    <td className="py-2">{t(`status.${p.status}`)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card>
        <h2 className="mb-1 text-lg font-semibold">{t("nextPoolsTitle", { year: next.seasonYear })}</h2>
        <p className="mb-4 text-sm text-muted">{t("nextPoolsIntro", { year: next.seasonYear })}</p>
        {next.pools.length === 0 ? (
          <p className="text-muted">{t("noNextPools")}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm" data-testid="next-pools" data-pool-year={next.seasonYear}>
              <thead>
                <tr className="border-b border-foreground/20">
                  <th className="py-2 pr-3">{t("pool")}</th>
                  <th className="py-2 pr-3">{t("gifts")}</th>
                  <th className="py-2">{t("total")}</th>
                </tr>
              </thead>
              <tbody>
                {next.pools.map((p) => (
                  <tr key={p.zip ?? "all"} className="border-b border-foreground/10" data-pool={p.zip ?? "all"}>
                    <td className="py-2 pr-3">{p.zip ?? t("allKids")}</td>
                    <td className="py-2 pr-3">{p.paymentCount}</td>
                    <td className="py-2">{formatCents(p.totalCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card>
        <h2 className="mb-1 text-lg font-semibold">{t("generalTitle")}</h2>
        <p className="mb-3 text-sm text-muted">{t("generalIntro")}</p>
        {general.length === 0 ? (
          <p className="text-muted">{t("noGeneral")}</p>
        ) : (
          <ul className="flex flex-col gap-1 text-sm" data-testid="general-fund">
            {general.map((g) => (
              <li key={g.seasonYear} data-year={g.seasonYear}>
                {t("generalLine", { year: g.seasonYear, amount: formatCents(g.cents), gifts: g.gifts })}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <h2 className="mb-1 text-lg font-semibold">{t("runTitle")}</h2>
        {preview.reason ? <Alert className="mb-4">{t(`reason.${preview.reason}`)}</Alert> : <p className="mb-4 text-sm text-muted">{t("runIntro")}</p>}
        <SplitForm enabled={preview.canRun && willShare} />
      </Card>

      <Card>
        <h2 className="mb-3 text-lg font-semibold">{t("historyTitle")}</h2>
        {runs.length === 0 ? (
          <p className="text-muted">{t("noRuns")}</p>
        ) : (
          <ul className="flex flex-col gap-2 text-sm" data-testid="runs">
            {runs.map((r) => (
              <li key={r.id}>
                {t("runLine", {
                  when: r.at ? when(r.at) : "",
                  year: r.seasonYear,
                  by: t(`trigger.${r.trigger}`),
                  amount: formatCents(r.totalCents),
                  fee: formatCents(r.feeCents),
                  kids: r.kidsCredited,
                })}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <h2 className="mb-1 text-lg font-semibold">{t("seasonEndTitle")}</h2>
        <p className="mb-3 text-sm text-muted">{t("seasonEndIntro")}</p>
        {resets.length === 0 ? (
          <p className="text-muted">{t("noResets")}</p>
        ) : (
          <ul className="flex flex-col gap-2 text-sm" data-testid="resets">
            {resets.map((r) => (
              <li key={r.seasonYear}>
                {t(r.status === "done" ? "resetLine" : "resetRunning", {
                  when: (r.status === "done" ? r.finishedAt : r.startedAt)
                    ? format.dateTime(new Date((r.status === "done" ? r.finishedAt : r.startedAt)!), { dateStyle: "medium", timeStyle: "short", timeZone: "America/Chicago" })
                    : "",
                  year: r.seasonYear,
                  kids: r.kidsReset,
                  points: formatPoints(r.centipointsReset),
                  retained: formatCents(r.retainedCents),
                  gifts: r.retainedCount,
                })}
                {r.needsAttention > 0 && !r.attentionCleared && (
                  <div className="mt-2 rounded-lg border border-danger p-3" data-testid="reset-attention">
                    <p className="font-semibold">{t("attentionLine", { kids: r.needsAttention })}</p>
                    <ClearResetAttentionForm seasonYear={r.seasonYear} />
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <h2 className="mb-1 text-lg font-semibold">{t("reviewTitle")}</h2>
        <p className="mb-3 text-sm text-muted">{t("reviewIntro")}</p>
        {review.rows.length === 0 ? (
          <p className="text-muted">{t("noReview")}</p>
        ) : (
          <>
            <ul className="flex flex-col gap-4 text-sm" data-testid="review-gifts" data-total={review.total}>
              {review.rows.map((r) => (
                <li key={r.id} data-pool-year={r.seasonYear} data-payment={r.id} className="rounded-lg border border-foreground/15 p-3">
                  <p>{t("reviewLine", { when: when(r.at), amount: formatCents(r.amountCents), year: r.seasonYear, reason: r.reason })}</p>
                  <p className="text-xs text-muted">
                    {t("reviewStripe", { id: r.stripePaymentIntentId })}
                    {r.refundedCents > 0 && <> · {t("reviewRefunded", { amount: formatCents(r.refundedCents) })}</>}
                    {r.disputeStatus && <> · {t("reviewDispute", { status: r.disputeStatus })}</>}
                  </p>
                  {r.choices.length > 0 && <ReviewDecisionForm paymentId={r.id} seenFulfilment={r.fulfilment} seenAt={r.updatedAtMs} choices={r.choices} releaseTo={r.releaseTo} zip={r.zip} />}
                </li>
              ))}
            </ul>
            {review.pages > 1 && (
              <nav className="mt-3 flex items-center gap-4 text-sm" aria-label={t("reviewTitle")}>
                <span>{t("reviewPage", { page: review.page, pages: review.pages, total: review.total })}</span>
                {review.page > 1 && (
                  <Link href={{ pathname: "/donations", query: { reviewPage: review.page - 1 } }} className="underline underline-offset-4">
                    {t("reviewPrev")}
                  </Link>
                )}
                {review.page < review.pages && (
                  <Link href={{ pathname: "/donations", query: { reviewPage: review.page + 1 } }} className="underline underline-offset-4">
                    {t("reviewNext")}
                  </Link>
                )}
              </nav>
            )}
          </>
        )}
      </Card>

      <Card>
        <h2 className="mb-2 text-lg font-semibold">{t("receiptsTitle")}</h2>
        <p className="mb-3" data-testid="receipt-counts">{t("receiptCounts", { pending: counts.pending, sent: counts.sent, failed: counts.failed })}</p>
        {/* Rows without the donor's email are not "failed" for good: the family daily job asks Stripe again (capped). */}
        {counts.lookup > 0 && (
          <p className="mb-3 text-sm text-muted" data-testid="receipt-lookups">
            {t("lookupLine", { lookup: counts.lookup, max: MAX_LOOKUP_ATTEMPTS })}
            {counts.lookupStopped > 0 && <> {t("lookupStopped", { stopped: counts.lookupStopped, max: MAX_LOOKUP_ATTEMPTS })}</>}
          </p>
        )}
        <RetryReceiptsForm />
      </Card>
    </div>
  );
}

export default async function DonationsPage({ searchParams }: PageProps<"/[locale]/donations">) {
  const t = await getTranslations("Donations");
  return (
    <main className="mx-auto w-full max-w-4xl flex-1 p-6">
      <h1 className="mb-6 text-2xl font-bold">{t("title")}</h1>
      <Suspense fallback={null}>
        <Content searchParams={searchParams} />
      </Suspense>
    </main>
  );
}
