/**
 * /shop (Snap a Gift S6): the ELF SHOP = every PUBLIC house-store item ("Kids' favorites") of this season. Admin only
 * (requireRole here AND in every action).
 *  1. Add to shop: the admin's own product words → "Find it" (Claude web search on our retailers only) → "Use this"
 *     or type it in → the same checks as an approval (link/picture on that retailer, ticks, server price).
 *  2. In the shop: flagged by the daily re-check first (re-price them), then shared, then un-shared. Each row: price,
 *     retailer link (re-checked against the allowlist before it renders), how many children want it (exact, admin
 *     only, no names), share on/off and re-price.
 * Families see a shared item only while the Snap a Gift switch is on; the re-check runs only then too.
 * Owner 2026-12-22 (docs/plans/elf-shop-persist.md): "Add to shop" works ALL YEAR (also frozen / closed), and the items
 * stay year to year: the Jan 1 job copies shared + flagged ones into the new season (copyElfShopCatalog); "Stop sharing"
 * is how an item is removed for good.
 */
import type { Metadata } from "next";
import { connection } from "next/server";
import { getFormatter, getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { requireRole } from "@repo/auth";
import { SOFT_PRICE_AUTO_MOVE_BPS, SOFT_PRICE_MAX_OFFERS } from "@repo/lib/limits";
import { calendarDateIn, isoDay } from "@repo/lib/season";
import { formatCents } from "@repo/lib/format";
import { retailerName } from "@repo/lib/photo-gifts";
import { photoGiftsSwitchOn } from "@repo/payments/settings";
import { elfShopCarryPending } from "@repo/stores/catalog-rollover";
import { shopAddSeason } from "@repo/stores/elf-shop-carry";
import { getSeasonState } from "@repo/stores/season";
import { Alert } from "@repo/ui/alert";
import { Card } from "@repo/ui/card";
import { adminPrivateWaiting, adminShopItems, type ShopRow } from "@repo/wishlists/favorites";
import { authOptions } from "@/auth";
import { AddOfferForm, AddToShopTools, BarcodeForm, CarryOverPanel, CheckNowButton, RemoveOfferButton, RepriceForm, ReviewPriceButtons, ShareButton } from "./forms";
import { ShopNav } from "./shop-nav";

/** "Find it" can take a few minutes (web search, resumed up to 3 times): the Server Actions on this page need it. */
export const maxDuration = 300;

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Shop");
  return { title: t("title"), robots: { index: false, follow: false } };
}

const STATUS: Record<ShopRow["share"], "active" | "hidden" | "archived"> = { shared: "active", flagged: "hidden", unshared: "archived", none: "archived" };

async function Content() {
  await connection();
  await requireRole(authOptions, "admin");
  const [rows, privateRows, switchOn, season, carry, t, format] = await Promise.all([adminShopItems(), adminPrivateWaiting(), photoGiftsSwitchOn(), getSeasonState(), elfShopCarryPending(), getTranslations("Shop"), getFormatter()]);
  // Shared items whose routine price check is due (after the Jan 1 copy that is most of the shop, until the daily
  // check has worked through it). Families see them; a gift is only secured after a fresh check (soft prices rule 7).
  const due = rows.filter((r) => r.priceCheckDue).length;
  const today = isoDay(calendarDateIn(new Date()));
  return (
    <div className="flex flex-col gap-6">
      {!switchOn && <Alert tone="error">{t("switchOff")}</Alert>}
      {/* Owner 2026-12-22: adding works all year. Outside the open season this is information, not an error: the item
          is saved now and children can add it once the season opens (the wish-list engine enforces that, not this page). */}
      {!shopAddSeason(season).kidsCanAddNow && (
        <Alert>
          <span data-testid="shop-season-note">{t("addAnyTime")}</span>
        </Alert>
      )}

      <Card data-testid="shop-add">
        <h2 className="mb-1 text-lg font-semibold">{t("addHeading")}</h2>
        <p className="mb-3 text-sm text-muted">{t("addIntro")}</p>
        <AddToShopTools today={today} />
      </Card>

      {/* Review 2026-12-22: the automatic copy runs Jan 1 – Mar 31 only; a person can always do it (same function).
          Shows itself only while last season's items are waiting (or to report what a press just did). */}
      <CarryOverPanel waiting={carry.pending} />

      {/* One-child photo gifts are not in the list below (they are private), but their price can be flagged too. */}
      {privateRows.length > 0 && (
        <Card data-testid="shop-private-waiting">
          <h2 className="mb-1 text-lg font-semibold">{t("privateTitle")}</h2>
          <p className="mb-3 text-sm text-muted">{t("privateIntro")}</p>
          <ul className="flex flex-col gap-4">
            {privateRows.map((p) => (
              <li key={p.id} className="flex flex-col gap-2 border-t border-current/20 pt-4 first:border-0 first:pt-0" data-testid="private-row" data-id={p.id} data-flag={p.flagReason ?? ""}>
                <p className="font-semibold">
                  {p.name} · {formatCents(p.priceCents)}
                </p>
                {p.flagReason && (
                  <Alert tone="error">
                    <span data-testid="private-flag" data-reason={p.flagReason}>
                      {t(`flags.${p.flagReason}`, { seen: "?", pending: p.pendingCents ? formatCents(p.pendingCents) : "?", confirmed: formatCents(p.confirmedCents), limit: SOFT_PRICE_AUTO_MOVE_BPS / 100 })}
                    </span>
                  </Alert>
                )}
                {p.childrenWaiting > 0 && (
                  <p className="text-sm font-semibold" data-testid="private-child-waiting">
                    {t("childWaiting", { count: p.childrenWaiting })}
                  </p>
                )}
                {p.childrenCollecting > 0 && <p className="text-sm">{t("childCollecting", { count: p.childrenCollecting })}</p>}
                {p.flagReason ? <ReviewPriceButtons id={p.id} priceCents={p.priceCents} pendingCents={p.flagReason === "price_jump" ? (p.pendingCents ?? 0) : 0} /> : <CheckNowButton id={p.id} />}
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card data-testid="shop-items">
        <h2 className="mb-1 text-lg font-semibold">{t("itemsTitle")}</h2>
        <p className="mb-3 text-sm text-muted" data-testid="shop-stays-note">{t("staysNote")}</p>
        {due > 0 && (
          <div className="mb-4">
            <Alert>
              <strong data-testid="shop-due-count" data-count={due}>{t("dueCount", { count: due })}</strong> {t("dueNote")}
            </Alert>
          </div>
        )}
        {rows.length === 0 ? (
          <p className="text-muted">{t("none")}</p>
        ) : (
          <ul className="flex flex-col gap-6">
            {rows.map((r) => (
              <li key={r.id} className="flex flex-col gap-2 border-t border-current/20 pt-4 first:border-0 first:pt-0" data-testid="shop-row" data-id={r.id} data-share={r.share} data-due={r.priceCheckDue ? "yes" : "no"}>
                <p className="font-semibold">
                  {r.name}
                  {r.nameEs && <span className="font-normal text-muted"> · {r.nameEs}</span>}
                </p>
                <p className="text-sm">
                  <span data-testid="shop-state">{t(`shareState.${r.share}`)}</span> · {t(`source.${r.source}`)} · {retailerName(r.retailer)} · {formatCents(r.priceCents)}{" "}
                  ({t("priceParts", { list: formatCents(r.listPriceCents), taxShip: formatCents(r.taxShipCents) })})
                </p>
                <p className="text-sm text-muted">
                  {t("kids", { count: r.kids })} · {r.ageGrade ? t(`ages.${r.ageGrade}` as "ages.unknown") : t("ages.unknown")} ·{" "}
                  {r.checkedAt ? t("checked", { date: format.dateTime(r.checkedAt, { dateStyle: "medium" }) }) : t("neverChecked")}
                </p>
                {r.priceCheckDue && (
                  <p className="text-sm font-semibold" data-testid="shop-due">
                    {t("dueRow")}
                  </p>
                )}
                {r.flagReason && (
                  <Alert tone="error">
                    <span data-testid="shop-flag" data-reason={r.flagReason}>
                      {t(`flags.${r.flagReason}`, {
                        seen: r.lastSeenCents ? formatCents(r.lastSeenCents) : "?",
                        pending: r.pendingCents ? formatCents(r.pendingCents) : "?",
                        confirmed: formatCents(r.confirmedCents),
                        limit: SOFT_PRICE_AUTO_MOVE_BPS / 100,
                      })}
                    </span>
                  </Alert>
                )}
                {/* Rule 10: beyond the automatic limit → accept the new price, keep the old one, or stop sharing (below). */}
                {r.flagReason && <ReviewPriceButtons id={r.id} priceCents={r.priceCents} pendingCents={r.flagReason === "price_jump" ? (r.pendingCents ?? 0) : 0} />}
                {/* Owner 2026-12-25: a child who has the Magic must never wait unseen. Loud, first in the list when flagged. */}
                {r.childrenWaiting > 0 && (
                  <Alert tone="error">
                    <span data-testid="shop-child-waiting" data-count={r.childrenWaiting}>{t("childWaiting", { count: r.childrenWaiting })}</span>
                  </Alert>
                )}
                {r.childrenCollecting > 0 && (
                  <p className="text-sm" data-testid="shop-child-collecting" data-count={r.childrenCollecting}>
                    {t("childCollecting", { count: r.childrenCollecting })}
                  </p>
                )}
                {r.waitingCheck && (
                  <p className="text-sm font-semibold" data-testid="shop-waiting-check">
                    {t("waitingCheck")}
                  </p>
                )}
                {/* Soft prices: every retailer offer, what the last check said about it, and which one sets the price. */}
                <div className="text-sm" data-testid="shop-offers" data-count={r.offers.length}>
                  <p className="font-semibold">{t("offersTitle")}</p>
                  <p className="text-muted" data-testid="shop-our-price" data-price={r.priceCents} data-confirmed={r.confirmedCents}>
                    {t("ourPrice", { price: formatCents(r.priceCents), confirmed: formatCents(r.confirmedCents) })}
                  </p>
                  <ul className="mt-1 flex flex-col gap-2">
                    {r.offers.map((o) => (
                      <li key={o.key} className="flex flex-col gap-1" data-testid="shop-offer" data-retailer={o.retailer} data-verdict={o.verdict} data-ignored={o.ignored ?? ""} data-sets-price={o.setsPrice ? "yes" : "no"}>
                        <span>
                          {o.listPriceCents !== null
                            ? t("offerLine", { retailer: retailerName(o.retailer), list: formatCents(o.listPriceCents), taxShip: formatCents(o.taxShipCents) })
                            : t("offerNoPrice", { retailer: retailerName(o.retailer) })}
                          {" · "}
                          <strong>{o.ignored ? t(`offerIgnored.${o.ignored}`) : o.setsPrice ? t("offerSetsPrice") : t("offerCounts")}</strong>
                          {o.lastSeenCents !== null && o.lastSeenCents !== o.listPriceCents && <> · {t("offerSeen", { seen: formatCents(o.lastSeenCents) })}</>}
                          {o.checkedAt && <> · {t("offerChecked", { date: format.dateTime(o.checkedAt, { dateStyle: "medium" }) })}</>}
                        </span>
                        {o.url && (
                          // Re-checked against the allowlist on the server (adminShopItems): never a look-alike site or script.
                          <a href={o.url} target="_blank" rel="noopener noreferrer" className="break-all underline">
                            {o.url}
                          </a>
                        )}
                        {r.offers.length > 1 && <RemoveOfferButton id={r.id} offerKey={o.key} seenPriceCents={r.priceCents} />}
                      </li>
                    ))}
                  </ul>
                  {r.offers.length < SOFT_PRICE_MAX_OFFERS && (
                    <details className="mt-2">
                      <summary className="cursor-pointer font-semibold">{t("offerAddTitle")}</summary>
                      <div className="mt-2">
                        <AddOfferForm id={r.id} seenPriceCents={r.priceCents} />
                      </div>
                    </details>
                  )}
                </div>
                <div className="flex flex-wrap items-start gap-6">
                  <ShareButton id={r.id} status={STATUS[r.share]} />
                  {r.share === "shared" && <CheckNowButton id={r.id} />}
                  <details className="text-sm" data-testid="shop-reprice-details" open={r.share === "flagged" || r.priceCheckDue}>
                    <summary className="cursor-pointer font-semibold">{t("repriceTitle")}</summary>
                    <div className="mt-2">
                      <RepriceForm id={r.id} seenPriceCents={r.priceCents} today={today} />
                    </div>
                  </details>
                  {/* Barcode (docs/plans/upc-match.md): closed by default; the summary already says whether one is saved. */}
                  <details className="text-sm" data-testid="shop-barcode-details" data-has={r.upc ? "yes" : "no"}>
                    <summary className="cursor-pointer font-semibold">{r.upc ? t("barcodeTitleSet") : t("barcodeTitle")}</summary>
                    <div className="mt-2">
                      <BarcodeForm id={r.id} upc={r.upc} />
                    </div>
                  </details>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

export default async function ShopPage() {
  const t = await getTranslations("Shop");
  return (
    <main className="mx-auto w-full max-w-4xl flex-1 p-6">
      <h1 className="mb-2 text-2xl font-bold">{t("title")}</h1>
      <p className="mb-4 text-muted">{t("intro", { limit: SOFT_PRICE_AUTO_MOVE_BPS / 100 })}</p>
      <ShopNav current="shop" />
      <Suspense fallback={null}>
        <Content />
      </Suspense>
    </main>
  );
}
