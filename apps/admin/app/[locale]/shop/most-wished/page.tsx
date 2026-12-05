/**
 * /shop/most-wished (Snap a Gift S6): products ranked by how many DISTINCT children want them this season (wish-list
 * entries + approved photo requests; @repo/wishlists/wished-by, the same counting rule as "Wished by N kids"). Admin
 * only. Totals only: no child, family or request is named or linked. Shows retailer, price, the retailer link
 * (re-checked against the allowlist before it renders) and whether the product is shared as a Kids' favorite.
 */
import type { Metadata } from "next";
import { connection } from "next/server";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { requireRole } from "@repo/auth";
import { formatCents } from "@repo/lib/format";
import { PHOTO_GIFT_FAVORITE_MIN_COUNT } from "@repo/lib/limits";
import { retailerName } from "@repo/lib/photo-gifts";
import { Card } from "@repo/ui/card";
import { mostWished } from "@repo/wishlists/favorites";
import { authOptions } from "@/auth";
import { ShopNav } from "../shop-nav";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Shop");
  return { title: t("mostWishedTitle"), robots: { index: false, follow: false } };
}

async function Content() {
  await connection();
  await requireRole(authOptions, "admin");
  const [{ rows }, t] = await Promise.all([mostWished(), getTranslations("Shop")]);
  return (
    <Card data-testid="most-wished">
      {rows.length === 0 ? (
        <p className="text-muted">{t("none")}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-current/20">
                <th className="py-2 pr-3">{t("colKids")}</th>
                <th className="py-2 pr-3">{t("colProduct")}</th>
                <th className="py-2 pr-3">{t("colRetailer")}</th>
                <th className="py-2 pr-3">{t("colPrice")}</th>
                <th className="py-2 pr-3">{t("colShare")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.productKey} className="border-b border-current/10 align-top" data-testid="most-wished-row" data-kids={r.kids} data-share={r.share}>
                  <td className="py-2 pr-3 font-semibold">{r.kids}</td>
                  <td className="py-2 pr-3">
                    {r.name}
                    {r.productUrl && (
                      <>
                        <br />
                        <a href={r.productUrl} target="_blank" rel="noopener noreferrer" className="break-all underline">
                          {t("openLink")}
                        </a>
                      </>
                    )}
                  </td>
                  <td className="py-2 pr-3">{retailerName(r.retailer)}</td>
                  <td className="py-2 pr-3">{formatCents(r.priceCents)}</td>
                  <td className="py-2 pr-3">{t(`shareState.${r.share}`)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

export default async function MostWishedPage() {
  const t = await getTranslations("Shop");
  return (
    <main className="mx-auto w-full max-w-4xl flex-1 p-6">
      <h1 className="mb-2 text-2xl font-bold">{t("mostWishedTitle")}</h1>
      <p className="mb-4 text-muted">{t("mostWishedIntro", { min: PHOTO_GIFT_FAVORITE_MIN_COUNT })}</p>
      <ShopNav current="most-wished" />
      <Suspense fallback={null}>
        <Content />
      </Suspense>
    </main>
  );
}
