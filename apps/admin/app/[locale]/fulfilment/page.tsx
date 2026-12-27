/**
 * /fulfilment (Phase 6 slice 3b): gifts on their way from stores to families. Admin only.
 *  1. Needs a substitute: funded when the store had none → agree a substitute with the store.
 *  2. In transit: the store shipped it → "Received" when the package arrives (match the ref code).
 *  3. To send: received → "Sent to family" (the parent is emailed "on its way").
 *  4. Sent to families (last 30 days), with whether the parent email went out.
 * Admins see who each received gift is for (they deliver it); stores never do.
 * Snap a Gift S3: 0. To buy online: house-store gifts whose Christmas Magic is spent (locked). The admin buys each one
 * on Spirit of Santa's business account, shipped to OUR address, the order carrying only SoS-<ref>, then "Mark bought"
 * moves it to "In transit". Sort labels for those packages: /fulfilment/labels.
 * S3 review: a house gift received before its December ship window waits under "Held at the warehouse" (read-only)
 * instead of "To send"; a deleted family's house gift is never bought.
 */
import type { Metadata } from "next";
import { connection } from "next/server";
import { getFormatter, getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { requireRole } from "@repo/auth";
import { formatCents } from "@repo/lib/format";
import { LOCKED_NOT_BOUGHT_ALERT_DAYS } from "@repo/lib/limits";
import { retailerName, retailerOrderNote } from "@repo/lib/photo-gifts";
import { adminFulfilment, shippingAddress, type AdminFulfilmentRow } from "@repo/wishlists/fulfilment";
import { orderList } from "@repo/wishlists/order-list";
import { Alert } from "@repo/ui/alert";
import { Card } from "@repo/ui/card";
import { authOptions } from "@/auth";
import { Link } from "@/i18n/navigation";
import { BoughtForm, StepButton, SubstituteForm } from "./step-forms";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Fulfilment");
  return { title: t("title"), robots: { index: false, follow: false } };
}

async function Content() {
  await connection();
  const admin = await requireRole(authOptions, "admin");
  const [f, order, t, format, shipTo] = await Promise.all([adminFulfilment(admin.id), orderList(), getTranslations("Fulfilment"), getFormatter(), shippingAddress()]);
  const day = (d: Date | null) => (d ? format.dateTime(new Date(d), { month: "short", day: "numeric" }) : "");
  /**
   * Gift wrapping (owner 2026-12-25): WRAP / NO WRAP from the SNAPSHOT taken when the gift became fully funded (never
   * from the family's switch today). A parent's surprise already has its own instruction ("keep it wrapped"), so a
   * surprise never shows "NO WRAP": two opposite instructions on one row would be a packing mistake waiting to happen.
   */
  const wrapBadge = (r: AdminFulfilmentRow) =>
    r.wrap ? (
      <span className="ml-2 rounded border border-current px-2 py-0.5 text-xs font-bold" data-testid="wrap-badge" data-wrap="yes">
        {t("wrap")}
      </span>
    ) : r.surprise ? null : (
      <span className="ml-2 rounded border border-current px-2 py-0.5 text-xs" data-testid="wrap-badge" data-wrap="no">
        {t("noWrap")}
      </span>
    );
  const head = (r: AdminFulfilmentRow) => (
    <p>
      <span className="font-semibold">{r.itemName}</span> · <span className="font-mono">{r.ref}</span> · {t("from", { store: r.storeName })}
      {/* Parent's surprise (2026-11-08): send it wrapped, nothing on the outside that names the gift. */}
      {r.surprise && (
        <span className="ml-2 rounded bg-accent px-2 py-0.5 text-xs font-semibold text-on-accent" data-testid="surprise-badge">
          {t("surprise")}
        </span>
      )}
      {wrapBadge(r)}
    </p>
  );
  const who = (r: AdminFulfilmentRow) => <p className="text-sm">{t("forWhom", { kid: r.kidName ?? "", family: r.familyName ?? "", email: r.parentEmail ?? "" })}</p>;
  const empty = <p className="text-muted">{t("none")}</p>;
  /** Bought online (house store): vendor + its order number + what we paid, to match the retailer's package. */
  const bought = (r: AdminFulfilmentRow) =>
    r.boughtOnline ? (
      <p className="text-sm" data-testid="bought-online">
        {t("boughtFrom", { vendor: retailerName(r.boughtOnline.vendor) || r.boughtOnline.vendor, orderRef: r.boughtOnline.vendorOrderRef, cost: formatCents(r.boughtOnline.actualCostCents) })}
      </p>
    ) : null;
  const capped = (total: number) => (total > f.limit ? <p className="mb-3 text-sm font-semibold">{t("capped", { shown: f.limit, total })}</p> : null);
  return (
    <div className="flex flex-col gap-6">
      {/* Monthly order (owner 2026-12-26): the same list the 1st-of-the-month email carries, always up to date. */}
      <Card data-testid="order-list">
        <h2 className="mb-1 text-lg font-semibold">{t("orderTitle", { count: order.gifts, total: formatCents(order.cents) })}</h2>
        <p className="mb-3 text-sm text-muted">{t("orderIntro")}</p>
        {order.gifts > 0 && (
          <p className="mb-3 text-sm font-semibold" data-testid="order-looks" data-count={order.looks}>
            {t("orderLooks", { count: order.looks })}
          </p>
        )}
        {order.gifts === 0
          ? empty
          : order.stores.map((s) => (
              <details key={s.store} className="border-t border-foreground/10" data-testid="order-store">
                <summary className="min-h-11 cursor-pointer py-3 font-semibold">{t("orderStore", { store: s.store || t("theRetailer"), count: s.gifts, total: formatCents(s.cents) })}</summary>
                <ul className="mb-3 flex flex-col gap-1 text-sm">
                  {s.products.map((p, i) => (
                    <li key={i}>
                      <span className="font-semibold">{p.quantity} ×</span> {p.name} ({formatCents(p.cents)})
                      {p.look && (
                        <span className="ml-2 rounded border border-current px-2 py-0.5 text-xs font-bold" data-testid="order-look">
                          {t("orderLook")}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </details>
            ))}
      </Card>

      <Card data-testid="to-buy-online">
        <div className="mb-1 flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-lg font-semibold">{t("buyTitle", { count: f.toBuyOnline.total })}</h2>
          <Link href="/fulfilment/labels" className="text-sm underline underline-offset-4">
            {t("labelsLink")}
          </Link>
        </div>
        <p className="mb-2 text-sm text-muted">{t("buyIntro")}</p>
        {/* Owner rule: the retailer sees only SoS-<ref> (and our address), never who the gift is for. */}
        <p className="mb-2 text-sm font-semibold" data-testid="buy-rule">{t("buyRule")}</p>
        {shipTo ? (
          <p className="mb-3 whitespace-pre-line text-sm">{t("shipTo", { address: shipTo })}</p>
        ) : (
          <p className="mb-3 text-sm font-semibold">{t("shipToMissing")}</p>
        )}
        {capped(f.toBuyOnline.total)}
        {f.toBuyOnline.rows.length === 0
          ? empty
          : (
            <ul className="flex flex-col divide-y divide-foreground/10">
              {f.toBuyOnline.rows.map((r) => (
                <li key={r.id} className="flex flex-col gap-2 py-3" data-ref={r.ref}>
                  <p>
                    <span className="font-semibold">{r.itemName}</span> · <span className="font-mono">{r.ref}</span>
                    {r.surprise && (
                      <span className="ml-2 rounded bg-accent px-2 py-0.5 text-xs font-semibold text-on-accent" data-testid="surprise-badge">
                        {t("surprise")}
                      </span>
                    )}
                    {wrapBadge(r)}
                  </p>
                  {/* A deleted family's gift is never listed here (S3 review: nothing is bought for nobody). */}
                  <p className="text-sm" data-testid="for-whom">{t("forKid", { kid: r.kidName ?? "", family: r.familyName ?? "" })}</p>
                  <p className="text-sm">
                    {t("orderNote")} <span className="font-mono font-semibold" data-testid="order-note">{retailerOrderNote(r.ref)}</span>
                  </p>
                  {r.toBuy && (
                    <>
                      <p className="text-sm" data-testid="price">
                        {t("priceLine", { price: formatCents(r.toBuy.priceCents), max: formatCents(r.toBuy.maxCostCents) })} · {t("lockedOn", { date: day(r.toBuy.lockedAt) })} ·{" "}
                        <span data-testid="days-locked" data-days={r.toBuy.daysLocked}>{t("daysLocked", { days: r.toBuy.daysLocked })}</span>
                      </p>
                      {/* Owner 2026-12-25 (margin): a secured gift keeps its price for ever, so a retailer price that rose
                          since then comes out of Spirit of Santa's buffer. Loud, and these rows are listed first. */}
                      {r.toBuy.nowPriceCents !== null &&
                        (r.toBuy.nowPriceCents > r.toBuy.priceCents ? (
                          <Alert tone="error">
                            <span data-testid="price-drift" data-now={r.toBuy.nowPriceCents}>{t("priceDrift", { now: formatCents(r.toBuy.nowPriceCents), funded: formatCents(r.toBuy.priceCents) })}</span>
                          </Alert>
                        ) : (
                          <p className="text-sm text-muted" data-testid="price-now" data-now={r.toBuy.nowPriceCents}>{t("priceNow", { now: formatCents(r.toBuy.nowPriceCents) })}</p>
                        ))}
                      {r.toBuy.daysLocked >= LOCKED_NOT_BOUGHT_ALERT_DAYS && <p className="text-sm font-semibold" data-testid="buy-late">{t("buyLate", { days: LOCKED_NOT_BOUGHT_ALERT_DAYS })}</p>}
                      {r.toBuy.productUrl ? (
                        // Admin-only link, re-checked on the server (https + allowlisted retailer host). noreferrer: the
                        // retailer never learns which admin page sent the visit.
                        <a href={r.toBuy.productUrl} target="_blank" rel="noopener noreferrer" className="self-start text-sm underline underline-offset-4" data-testid="product-link">
                          {t("productLink", { retailer: retailerName(r.toBuy.retailer) || t("theRetailer") })}
                        </a>
                      ) : (
                        <p className="text-sm font-semibold" data-testid="no-product-link">{t("noProductLink")}</p>
                      )}
                      <BoughtForm wishId={r.id} refCode={r.ref} retailer={r.toBuy.retailer} />
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
      </Card>

      <Card data-testid="substitutes">
        <h2 className="mb-1 text-lg font-semibold">{t("subTitle", { count: f.substitutes.total })}</h2>
        <p className="mb-3 text-sm text-muted">{t("subIntro")}</p>
        {capped(f.substitutes.total)}
        {f.substitutes.rows.length === 0
          ? empty
          : (
            <ul className="flex flex-col divide-y divide-foreground/10">
              {f.substitutes.rows.map((r) => (
                <li key={r.id} className="flex flex-col gap-2 py-3" data-ref={r.ref}>
                  {head(r)}
                  <p className="text-sm text-muted">{t("storeContact", { email: r.storeEmail })} · {t("fundedOn", { date: day(r.fullyFundedAt) })}</p>
                  {r.familyDeletedAt && <p className="text-sm font-semibold" data-testid="family-deleted">{t("familyDeleted")}</p>}
                  <SubstituteForm wishId={r.id} refCode={r.ref} />
                </li>
              ))}
            </ul>
          )}
      </Card>

      <Card data-testid="in-transit">
        <h2 className="mb-1 text-lg font-semibold">{t("transitTitle", { count: f.inTransit.total })}</h2>
        <p className="mb-3 text-sm text-muted">{t("transitIntro")}</p>
        {capped(f.inTransit.total)}
        {f.inTransit.rows.length === 0
          ? empty
          : (
            <ul className="flex flex-col divide-y divide-foreground/10">
              {f.inTransit.rows.map((r) => (
                <li key={r.id} className="flex flex-col gap-2 py-3" data-ref={r.ref}>
                  {head(r)}
                  <p className="text-sm text-muted">
                    {t("shippedOn", { date: day(r.shippedAt) })}
                    {r.trackingNote ? ` · ${r.trackingNote}` : ""}
                  </p>
                  {bought(r)}
                  <StepButton wishId={r.id} kind="received" />
                </li>
              ))}
            </ul>
          )}
      </Card>

      {/* S3 review: house gifts bought + received before their December ship window. Read-only on purpose: no
          address is decrypted and there is no "Sent" button (the server refuses early sends too: notYet). Shown only
          when there are some, so the partner-store flow looks exactly as before. */}
      {f.heldAtWarehouse.total > 0 && (
        <Card data-testid="held-at-warehouse">
          <h2 className="mb-1 text-lg font-semibold">{t("heldTitle", { count: f.heldAtWarehouse.total })}</h2>
          <p className="mb-3 text-sm text-muted">{t("heldIntro", { date: day(f.sendFrom) })}</p>
          {capped(f.heldAtWarehouse.total)}
          <ul className="flex flex-col divide-y divide-foreground/10">
            {f.heldAtWarehouse.rows.map((r) => (
              <li key={r.id} className="flex flex-col gap-2 py-3" data-ref={r.ref}>
                {head(r)}
                <p className="text-sm">{t("forKid", { kid: r.kidName ?? "", family: r.familyName ?? "" })}</p>
                <p className="text-sm text-muted">{t("receivedOn", { date: day(r.receivedAt) })}</p>
                {bought(r)}
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card data-testid="to-send">
        <h2 className="mb-1 text-lg font-semibold">{t("sendTitle", { count: f.toSend.total })}</h2>
        <p className="mb-3 text-sm text-muted">{t("sendIntro")}</p>
        {capped(f.toSend.total)}
        {f.toSend.rows.length === 0
          ? empty
          : (
            <ul className="flex flex-col divide-y divide-foreground/10">
              {f.toSend.rows.map((r) => (
                <li key={r.id} className="flex flex-col gap-2 py-3" data-ref={r.ref}>
                  {head(r)}
                  {r.familyDeletedAt ? (
                    // COPPA deletion: nobody to send it to. Spirit of Santa keeps the gift; "Keep" closes the row.
                    <>
                      <p className="text-sm font-semibold" data-testid="family-deleted">{t("familyDeleted")}</p>
                      <StepButton wishId={r.id} kind="kept" />
                    </>
                  ) : (
                  <>
                  {who(r)}
                  {r.closingBy && (
                    // "Deliver, then delete": the family closed its account; this address is kept only until delivery.
                    <p className="text-sm font-semibold" data-testid="closing">{t("closingBy", { date: day(r.closingBy) })}</p>
                  )}
                  {Array.isArray(r.address) ? (
                    <address className="whitespace-pre-line rounded-lg bg-foreground/5 p-3 text-sm not-italic" data-testid="address">
                      {r.address.join("\n")}
                    </address>
                  ) : (
                    <p className="text-sm font-semibold" data-testid="address-missing">{t(r.address === "unreadable" ? "addressUnreadable" : "addressMissing")}</p>
                  )}
                  <p className="text-sm text-muted">{t("receivedOn", { date: day(r.receivedAt) })}</p>
                  {bought(r)}
                  <StepButton wishId={r.id} kind="sent" />
                  </>
                  )}
                </li>
              ))}
            </ul>
          )}
      </Card>

      <Card data-testid="delivered">
        <h2 className="mb-3 text-lg font-semibold">{t("deliveredTitle")}</h2>
        {capped(f.delivered.total)}
        {f.delivered.rows.length === 0
          ? empty
          : (
            <ul className="flex flex-col divide-y divide-foreground/10">
              {f.delivered.rows.map((r) => (
                <li key={r.id} className="py-3" data-ref={r.ref}>
                  {head(r)}
                  {who(r)}
                  <p className="text-sm text-muted">
                    {t("sentOn", { date: day(r.deliveredAt) })} · <span data-notice={r.familyNotice}>{r.familyDeletedAt ? t("notice.kept") : t(`notice.${r.familyNotice ?? "pending"}`)}</span>
                  </p>
                </li>
              ))}
            </ul>
          )}
      </Card>
    </div>
  );
}

export default async function FulfilmentPage() {
  const t = await getTranslations("Fulfilment");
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
