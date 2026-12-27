/**
 * /shop/to-check: the private "Toys to check" list (docs/plans/toy-list.md). Admin only (here AND in every action).
 * Families see a toy only after an admin confirmed it and it became an Elf Shop item. Filters are a plain GET form, so
 * a filtered page can be bookmarked and works without JavaScript.
 */
import type { Metadata } from "next";
import { connection } from "next/server";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { requireRole } from "@repo/auth";
import { listToys, toyFilters, type ToyFilters } from "@repo/families/shop-candidates";
import { formatCents } from "@repo/lib/format";
import { isRetailerProductUrl, PHOTO_GIFT_RETAILERS, retailerName } from "@repo/lib/photo-gifts";
import { Button } from "@repo/ui/button";
import { Card } from "@repo/ui/card";
import { SelectField } from "@repo/ui/select-field";
import { TextField } from "@repo/ui/text-field";
import { authOptions } from "@/auth";
import { Link } from "@/i18n/navigation";
import { ShopNav } from "../shop-nav";
import { AsideButton, PublishForm, ReadyForm, UploadForm } from "./forms";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("ToyList");
  return { title: t("title"), robots: { index: false, follow: false } };
}

/** Adding 50 toys with their pictures takes a while (as on /shop). */
export const maxDuration = 300;

type Props = PageProps<"/[locale]/shop/to-check">;

/** The same filters, starting after another toy (null = from the start). */
const pageLink = (f: ToyFilters, after: string | null) => ({ pathname: "/shop/to-check", query: { status: f.ready ? "ready" : f.status, ...(f.retailer ? { store: f.retailer } : {}), ...(f.q ? { q: f.q } : {}), ...(f.strong ? { strong: "yes" } : {}), ...(after ? { after } : {}) } });

async function Content({ searchParams }: Pick<Props, "searchParams">) {
  await connection();
  await requireRole(authOptions, "admin");
  const f = toyFilters(await searchParams);
  const [{ rows, total, next, counts }, t, ts] = await Promise.all([listToys(f), getTranslations("ToyList"), getTranslations("Shop")]);
  const empty = counts.new + counts.added + counts.skipped === 0;
  return (
    <div className="flex flex-col gap-6">
      <Card data-testid="toy-upload-card">
        <UploadForm startOpen={empty} />
      </Card>

      {counts.ready > 0 && !f.ready && (
        <Card>
          <Link href={{ pathname: "/shop/to-check", query: { status: "ready" } }} className="inline-block py-2 text-lg font-semibold underline" data-testid="toy-see-ready">
            {t("ready.see", { count: counts.ready })}
          </Link>
        </Card>
      )}

      <Card data-testid="toy-list">
        <form method="get" className="mb-4 flex flex-wrap items-end gap-3" data-testid="toy-filters">
          <SelectField label={t("show")} name="status" defaultValue={f.ready ? "ready" : f.status}>
            <option value="ready">{t("ready.status", { count: counts.ready })}</option>
            <option value="new">{t("status.new", { count: counts.new })}</option>
            <option value="added">{t("status.added", { count: counts.added })}</option>
            <option value="skipped">{t("status.skipped", { count: counts.skipped })}</option>
          </SelectField>
          <SelectField label={t("store")} name="store" defaultValue={f.retailer}>
            <option value="">{t("allStores")}</option>
            {PHOTO_GIFT_RETAILERS.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </SelectField>
          <TextField label={t("search")} name="q" maxLength={60} autoComplete="off" defaultValue={f.q} />
          <label className="flex min-h-11 items-center gap-2 text-sm">
            <input type="checkbox" name="strong" value="yes" defaultChecked={f.strong} className="size-4" />
            {t("strongOnly")}
          </label>
          <Button type="submit" variant="secondary">
            {t("apply")}
          </Button>
        </form>
        <p className="mb-3 text-sm text-muted" data-testid="toy-total">
          {t("total", { count: total })}
        </p>
        {f.ready && <ReadyForm toys={rows.filter((r) => r.inShop === "no")} />}
        <ul className="flex flex-col gap-6">
          {(f.ready ? [] : rows).map((r) => (
            <li key={r.id} className="flex flex-col gap-2 border-t border-current/20 pt-4 text-sm" data-testid="toy" data-id={r.id}>
              <h2 className="text-base font-semibold">{r.name}</h2>
              <p>
                {retailerName(r.retailer)}
                {r.brand && <> · {r.brand}</>} · {r.priceCents ? formatCents(r.priceCents) : t("noPrice")}
                {r.regularCents && r.regularCents !== r.priceCents && <> ({t("regular", { price: formatCents(r.regularCents) })})</>} · {t("ageSays", { age: r.ageText || "?" })}
              </p>
              <p className="text-muted">
                {[r.availability, r.checkedOn && t("asOf", { day: r.checkedOn }), r.outlook && t("outlook", { text: r.outlook }), r.trend].filter(Boolean).join(" · ")}
              </p>
              {r.notes && <p className="text-muted">{r.notes}</p>}
              {r.thirdParty && (
                <p className="font-semibold text-berry" data-testid="toy-third-party">
                  {t("thirdParty", { seller: r.soldBy, store: retailerName(r.retailer) })}
                </p>
              )}
              {r.productUrl && isRetailerProductUrl(r.productUrl, r.retailer) && (
                <a href={r.productUrl} target="_blank" rel="noopener noreferrer" className="self-start py-1 underline">
                  {ts("openLink")}
                </a>
              )}
              {r.inShop !== "no" && (
                <p className="font-semibold" data-testid="toy-in-shop">
                  {t(r.inShop === "yes" ? "inShop" : "inShopUnshared")}
                </p>
              )}
              {r.status === "new" && r.inShop === "no" && (
                <details data-testid="toy-open">
                  <summary className="min-h-11 cursor-pointer py-2 font-semibold">{t("checkAndAdd")}</summary>
                  <PublishForm toy={r} />
                </details>
              )}
              {/* An added toy whose shop item is gone (a later season) can be put back on the list. */}
              {(r.status !== "added" || r.inShop === "no") && <AsideButton key={r.status} id={r.id} back={r.status !== "new"} />}
            </li>
          ))}
        </ul>
        {(f.after || next) && (
          <nav className="mt-6 flex items-center gap-4 text-sm" aria-label={t("pagesLabel")}>
            {f.after && (
              <Link href={pageLink(f, null)} className="py-2 underline" data-testid="toy-first">
                {t("fromStart")}
              </Link>
            )}
            {next && (
              <Link href={pageLink(f, next)} className="py-2 underline" data-testid="toy-next">
                {t("next")}
              </Link>
            )}
          </nav>
        )}
      </Card>
    </div>
  );
}

export default async function ToysToCheckPage({ searchParams }: Props) {
  const t = await getTranslations("ToyList");
  return (
    <main className="mx-auto w-full max-w-4xl flex-1 p-6">
      <h1 className="mb-2 text-2xl font-bold">{t("title")}</h1>
      <p className="mb-4 text-muted">{t("intro")}</p>
      <ShopNav current="to-check" />
      <Suspense fallback={null}>
        <Content searchParams={searchParams} />
      </Suspense>
    </main>
  );
}
