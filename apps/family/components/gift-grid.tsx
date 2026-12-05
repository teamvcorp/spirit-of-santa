/**
 * The grid of gift cards (photo, name, store, price in Christmas Magic, sold-out tag). Shared by the kid's gift
 * browser (/kids/<id>/gifts) and the parent's surprise search (/kids/<id>/surprise, 2026-11-08); each passes where
 * a card links to. Server component: the items come from browseGifts (@repo/wishlists/catalog).
 * S6: also the "Kids' favorites" grid (@repo/wishlists/favorites): a badge, the Spanish name when there is one, and
 * "Wished by N kids" ONLY when the server sent a total (it sends none below PHOTO_GIFT_FAVORITE_MIN_COUNT).
 */
import Image from "next/image";
import { getLocale, getTranslations } from "next-intl/server";
import { formatPoints } from "@repo/lib/format";
import { giftName, type GiftCard } from "@repo/wishlists/catalog";
import { Link } from "@/i18n/navigation";
import { NorthStar } from "@repo/ui/partner-icons";

export async function GiftGrid({ items, hrefFor, testId = "gift-grid" }: { items: GiftCard[]; hrefFor: (giftId: string) => string; testId?: string }) {
  const t = await getTranslations("Gifts");
  const locale = await getLocale();
  return (
    <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3" data-testid={testId}>
      {items.map((g) => {
        const name = giftName(g, locale);
        return (
        <li key={g.id} data-gift-id={g.id}>
          <Link href={hrefFor(g.id)} className="flex h-full flex-col overflow-hidden rounded-2xl border border-foreground/10 bg-surface shadow-card hover:border-accent focus-visible:border-accent">
            {g.photoUrl ? (
              <Image src={g.photoUrl} alt={t("photoAlt", { name })} width={400} height={300} className="aspect-[4/3] w-full object-cover" />
            ) : (
              <div className="aspect-[4/3] w-full bg-foreground/5" aria-hidden="true" />
            )}
            <div className="flex flex-1 flex-col gap-1 p-3">
              {g.favorite && (
                <p className="self-start rounded-full bg-accent px-2 py-0.5 text-xs font-semibold text-on-accent" data-testid="favorite-badge">
                  {t(`favoriteBadge.${g.favorite}`)}
                </p>
              )}
              <p className="font-semibold">{name}</p>
              <p className="flex items-center gap-1 text-sm text-muted">
                {t("fromStore", { store: g.storeName })}
                {/* Christmas Magic donor (North Star): recognition only, same order for everyone. */}
                {g.storeDonor && (
                  <span title={t("storeDonor")} data-testid="store-donor">
                    <NorthStar className="size-4" />
                    <span className="sr-only">{t("storeDonor")}</span>
                  </span>
                )}
              </p>
              <p className="mt-auto font-semibold">
                {t("cost", { points: formatPoints(g.costCentipoints) })}
                {g.soldOut && <span className="ml-2 rounded bg-foreground/10 px-2 py-0.5 text-xs font-medium">{t("soldOut")}</span>}
              </p>
              {g.wishedBy !== undefined && (
                <p className="text-sm text-muted" data-testid="wished-by">
                  {t("wishedBy", { count: g.wishedBy })}
                </p>
              )}
            </div>
          </Link>
        </li>
        );
      })}
    </ul>
  );
}
