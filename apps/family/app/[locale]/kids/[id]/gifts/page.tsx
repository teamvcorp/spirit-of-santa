/**
 * Gift browser for one kid (Phase 6 slice 2). Kids use it on the parent's signed-in device, so
 * NO PIN, like the kid page. Search / category / sort / page are plain URL params (a GET form):
 * shareable, works without JavaScript, and validated by `parseGiftQuery` (bad values = defaults).
 * Only approved stores' active items for this season are listed (@repo/wishlists/catalog).
 *
 * Snap a Gift S6: a "Kids' favorites" section ABOVE the store gifts (no category / one-store filter): public
 * house items Spirit of Santa buys online (@repo/wishlists/favorites), each with a badge and, only from 5 children up,
 * "Wished by N kids" (a total, never who). Shown only while the Snap a Gift switch is on (the kill switch closes the
 * Elf Shop too). New filters: retailer (favorites only: store gifts have none), age (gifts that SAY their age) and the
 * "Most wished" sort. All URL params, Zod-checked by parseGiftQuery.
 *
 * Owner 2026-12-26: the first tile on "Our stores" is Spirit of Santa's own Elf Shop. Its link arrives here as
 * ?store=<the house store's slug> (`elfOnly` below): then ONLY the Kids' favorites section shows (the public Elf Shop
 * gifts), with the same "Gifts from … / Show all stores" line a partner store gets. Nothing new is read for it:
 * kidsFavorites already returns public house items only (`privateForKidId: null` + a `favorite` listing), so a
 * child's private photo gift can never appear here. ONE pager serves both sections (owner 2026-12-26, hundreds of toys):
 * page N shows page N of each, and the longer one decides how many pages there are. While the Snap a Gift switch is off the Elf Shop is closed
 * everywhere, so the slug is ignored (all store gifts), exactly like any unknown store slug.
 */
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { getKid } from "@repo/families/kids";
import { browseGifts, GIFT_SORTS, parseGiftQuery, type GiftQuery } from "@repo/wishlists/catalog";
import { kidsFavoritesPage } from "@repo/wishlists/favorites";
import { GIFT_AGE_FILTERS, PHOTO_GIFT_RETAILERS } from "@repo/lib/photo-gifts";
import { HOUSE_STORE_SLUG } from "@repo/lib/store";
import { photoGiftsSwitchOn } from "@repo/payments/settings";
import { Card } from "@repo/ui/card";
import { Alert } from "@repo/ui/alert";
import { getSeasonState } from "@repo/stores/season";
import { Link } from "@/i18n/navigation";
import { requireParent } from "@/lib/parent";
import { buttonClass } from "@repo/ui/button";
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
  const [{ id }, sp, t, tPartners] = await Promise.all([params, searchParams, getTranslations("Gifts"), getTranslations("Partners")]);
  const [kid, season, shopOpen] = await Promise.all([getKid(parent, id), getSeasonState(), photoGiftsSwitchOn()]);
  if (!kid) notFound(); // another family's kid looks the same as a missing one
  const parsed = parseGiftQuery(sp);
  // S6 review: the retailer filter only exists while the Elf Shop is open (its select is hidden otherwise), so an old
  // ?retailer= link with the switch off is ignored instead of hiding every gift.
  const query: GiftQuery = shopOpen ? { ...parsed } : { ...parsed, retailer: "" };
  // "Our stores" → our own Elf Shop tile: only the Elf Shop's public gifts (see the header). A fixed slug compared
  // with a Zod-checked URL value; never while the kill switch is off.
  const elfOnly = shopOpen && parsed.store === HOUSE_STORE_SLUG;
  // Review 2026-12-26: Elf Shop gifts have no category, so in the Elf Shop view the category filter is hidden and an
  // old link that still carries one is ignored (it would otherwise always say "nothing found").
  if (elfOnly) query.category = "";
  // Kids' favorites have no category and no partner store: those filters show store gifts only.
  const favoritesApply = shopOpen && !query.category && (!query.store || elfOnly);
  // A retailer filter means "Kids' favorites from that shop": store gifts never have a retailer, so hide their grid.
  // Elf Shop only: partner stores' gifts are not "from this store", so their grid is hidden too.
  const storeGiftsApply = !query.retailer && !elfOnly;
  const load = () => Promise.all([browseGifts(query), favoritesApply ? kidsFavoritesPage(query) : Promise.resolve({ items: [], total: 0, pages: 0 })]);
  let [result, favorites] = await load();
  const storePages = storeGiftsApply && result.total > 0 ? result.pages : 0;
  const pages = Math.max(1, favorites.pages, storePages);
  if (query.page > pages) {
    // An old or edited link past the end shows the last page.
    query.page = pages;
    [result, favorites] = await load();
  }
  const showFavorites = favoritesApply && (query.page === 1 || favorites.items.length > 0);
  // Not an empty "0 gifts" box under a page full of Elf Shop gifts, and nothing twice once the store gifts have run out.
  const showStoreGifts = storeGiftsApply && query.page <= Math.max(1, storePages) && (result.total > 0 || favorites.total === 0);
  // The store the list is narrowed to, for the "Gifts from …" line and the search form's hidden field: a partner
  // (browseGifts found it) or our own Elf Shop (named by the messages, so Spanish says "Tienda de los duendes").
  const storeFilter = result.store ?? (elfOnly ? { slug: HOUSE_STORE_SLUG, name: tPartners("house.name") } : null);
  // Retailer + category / store: neither section applies. Say "nothing found" rather than show a blank.
  const nothingApplies = !favoritesApply && !storeGiftsApply;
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
      {storeFilter && (
        <p className="mb-4 flex flex-wrap items-baseline gap-x-3 font-semibold" data-testid="store-filter">
          {elfOnly ? t("onlyElfShop") : t("onlyStore", { store: storeFilter.name })}
          <Link href={pageHref(kid.id, { ...query, store: "" }, 1)} className="text-sm font-normal underline underline-offset-4">
            {t("allStores")}
          </Link>
        </p>
      )}

      {/* GET form: the filters live in the URL (no Server Action needed for reading). */}
      <form method="get" className="mb-6 grid gap-3 sm:grid-cols-2 sm:items-end lg:grid-cols-[minmax(0,1fr)_auto_auto_auto_auto_auto]" role="search">
        {storeFilter && <input type="hidden" name="store" value={storeFilter.slug} />}
        <label className="flex flex-col gap-1 text-sm font-medium">
          {t("searchLabel")}
          <input name="q" type="search" defaultValue={query.q} maxLength={60} placeholder={t("searchPlaceholder")} className="rounded-lg border border-foreground/20 bg-background px-3 py-2" />
        </label>
        <label className={elfOnly ? "hidden" : "flex flex-col gap-1 text-sm font-medium"}>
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

      {/* Elf Shop only with nothing to show (an empty shop, or a search with no match): still say so, never a blank page. */}
      {showFavorites && (favorites.items.length > 0 || query.retailer || elfOnly) && (
        <section className="mb-8" aria-labelledby="kids-favorites" data-testid="kids-favorites">
          <h2 id="kids-favorites" className="font-display text-2xl font-bold">
            {t("favoritesTitle")}
          </h2>
          <p className="mb-3 text-sm text-muted">{t("favoritesIntro")}</p>
          {favorites.total > 0 && (
            <p className="mb-3 text-sm text-muted" data-testid="favorites-count">
              {t("results", { count: favorites.total })}
            </p>
          )}
          {favorites.items.length === 0 ? (
            <Card>
              <p>{t("noResults")}</p>
            </Card>
          ) : (
            <GiftGrid items={favorites.items} hrefFor={(gid) => `/kids/${kid.id}/gifts/${gid}`} testId="favorites-grid" />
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
          {showFavorites && favorites.items.length > 0 && <h2 className="mb-2 font-display text-2xl font-bold">{t("storeGiftsTitle")}</h2>}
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

      {pages > 1 && (
        <nav className="mt-6 flex items-center justify-between gap-4" aria-label={t("pageOf", { page: query.page, pages })} data-testid="gift-pages">
          {query.page > 1 ? <Link href={pageHref(kid.id, query, query.page - 1)} className={buttonClass()} data-testid="page-prev">← {t("prev")}</Link> : <span />}
          <span className="text-sm">{t("pageOf", { page: query.page, pages })}</span>
          {query.page < pages ? <Link href={pageHref(kid.id, query, query.page + 1)} className={buttonClass()} data-testid="page-next">{t("next")} →</Link> : <span />}
        </nav>
      )}
    </>
  );
}

export default function GiftsPage(props: Props) {
  return (
    <main className="relative mx-auto w-full max-w-5xl flex-1 p-6">
      {/* No <SeasonGate> on purpose (owner 2026-12-26): the gift shop can be looked at all year. Adding stays shut outside
          the season: the page says so, and the wish-list engine refuses it on the server. */}
      <Suspense fallback={<div role="status" aria-busy="true" className="min-h-40" />}>
        <Content params={props.params} searchParams={props.searchParams} />
      </Suspense>
      <HiddenElf page="gifts" />
    </main>
  );
}
