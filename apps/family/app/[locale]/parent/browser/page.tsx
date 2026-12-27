/**
 * /parent/browser (PIN): the browser add-on "Request from Santa". The parent reads what it sends, picks children, gets
 * a one-time code to type into the add-on, and can unlink a browser. Never indexed. Rules: @repo/families/extension.
 */
import type { Metadata } from "next";
import { connection } from "next/server";
import { getFormatter, getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { listBrowsers } from "@repo/families/extension";
import { listKids } from "@repo/families/kids";
import { parentSnapView } from "@repo/families/photo-gifts";
import { EXTENSION_DEVICE_IDLE_DAYS, EXTENSION_DEVICES_PER_FAMILY } from "@repo/lib/limits";
import { EXTENSION_STORE_LINKS } from "@repo/lib/page-requests";
import { startOfDayInZone } from "@repo/lib/season";
import { buttonClass } from "@repo/ui/button";
import { Card } from "@repo/ui/card";
import { Link } from "@/i18n/navigation";
import { requireUnlockedPage } from "@/lib/parent";
import { BrowserRow, CodeForm, DeviceNote } from "./browser-forms";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("BrowserButton");
  return { title: t("title"), robots: { index: false, follow: false } };
}

async function Content() {
  await connection();
  const parent = await requireUnlockedPage("/parent/browser");
  const [allKids, snap, browsers, t, format] = await Promise.all([listKids(parent), parentSnapView(parent), listBrowsers(parent), getTranslations("BrowserButton"), getFormatter()]);
  const on = new Set(snap.kids.filter((k) => k.optedIn).map((k) => k.id));
  const kids = allKids.filter((k) => on.has(k.id)).map((k) => ({ id: k.id, name: k.firstName }));
  const day = (d: Date) => format.dateTime(d, { dateStyle: "medium" });
  const stores = (["chrome", "edge"] as const).filter((s) => EXTENSION_STORE_LINKS[s]);
  return (
    <>
      <DeviceNote />
      <Card className="mb-6">
        <h2 className="mb-2 text-lg font-semibold">{t("getTitle")}</h2>
        {stores.length === 0 ? (
          <p className="text-muted">{t("soon")}</p>
        ) : (
          <p className="flex flex-wrap gap-3">
            {stores.map((s) => (
              <a key={s} href={EXTENSION_STORE_LINKS[s]!} target="_blank" rel="noreferrer" className={buttonClass("secondary")}>
                {t(`store.${s}`)}
              </a>
            ))}
          </p>
        )}
      </Card>
      <Card className="mb-6">
        <h2 className="mb-2 text-lg font-semibold">{t("linkTitle")}</h2>
        <p className="mb-4 text-sm text-muted" data-testid="browser-consent">
          {t("consent")}
        </p>
        {kids.length === 0 ? (
          <p data-testid="browser-no-kids">{t("noKids")}</p>
        ) : browsers.length >= EXTENSION_DEVICES_PER_FAMILY ? (
          <p>{t("errors.tooMany", { max: EXTENSION_DEVICES_PER_FAMILY })}</p>
        ) : (
          <CodeForm kids={kids} />
        )}
      </Card>
      <Card data-testid="browser-list">
        <h2 className="mb-1 text-lg font-semibold">{t("listTitle")}</h2>
        <p className="mb-3 text-sm text-muted">{t("listIntro", { days: EXTENSION_DEVICE_IDLE_DAYS })}</p>
        {browsers.length === 0 ? (
          <p className="text-muted">{t("none")}</p>
        ) : (
          <ul className="flex flex-col divide-y divide-foreground/10">
            {browsers.map((b) => (
              <BrowserRow
                key={b.id}
                id={b.id}
                label={b.label}
                lines={[t("kidsLine", { names: b.kidNames.join(", ") }), b.lastUsedOn ? t("used", { linked: day(b.linkedAt), used: day(startOfDayInZone(b.lastUsedOn)) }) : t("linked", { linked: day(b.linkedAt) })]}
              />
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}

export default async function BrowserPage() {
  const t = await getTranslations("BrowserButton");
  return (
    <main className="mx-auto w-full max-w-2xl flex-1 p-6">
      <Link href="/parent" className="mb-4 inline-block text-sm underline underline-offset-4">
        ← {t("back")}
      </Link>
      <h1 className="mb-1 text-2xl font-bold">{t("title")}</h1>
      <p className="mb-6 text-muted">{t("intro")}</p>
      <Suspense fallback={null}>
        <Content />
      </Suspense>
    </main>
  );
}
