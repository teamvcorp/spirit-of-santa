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
import { PHOTO_GIFT_LISTING_DAYS } from "@repo/lib/limits";
import { calendarDateIn, isoDay } from "@repo/lib/season";
import { formatCents } from "@repo/lib/format";
import { retailerName } from "@repo/lib/photo-gifts";
import { photoGiftsSwitchOn } from "@repo/payments/settings";
import { elfShopCarryPending } from "@repo/stores/catalog-rollover";
import { shopAddSeason } from "@repo/stores/elf-shop-carry";
import { getSeasonState } from "@repo/stores/season";
import { Alert } from "@repo/ui/alert";
import { Card } from "@repo/ui/card";
import { adminShopItems, type ShopRow } from "@repo/wishlists/favorites";
import { authOptions } from "@/auth";
import { AddToShopTools, CarryOverPanel, RepriceForm, ShareButton } from "./forms";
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
  const [rows, switchOn, season, carry, t, format] = await Promise.all([adminShopItems(), photoGiftsSwitchOn(), getSeasonState(), elfShopCarryPending(), getTranslations("Shop"), getFormatter()]);
  // Shared items families can't see yet: the price check is older than the listing window (after the Jan 1 copy that
  // is most of the shop, until the daily check has worked through it or the admin re-prices).
  const due = rows.filter((r) => r.priceCheckDue).length;
  const today = isoDay(calendarDateIn(new Date()));
  return (
    <div className="flex flex-col gap-6">
      {!switchOn && <Alert tone="error">{t("switchOff")}</Alert>}
      {/* Owner 2026-12-22: adding works all year. Outside the open season this is information, not an error: the item
          is saved now and children can add it once the season opens (the wish-list engine enforces that, not this page). */}
      {!shopAddSeason(season).kidsCanAddNow && (
        <Alert>
          <span data-testid="shop-season-note">{t("addAnyTime", { days: PHOTO_GIFT_LISTING_DAYS })}</span>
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
                    <span data-testid="shop-flag">{t(`flags.${r.flagReason}`, { seen: r.lastSeenCents ? formatCents(r.lastSeenCents) : "?" })}</span>
                  </Alert>
                )}
                {r.productUrl && (
                  // Re-checked against the allowlist on the server (adminShopItems): never a look-alike site or script.
                  <a href={r.productUrl} target="_blank" rel="noopener noreferrer" className="break-all text-sm underline">
                    {r.productUrl}
                  </a>
                )}
                <div className="flex flex-wrap items-start gap-6">
                  <ShareButton id={r.id} status={STATUS[r.share]} />
                  <details className="text-sm" open={r.share === "flagged" || r.priceCheckDue}>
                    <summary className="cursor-pointer font-semibold">{t("repriceTitle")}</summary>
                    <div className="mt-2">
                      <RepriceForm id={r.id} seenPriceCents={r.priceCents} today={today} />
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
      <p className="mb-4 text-muted">{t("intro")}</p>
      <ShopNav current="shop" />
      <Suspense fallback={null}>
        <Content />
      </Suspense>
    </main>
  );
}
