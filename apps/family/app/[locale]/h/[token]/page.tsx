/**
 * /h/<token>: a good-deed helper's personal page (deed helpers H2). PUBLIC (no account: the link is the key; the
 * parent can kill it any time). Never indexed; no referrer (the token is in the URL); rate-limited per visitor.
 *
 * Shows ONLY: the children this helper may post for, by DISPLAY NAME; the family nickname if the parent switched it on
 * and no admin hid it (publicFamilyAlias, the one public rule; the parent's save counts as approval); the deed catalog; and THIS helper's own offers
 * with their status. Never another helper's offers, never a first name, never the place back.
 *
 * H4, a DONE offer (the parent recorded the deed): "Say thanks / Tip" opens the deed's own /d/<token> page (thankDeed /
 * startTip, the suggested tip pre-selected there), and, while giving is open, the EXISTING "Pay later by text" form
 * (registered text, consent box never pre-ticked, the helper types their OWN number). That /d/ link is the same
 * single-use link as the child's QR code: whoever uses it first (this helper, or someone scanning the code) confirms
 * the deed; afterwards the row says it was already thanked.
 */
import type { Metadata } from "next";
import { headers } from "next/headers";
import { connection } from "next/server";
import { getFormatter, getLocale, getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { getHelperPage } from "@repo/deeds/helpers";
import { getPublicDeed, publicLimit, type PublicDeed } from "@repo/deeds/public";
import { payLaterForDeed } from "@repo/deeds/pay-later";
import { buttonClass } from "@repo/ui/button";
import { Link } from "@/i18n/navigation";
import { PayLaterSection } from "../../d/[token]/pay-later-section";
import { formatLongDate } from "@repo/lib/format";
import { startOfDayInZone } from "@repo/lib/season";
import { Alert } from "@repo/ui/alert";
import { Card } from "@repo/ui/card";
import { PostOfferForm, StepDownForm } from "./helper-forms";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Helpers.page");
  return { title: t("title"), robots: { index: false, follow: false }, referrer: "no-referrer" };
}

async function Content({ params }: { params: PageProps<"/[locale]/h/[token]">["params"] }) {
  await connection();
  const [{ token }, t, locale, format] = await Promise.all([params, getTranslations("Helpers.page"), getLocale(), getFormatter()]);
  if (!(await publicLimit(await headers(), "view", 120))) return <Alert tone="error">{t("errors.rateLimited")}</Alert>;
  const page = await getHelperPage(token, locale === "es" ? "es" : "en");
  if (!page) return <Alert tone="error">{t("invalid")}</Alert>;
  // H4: for each done offer whose thank-you page still works, the deed page's own view (ONE rule: open + giving window)
  // and whether a pay-later text was already sent for it (one per deed).
  const doneOpen = new Map<string, { view: Extract<PublicDeed, { state: "open" }>; sent: { masked: string; expiresAt: string } | null }>();
  for (const o of page.offers) {
    if (!o.thanks?.open) continue;
    const view = await getPublicDeed(o.thanks.token, locale);
    if (view.state !== "open") continue;
    const sent = view.givingOpen ? await payLaterForDeed(view.deedId) : null;
    doneOpen.set(o.id, { view, sent: sent ? { masked: sent.masked, expiresAt: sent.expiresAt.toISOString() } : null });
  }
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-bold" data-testid="helper-name">
          {t("hello", { name: page.helperName })}
        </h1>
        {page.familyAlias && <p className="text-muted">{t("family", { family: page.familyAlias })}</p>}
        <p>{t("intro")}</p>
      </div>
      <section>
        <h2 className="mb-2 text-lg font-semibold">{t("kidsTitle")}</h2>
        {page.kids.length === 0 ? (
          <p className="text-muted">{t("noKids")}</p>
        ) : (
          <ul className="flex flex-wrap gap-2" data-testid="helper-kids">
            {page.kids.map((k) => (
              <li key={k.id} className="rounded-full border border-foreground/20 px-3 py-1">
                {k.name}
              </li>
            ))}
          </ul>
        )}
      </section>
      <section>
        <h2 className="mb-3 text-lg font-semibold">{t("postTitle")}</h2>
        {page.canPost ? <PostOfferForm token={token} kids={page.kids} deeds={page.deeds} minDay={page.minDay} maxDay={page.maxDay} /> : <p className="text-muted">{t("closed")}</p>}
      </section>
      <section>
        <h2 className="mb-2 text-lg font-semibold">{t("yoursTitle")}</h2>
        {page.offers.length === 0 ? (
          <p className="text-muted">{t("yoursNone")}</p>
        ) : (
          <ul className="flex flex-col gap-3" data-testid="helper-offers">
            {page.offers.map((o) => (
              <li key={o.id} className="flex flex-col gap-1 rounded-lg border border-foreground/15 p-3 text-sm" data-testid="helper-offer" data-status={o.status} data-id={o.id}>
                <span>
                  {t("row", {
                    deed: o.deed ?? t("aDeed"),
                    names: o.kidNames.join(", "),
                    date: formatLongDate(startOfDayInZone(o.when.day), locale === "es" ? "es" : "en"),
                    part: t(`parts.${o.when.part}`),
                  })}
                </span>
                {o.suggestedTipCents && <span className="text-muted">{t("tipLine", { amount: format.number(o.suggestedTipCents / 100, { style: "currency", currency: "USD" }) })}</span>}
                <span className="font-semibold">{t(`statuses.${o.status}`)}</span>
                {o.thanks && !doneOpen.has(o.id) && <span className="text-muted" data-testid="helper-thanks-used">{t("thanksUsed")}</span>}
                {o.thanks && doneOpen.has(o.id) && (
                  <div className="mt-2 flex flex-col gap-3" data-testid="helper-thanks">
                    <p className="font-semibold">{t("thanksTitle")}</p>
                    <p className="text-muted">{t("thanksHelp")}</p>
                    <Link href={`/d/${o.thanks.token}`} className={buttonClass("festive", "self-start")} data-testid="helper-thanks-link">
                      {t("thanksButton")}
                    </Link>
                    {doneOpen.get(o.id)!.view.givingOpen && <PayLaterSection token={o.thanks.token} sent={doneOpen.get(o.id)!.sent} suggestedCents={doneOpen.get(o.id)!.view.suggestedTipCents} />}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="border-t border-foreground/10 pt-4">
        <h2 className="mb-2 text-lg font-semibold">{t("stopTitle")}</h2>
        <StepDownForm token={token} />
      </section>
    </div>
  );
}

export default async function HelperPage(props: PageProps<"/[locale]/h/[token]">) {
  return (
    <main className="relative mx-auto w-full max-w-xl flex-1 p-6">
      <Card>
        <Suspense fallback={null}>
          <Content params={props.params} />
        </Suspense>
      </Card>
    </main>
  );
}
