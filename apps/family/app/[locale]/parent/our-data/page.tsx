/**
 * /parent/our-data (Phase 8 slice 2b, COPPA): everything Spirit of Santa stores about this family and each child,
 * in plain language, plus a JSON download. PIN required. Data: @repo/families/data-export (one source for both).
 */
import type { Metadata } from "next";
import { connection } from "next/server";
import { getLocale, getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { publicFamilyAlias } from "@repo/deeds/other-text";
import { familyDataExport } from "@repo/families/data-export";
import { formatPoints } from "@repo/lib/format";
import { DEED_OFFER_PURGE_DAYS, FAMILY_HELPER_PURGE_DAYS, PAGE_REQUEST_RETENTION_DAYS, PHOTO_GIFT_RETENTION_DAYS } from "@repo/lib/limits";
import { intlLocale } from "@repo/lib/locales";
import { startOfDayInZone } from "@repo/lib/season";
import { localizePath } from "@repo/i18n/paths";
import { Alert } from "@repo/ui/alert";
import { buttonClass } from "@repo/ui/button";
import { Card } from "@repo/ui/card";
import { Link } from "@/i18n/navigation";
import { requireUnlockedPage } from "@/lib/parent";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("OurData");
  return { title: t("title"), robots: { index: false, follow: false }, referrer: "no-referrer" };
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid grid-cols-1 gap-x-4 py-1 sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)]">
      <dt className="text-sm text-muted">{label}</dt>
      <dd className="break-words">{value}</dd>
    </div>
  );
}

async function Content() {
  await connection();
  const parent = await requireUnlockedPage("/parent/our-data");
  const [locale, t, tOffers, tPhones] = await Promise.all([getLocale(), getTranslations("OurData"), getTranslations("DeedOffers.parent"), getTranslations("Reminders")]);
  // Part of the day in the parent's words (the same labels the parent queue uses; unknown values shown as stored).
  const tParts = (p: string) => (["morning", "afternoon", "evening", "any"].includes(p) ? tOffers(`parts.${p}` as never) : p);
  const data = await familyDataExport(parent, locale);
  if (!data) return <Alert tone="error">{t("notFound")}</Alert>;
  const il = intlLocale(locale);
  const day = (d: Date | null) => (d ? new Date(d).toLocaleDateString(il, { dateStyle: "medium", timeZone: "America/Chicago" }) : t("none"));
  const pts = (c: number) => t("magic", { magic: formatPoints(c, il) });
  const yes = (b: boolean) => (b ? t("yes") : t("no"));
  const a = data.family.deliveryAddress;
  return (
    <div className="flex flex-col gap-6">
      <a href={localizePath("/parent/our-data/download", locale)} className={buttonClass("primary", "self-start")} data-testid="download" download>
        {t("download")}
      </a>
      <Card>
        <h2 className="mb-2 text-lg font-semibold">{t("parentTitle")}</h2>
        <dl>
          <Row label={t("email")} value={data.parent.email} />
          <Row label={t("name")} value={data.parent.name ?? t("none")} />
          <Row label={t("language")} value={data.parent.language === "es" ? "Español" : "English"} />
          <Row label={t("created")} value={day(data.parent.accountCreated)} />
          {/* News list (2026-11-12): our consent record for this email. */}
          <Row
            label={t("news")}
            value={
              data.news
                ? t(data.news.status === "subscribed" ? "newsOn" : "newsOff", { version: data.news.wordingVersion, date: day(data.news.agreedAt), stopped: day(data.news.unsubscribedAt) })
                : t("none")
            }
          />
        </dl>
      </Card>
      <Card>
        <h2 className="mb-2 text-lg font-semibold">{t("familyTitle")}</h2>
        <dl>
          <Row label={t("familyName")} value={data.family.familyName} />
          {/* "shown publicly" uses THE public rule (switch on AND not hidden / not waiting for our team), so it never claims
              more or less than what strangers really see on a QR page. */}
          <Row
            label={t("alias")}
            value={
              data.family.publicAlias
                ? `${data.family.publicAlias} (${publicFamilyAlias({ alias: data.family.publicAlias, showAliasPublicly: data.family.showAliasPublicly, aliasReview: data.family.aliasReview, aliasParentOk: data.family.aliasParentApproved }) ? t("shown") : t("hidden")})`
                : t("none")
            }
          />
          {/* Review fix 2026-12-10: we hold a fingerprint of a nickname our team hid (settings.ts), so say so. */}
          {data.family.hiddenNicknameRemembered && <Row label={t("hiddenNickname")} value={t("hiddenNicknameValue")} />}
          <Row label={t("zip")} value={data.family.zip ?? t("none")} />
          <Row
            label={t("address")}
            value={a ? [a.name, a.line1, a.line2, `${a.city}, ${a.state} ${a.zip}`].filter(Boolean).join(", ") : data.family.deliveryAddressUnreadable ? t("addressUnreadable") : t("none")}
          />
          <Row label={t("emails")} value={Object.entries(data.family.emailSettings).map(([k, on]) => `${t(`emailKinds.${k}` as never)}: ${yes(on)}`).join(" · ")} />
          <Row label={t("consent")} value={t("consentValue", { version: data.family.consent.version ?? "—", date: day(data.family.consent.acceptedAt) })} />
          <Row label={t("pin")} value={yes(data.family.pinSet)} />
        </dl>
      </Card>
      <Card data-testid="payments">
        <h2 className="mb-2 text-lg font-semibold">{t("paymentsTitle", { count: data.payments.length })}</h2>
        {data.payments.length === 0 ? (
          <p className="text-sm text-muted">{t("none")}</p>
        ) : (
          <ul className="list-disc pl-5 text-sm">
            {data.payments.map((pm, i) => (
              <li key={i}>
                {t("paymentLine", {
                  purpose: t(`purpose.${pm.purpose}` as never),
                  amount: (pm.amountCents / 100).toLocaleString(il, { style: "currency", currency: pm.currency.toUpperCase() }),
                  date: day(pm.paidAt),
                  children: pm.children.join(", ") || "—",
                })}
                {pm.refundedCents > 0 ? ` · ${t("refunded")}` : ""}
              </li>
            ))}
          </ul>
        )}
      </Card>
      {/* Deed helpers (H5): shown only once the family has ever had a helper or an offer/request. The place and a
          requester's contact details are the parent's to see (this page is behind the PIN); requests whose email was
          never confirmed are only counted (the parent never saw them). */}
      {(data.goodDeedHelpers.length > 0 || data.goodDeedOffers.length > 0 || data.unconfirmedRequests > 0) && (
        <Card data-testid="helpers-data">
          <h2 className="mb-2 text-lg font-semibold">{t("helpersTitle", { count: data.goodDeedHelpers.length })}</h2>
          {data.goodDeedHelpers.length === 0 ? (
            <p className="text-sm text-muted">{t("none")}</p>
          ) : (
            <ul className="list-disc pl-5 text-sm">
              {data.goodDeedHelpers.map((h, i) => (
                <li key={i}>
                  {t("helperLine", { name: h.name, status: t(`helperStatus.${h.status}` as never), email: h.email ?? t("none"), children: h.children.join(", ") || "—" })}
                </li>
              ))}
            </ul>
          )}
          <h2 className="mb-2 mt-4 text-lg font-semibold">{t("offersTitle", { count: data.goodDeedOffers.length })}</h2>
          {data.goodDeedOffers.length === 0 ? (
            <p className="text-sm text-muted">{t("none")}</p>
          ) : (
            <ul className="list-disc pl-5 text-sm" data-testid="offers-data">
              {data.goodDeedOffers.map((o, i) => (
                <li key={i}>
                  {t("offerLine", {
                    date: day(startOfDayInZone(o.day)),
                    deed: o.ownWords || o.deed || t("aDeed"),
                    children: o.children.join(", ") || "—",
                    part: tParts(o.partOfDay),
                    where: o.where,
                    status: t(`offerStatus.${o.status}` as never),
                  })}{" "}
                  {o.from === "helper"
                    ? o.helperName
                      ? t("offerFromHelper", { name: o.helperName })
                      : t("offerFromGoneHelper")
                    : o.requester
                      ? t("offerFromPublic", { name: o.requester.name, contact: [o.requester.email, o.requester.phone].filter(Boolean).join(", ") })
                      : ""}
                </li>
              ))}
            </ul>
          )}
          {data.unconfirmedRequests > 0 && <p className="mt-2 text-sm text-muted">{t("unconfirmed", { count: data.unconfirmedRequests })}</p>}
          <p className="mt-2 text-sm text-muted">{t("offersNote", { days: DEED_OFFER_PURGE_DAYS, helperDays: FAMILY_HELPER_PURGE_DAYS })}</p>
        </Card>
      )}
      {/* Good-deed reminders (2026-12-21): the phones reminders are on for. Never the push address or keys (data-export.ts). */}
      {data.reminderPhones.length > 0 && (
        <Card data-testid="phones-data">
          <h2 className="mb-2 text-lg font-semibold">{t("phonesTitle", { count: data.reminderPhones.length })}</h2>
          <ul className="list-disc pl-5 text-sm">
            {data.reminderPhones.map((d, i) => (
              <li key={i}>
                {t("phoneLine", {
                  kind: tPhones(`kind.${d.kind}` as never),
                  children: d.children.join(", ") || "—",
                  date: day(d.addedAt),
                  last: d.lastNotifiedAt ? day(d.lastNotifiedAt) : t("none"),
                })}
              </li>
            ))}
          </ul>
          <p className="mt-2 text-sm text-muted">{t("phonesNote")}</p>
        </Card>
      )}
      {/* Browsers linked to "Request from Santa". Never the keys (data-export.ts). */}
      {data.linkedBrowsers.length > 0 && (
        <Card data-testid="browsers-data">
          <h2 className="mb-2 text-lg font-semibold">{t("browsersTitle", { count: data.linkedBrowsers.length })}</h2>
          <ul className="list-disc pl-5 text-sm">
            {data.linkedBrowsers.map((d, i) => (
              <li key={i}>{t("browserLine", { name: t(`browserName.${d.name}` as never), children: d.children.join(", ") || "—", date: day(d.linkedAt) })}</li>
            ))}
          </ul>
        </Card>
      )}
      {data.children.map((k) => (
        <Card key={k.firstName + k.birthYear} data-testid="child-data">
          <h2 className="mb-2 text-lg font-semibold">{k.firstName}</h2>
          <dl>
            <Row label={t("displayName")} value={k.displayName} />
            <Row label={t("birthYear")} value={String(k.birthYear)} />
            <Row label={t("registered")} value={k.registered ? day(k.registeredAt) : t("no")} />
            <Row label={t("available")} value={pts(k.christmasMagic.availableCentipoints)} />
            <Row label={t("held")} value={pts(k.christmasMagic.heldForGiftsCentipoints)} />
            {/* Deed helpers (H5): the parent's per-child sharing switch (Kid.publicAsks). */}
            <Row label={t("publicAsks")} value={yes(k.goodDeedRequestsOn)} />
          </dl>
          <h3 className="mb-1 mt-4 font-semibold">{t("wishList", { count: k.wishList.length })}</h3>
          <ul className="list-disc pl-5 text-sm">
            {k.wishList.map((g, i) => (
              <li key={i}>{t("giftLine", { gift: g.gift, status: t(`giftStatus.${g.status}` as never), funded: formatPoints(g.fundedCentipoints, il), cost: formatPoints(g.costCentipoints, il) })}</li>
            ))}
          </ul>
          {/* Snap a Gift (S7): shown only once it was ever used for this child (switch record or a stored request). */}
          {(k.snapAGift.switchedOnAt || k.snapAGift.requests.length > 0) && (
            <div data-testid="snap-data">
              <h3 className="mb-1 mt-4 font-semibold">{t("snapTitle", { count: k.snapAGift.requests.length })}</h3>
              <dl>
                <Row label={t("snapSwitch")} value={k.snapAGift.switchedOnAt ? t("snapOn", { version: k.snapAGift.noticeVersion ?? "—", date: day(k.snapAGift.switchedOnAt) }) : t("snapOff")} />
                <Row label={t("snapMax")} value={k.snapAGift.highestPriceCents === null ? t("snapNoMax") : (k.snapAGift.highestPriceCents / 100).toLocaleString(il, { style: "currency", currency: "USD" })} />
              </dl>
              <ul className="list-disc pl-5 text-sm">
                {k.snapAGift.requests.map((r, i) => (
                  <li key={i}>
                    {t("snapLine", { date: day(r.sentAt), product: [r.brand, r.product].filter(Boolean).join(" "), status: t(`snapStatus.${r.status}` as never) })}
                  </li>
                ))}
              </ul>
              <p className="mt-1 text-sm text-muted">{t("snapNote", { days: PHOTO_GIFT_RETENTION_DAYS })}</p>
            </div>
          )}
          {/* "Request from Santa": shown only once it was ever used for this child. The link is plain text on purpose. */}
          {(k.webRequests.switchedOnAt || k.webRequests.requests.length > 0) && (
            <div data-testid="web-requests-data">
              <h3 className="mb-1 mt-4 font-semibold">{t("webTitle", { count: k.webRequests.requests.length })}</h3>
              <dl>
                <Row label={t("snapSwitch")} value={k.webRequests.switchedOnAt ? t("snapOn", { version: k.webRequests.noticeVersion ?? "—", date: day(k.webRequests.switchedOnAt) }) : t("snapOff")} />
              </dl>
              <ul className="list-disc pl-5 text-sm">
                {k.webRequests.requests.map((r, i) => (
                  <li key={i} className="break-words">
                    {t("webLine", { date: day(r.sentAt), product: r.title || t("webNoTitle"), link: r.link, status: t(`webStatus.${r.status}` as never) })}
                  </li>
                ))}
              </ul>
              <p className="mt-1 text-sm text-muted">{t("webNote", { days: PAGE_REQUEST_RETENTION_DAYS })}</p>
            </div>
          )}
          <h3 className="mb-1 mt-4 font-semibold">{t("deeds", { count: k.goodDeeds.length })}</h3>
          <ul className="list-disc pl-5 text-sm">
            {k.goodDeeds.map((d, i) => (
              <li key={i}>
                {day(d.recordedAt)}: {d.ownWords || d.deed || t("aDeed")}
              </li>
            ))}
          </ul>
          <h3 className="mb-1 mt-4 font-semibold">{t("votes", { count: k.votes.length })}</h3>
          <p className="text-sm">{k.votes.map((v) => `${v.day} ${t(`vote.${v.vote}` as never)}`).join(" · ") || t("none")}</p>
          <p className="mt-4 text-sm text-muted">{t("historyNote", { count: k.magicHistory.length })}</p>
        </Card>
      ))}
      <p className="text-sm text-muted">
        {t("changeNote")}{" "}
        <Link href="/parent/delete-account" className="underline underline-offset-4">
          {t("deleteLink")}
        </Link>
      </p>
    </div>
  );
}

export default async function OurDataPage() {
  const t = await getTranslations("OurData");
  return (
    <main className="mx-auto w-full max-w-3xl flex-1 p-6">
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
