/**
 * Gift browser for one kid (Phase 6 slice 2). Kids use it on the parent's signed-in device, so
 * NO PIN, like the kid page. Search / category / sort / page are plain URL params (a GET form):
 * shareable, works without JavaScript, and validated by `parseGiftQuery` (bad values = defaults).
 * Only approved stores' active items for this season are listed (@repo/wishlists/catalog).
 *
 * Snap a Gift S6: a "Kids' favorites" section ABOVE the store gifts (page 1 only, no category / one-store filter): public
 * house items Spirit of Santa buys online (@repo/wishlists/favorites), each with a badge and, only from 5 children up,
 * "Wished by N kids" (a total, never who). Shown only while the Snap a Gift switch is on (the kill switch closes the
 * Elf Shop too). New filters: retailer (favorites only: store gifts have none), age (gifts that SAY their age) and the
 * "Most wished" sort. All URL params, Zod-checked by parseGiftQuery.
 */
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { getKid } from "@repo/families/kids";
import { browseGifts, GIFT_SORTS, parseGiftQuery, type GiftQuery } from "@repo/wishlists/catalog";
import { kidsFavorites } from "@repo/wishlists/favorites";
import { GIFT_AGE_FILTERS, PHOTO_GIFT_RETAILERS } from "@repo/lib/photo-gifts";
import { photoGiftsSwitchOn } from "@repo/payments/settings";
import { Card } from "@repo/ui/card";
import { Alert } from "@repo/ui/alert";
import { getSeasonState } from "@repo/stores/season";
import { Link } from "@/i18n/navigation";
import { requireParent } from "@/lib/parent";
import { buttonClass } from "@repo/ui/button";
import { SeasonGate } from "@/components/season-gate";
import { GiftGrid } from "@/components/gift-grid";
import { HiddenElf } from "@/components/hidden-elf";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Gifts");
  return { title: t("browseTitle"), robots: { index: false, follow: false } };
}

type Props = PageProps<"/[locale]/kids/[id]/gifts">;

/** Same filters, another page (keeps the URL short: defaults are left out). */
function pageHref(kidId: string, q: GiftQuery, page: number) {
  const sp = new URLSearchParams();
  if (q.store) sp.set("store", q.store);
  if (q.q) sp.set("q", q.q);
  if (q.category) sp.set("category", q.category);
  if (q.retailer) sp.set("retailer", q.retailer);
  if (q.age) sp.set("age", q.age);
  if (q.sort !== "price_asc") sp.set("sort", q.sort);
  if (page > 1) sp.set("page", String(page));
  const s = sp.toString();
  return `/kids/${kidId}/gifts${s ? `?${s}` : ""}`;
}

async function Content({ params, searchParams }: Pick<Props, "params" | "searchParams">) {
  await connection();
  const parent = await requireParent();
  const [{ id }, sp, t] = await Promise.all([params, searchParams, getTranslations("Gifts")]);
  const [kid, season, shopOpen] = await Promise.all([getKid(parent, id), getSeasonState(), photoGiftsSwitchOn()]);
  if (!kid) notFound(); // another family's kid looks the same as a missing one
  const parsed = parseGiftQuery(sp);
  // S6 review: the retailer filter only exists while the Elf Shop is open (its select is hidden otherwise), so an old
  // ?retailer= link with the switch off is ignored instead of hiding every gift.
  const query: GiftQuery = shopOpen ? parsed : { ...parsed, retailer: "" };
  // Kids' favorites have no category and no partner store: those filters (and later pages) show store gifts only.
  const showFavorites = shopOpen && !query.category && !query.store && query.page === 1;
  const [result, favorites] = await Promise.all([browseGifts(query), showFavorites ? kidsFavorites(query) : Promise.resolve([])]);
  // A retailer filter means "Kids' favorites from that shop": store gifts never have a retailer, so hide their grid.
  const showStoreGifts = !query.retailer;
  // Retailer + category / store / a later page: neither section applies. Say "nothing found" rather than show a blank.
  const nothingApplies = !showFavorites && !showStoreGifts;
  const selectClass = "rounded-lg border border-foreground/20 bg-background px-3 py-2";
  return (
    <>
      <Link href={`/kids/${kid.id}`} className="mb-4 inline-block text-sm underline underline-offset-4">
        ← {t("backToKid", { name: kid.firstName })}
      </Link>
      <h1 className="text-3xl font-bold">{t("browseTitle")}</h1>
      {/* Browsing is always fine; adding isn't for an unregistered child or outside the open season. */}
      {!kid.registered ? <Alert className="my-3">{t("why.notRegistered")}</Alert> : season.phase !== "open" ? <Alert className="my-3">{t("why.seasonNotOpen")}</Alert> : null}
      <p className="mb-4 text-muted">{t("browseIntro")}</p>
      {/* One store's gifts (a tile on the public partners page): say so, with a way back to every store. */}
      {result.store && (
        <p className="mb-4 flex flex-wrap items-baseline gap-x-3 font-semibold" data-testid="store-filter">
          {t("onlyStore", { store: result.store.name })}
          <Link href={pageHref(kid.id, { ...query, store: "" }, 1)} className="text-sm font-normal underline underline-offset-4">
            {t("allStores")}
          </Link>
        </p>
      )}

      {/* GET form: the filters live in the URL (no Server Action needed for reading). */}
      <form method="get" className="mb-6 grid gap-3 sm:grid-cols-2 sm:items-end lg:grid-cols-[minmax(0,1fr)_auto_auto_auto_auto_auto]" role="search">
        {result.store && <input type="hidden" name="store" value={result.store.slug} />}
        <label className="flex flex-col gap-1 text-sm font-medium">
          {t("searchLabel")}
          <input name="q" type="search" defaultValue={query.q} maxLength={60} placeholder={t("searchPlaceholder")} className="rounded-lg border border-foreground/20 bg-background px-3 py-2" />
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium">
          {t("category")}
          <select name="category" defaultValue={query.category} className="rounded-lg border border-foreground/20 bg-background px-3 py-2">
            <option value="">{t("allCategories")}</option>
            {(query.category && !result.categories.includes(query.category) ? [query.category, ...result.categories] : result.categories).map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium">
          {t("age")}
          <select name="age" defaultValue={query.age} className={selectClass}>
            <option value="">{t("allAges")}</option>
            {GIFT_AGE_FILTERS.map((a) => (
              <option key={a} value={a}>
                {t(`ages.${a}`)}
              </option>
            ))}
          </select>
        </label>
        {shopOpen && (
          <label className="flex flex-col gap-1 text-sm font-medium">
            {t("retailerLabel")}
            <select name="retailer" defaultValue={query.retailer} className={selectClass}>
              <option value="">{t("allRetailers")}</option>
              {PHOTO_GIFT_RETAILERS.map((r) => (
                <option key={r.id} value={r.id}>
                  {t("fromRetailer", { retailer: r.name })}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="flex flex-col gap-1 text-sm font-medium">
          {t("sort")}
          <select name="sort" defaultValue={query.sort} className="rounded-lg border border-foreground/20 bg-background px-3 py-2">
            {GIFT_SORTS.map((s) => (
              <option key={s} value={s}>
                {t(`sorts.${s}`)}
              </option>
            ))}
          </select>
        </label>
        <button type="submit" className={buttonClass()}>
          {t("apply")}
        </button>
      </form>

      {query.age && <p className="mb-3 text-sm text-muted">{t("ageNote")}</p>}

      {showFavorites && (favorites.length > 0 || query.retailer) && (
        <section className="mb-8" aria-labelledby="kids-favorites" data-testid="kids-favorites">
          <h2 id="kids-favorites" className="font-display text-2xl font-bold">
            {t("favoritesTitle")}
          </h2>
          <p className="mb-3 text-sm text-muted">{t("favoritesIntro")}</p>
          {favorites.length === 0 ? (
            <Card>
              <p>{t("noResults")}</p>
            </Card>
          ) : (
            <GiftGrid items={favorites} hrefFor={(gid) => `/kids/${kid.id}/gifts/${gid}`} testId="favorites-grid" />
          )}
        </section>
      )}

      {nothingApplies && (
        <Card data-testid="no-results">
          <p>{t("noResults")}</p>
        </Card>
      )}

      {showStoreGifts && (
        <>
          {showFavorites && favorites.length > 0 && <h2 className="mb-2 font-display text-2xl font-bold">{t("storeGiftsTitle")}</h2>}
          <p className="mb-3 text-sm text-muted" data-testid="gift-count">
            {t("results", { count: result.total })}
          </p>
          {result.items.length === 0 ? (
            <Card>
              <p>{t("noResults")}</p>
            </Card>
          ) : (
            <GiftGrid items={result.items} hrefFor={(gid) => `/kids/${kid.id}/gifts/${gid}`} />
          )}
        </>
      )}

      {showStoreGifts && result.pages > 1 && (
        <nav className="mt-6 flex items-center justify-between gap-4 text-sm" aria-label={t("pageOf", { page: result.page, pages: result.pages })}>
          {result.page > 1 ? <Link href={pageHref(kid.id, query, result.page - 1)} className="underline underline-offset-4">← {t("prev")}</Link> : <span />}
          <span>{t("pageOf", { page: result.page, pages: result.pages })}</span>
          {result.page < result.pages ? <Link href={pageHref(kid.id, query, result.page + 1)} className="underline underline-offset-4">{t("next")} →</Link> : <span />}
        </nav>
      )}
    </>
  );
}

export default function GiftsPage(props: Props) {
  return (
    <main className="relative mx-auto w-full max-w-5xl flex-1 p-6">
      <SeasonGate>
        <Suspense fallback={null}>
          <Content params={props.params} searchParams={props.searchParams} />
        </Suspense>
      </SeasonGate>
      <HiddenElf page="gifts" />
    </main>
  );
}
