/**
 * One gift (Phase 6 slice 2): photo, name, store, price in points, stock, and the kid's
 * "Add to my wish list" button (NO PIN). The page works out WHY a kid can't add (so the button
 * explains itself); the engine re-checks every rule when the button is pressed.
 * Opening the page counts one store "view" (recordItemView: hashed visitor, once a day, never
 * stores who looked; it never breaks the page if counting fails).
 * S6 Kids' favorites: a public house item opens here only while the Snap a Gift switch is on (favoritesOpen). Its hint
 * uses the photo-gift money rules (parent's max, backed Christmas Magic for the whole price: favoriteAddHint), and its
 * page shows the badge + "Wished by N kids" (only from 5 up). No store view is counted for it (no partner store).
 */
import type { Metadata } from "next";
import Image from "next/image";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { after, connection } from "next/server";
import { getLocale, getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { clientIp } from "@repo/auth/rate-limit";
import { getKid } from "@repo/families/kids";
import { formatPoints } from "@repo/lib/format";
import { MIN_CENTIPOINTS_TO_ADD_ITEM } from "@repo/lib/limits";
import { recordItemView } from "@repo/stores/engagement";
import { giftDetail, giftName, kidWishList } from "@repo/wishlists/catalog";
import { favoriteAddHint } from "@repo/families/elf-shop";
import { getGiftWrap } from "@repo/families/settings";
import { itemPriceCentsToCentipoints } from "@repo/lib/points";
import { photoGiftsSwitchOn } from "@repo/payments/settings";
import { countsTowardCap } from "@repo/wishlists/rules";
import { Card } from "@repo/ui/card";
import { Link } from "@/i18n/navigation";
import { requireParent } from "@/lib/parent";
import { AddGiftForm } from "./add-form";
import { HiddenElf } from "@/components/hidden-elf";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Gifts");
  return { title: t("detailTitle"), robots: { index: false, follow: false } };
}

type Props = PageProps<"/[locale]/kids/[id]/gifts/[itemId]">;

async function Content({ params }: Pick<Props, "params">) {
  await connection();
  const parent = await requireParent();
  const [{ id, itemId }, t, locale, shopOpen] = await Promise.all([params, getTranslations("Gifts"), getLocale(), photoGiftsSwitchOn()]);
  // forKidId: this child's own private photo gift may open here, nobody else's (Snap a Gift S1). Safe to pass in
  // parallel: if the child isn't this parent's (getKid null), the page 404s before showing anything.
  const [kid, gift, list] = await Promise.all([getKid(parent, id), giftDetail(itemId, undefined, { forKidId: id, favoritesOpen: shopOpen }), kidWishList(parent, id)]);
  if (!kid || !list) notFound();
  if (!gift) notFound(); // inactive item / store not approved / other season: same as missing
  // Gift wrapping (owner 2026-12-25): what this family's wrapping adds to the gift, so the page shows the whole
  // amount BEFORE the add (the engine composes the same sum on the server: @repo/lib/gift-cost).
  const wrapCents = (await getGiftWrap(parent))?.wrapCents ?? 0;
  const wrapPoints = itemPriceCentsToCentipoints(wrapCents);

  const viewer = { familyId: parent.familyId ?? undefined, ip: clientIp(await headers()) };
  if (!gift.favorite) after(() => recordItemView(gift.id, viewer)); // after the page is sent: never slows it down
  const name = giftName(gift, locale);

  // Same order as the engine checks them, so the hint matches what pressing would say.
  const blocked = !list.seasonOpen
    ? "seasonNotOpen"
    : !kid.registered
      ? "notRegistered"
      : gift.soldOut
        ? "soldOut"
        : list.rows.some((r) => r.itemId === gift.id && countsTowardCap(r.status))
          ? "alreadyListed"
          : list.onList + list.waiting >= kid.itemCap // waiting snap requests hold slots too (engine/slots.ts)
            ? "cap"
            : gift.favorite
              ? await favoriteAddHint(kid.id, gift.costCentipoints, undefined, wrapCents) // same money rules as the engine's favorite mode
              : kid.availableCentipoints < MIN_CENTIPOINTS_TO_ADD_ITEM
                ? "noPoints"
                : null;

  return (
    <>
      <Link href={`/kids/${kid.id}/gifts`} className="mb-4 inline-block text-sm underline underline-offset-4">
        ← {t("browseTitle")}
      </Link>
      <Card>
        <div className="grid gap-6 md:grid-cols-2">
          {gift.photoUrl ? (
            <Image src={gift.photoUrl} alt={t("photoAlt", { name })} width={640} height={480} className="aspect-[4/3] w-full rounded-lg object-cover" priority />
          ) : (
            <div className="aspect-[4/3] w-full rounded-lg bg-foreground/5" aria-hidden="true" />
          )}
          <div className="flex flex-col gap-3">
            {gift.favorite && (
              <p className="self-start rounded-full bg-accent px-2 py-0.5 text-sm font-semibold text-on-accent" data-testid="favorite-badge">
                {t(`favoriteBadge.${gift.favorite}`)}
              </p>
            )}
            <h1 className="text-3xl font-bold">{name}</h1>
            <p className="text-muted">{t("fromStore", { store: gift.storeName })}</p>
            <p className="font-display text-3xl font-bold text-accent-text" data-testid="gift-cost">
              {t("cost", { points: formatPoints(gift.costCentipoints) })}
              {gift.soldOut && <span className="ml-2 rounded bg-foreground/10 px-2 py-0.5 text-sm font-medium">{t("soldOut")}</span>}
            </p>
            {wrapPoints > 0 && (
              <p className="text-sm" data-testid="wrap-part" data-total={gift.costCentipoints + wrapPoints}>
                {t("wrapPart", { points: formatPoints(wrapPoints), total: formatPoints(gift.costCentipoints + wrapPoints) })}
              </p>
            )}
            {gift.wishedBy !== undefined && (
              <p className="text-sm text-muted" data-testid="wished-by">
                {t("wishedBy", { count: gift.wishedBy })}
              </p>
            )}
            {gift.description && <p className="whitespace-pre-line">{gift.description}</p>}
            <p className="text-sm">{t("youHave", { name: kid.firstName, points: formatPoints(kid.availableCentipoints) })}</p>
            <p className="text-sm text-muted">{t(gift.favorite ? "favoriteHowFunding" : "howFunding")}</p>
            {/* Soft prices rule 11: say BEFORE the add that this price follows the retailers until the gift is fully funded. */}
            {gift.favorite && <p className="text-sm text-muted" data-testid="soft-price-note">{t("softPriceNote")}</p>}
            <AddGiftForm kidId={kid.id} itemId={gift.id} blocked={blocked} cap={kid.itemCap} />
          </div>
        </div>
      </Card>
    </>
  );
}

export default function GiftPage(props: Props) {
  return (
    <main className="relative mx-auto w-full max-w-4xl flex-1 p-6">
      {/* No <SeasonGate> on purpose (owner 2026-12-26): gifts can be looked at all year; the add button explains when it is
          shut (`blocked` above) and the engine refuses it on the server. */}
      <Suspense fallback={<div role="status" aria-busy="true" className="min-h-40" />}>
        <Content params={props.params} />
      </Suspense>
      <HiddenElf page="gift" />
    </main>
  );
}
