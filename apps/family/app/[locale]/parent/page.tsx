import type { Metadata } from "next";
import { connection } from "next/server";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { SeasonNotice } from "@/components/season-gate";
import { Card } from "@repo/ui/card";
import { listKids } from "@repo/families/kids";
import { Link } from "@/i18n/navigation";
import { requireUnlockedPage } from "@/lib/parent";
import { AliasForm, DeleteKidForm, GiftWrapForm, LockButton, VoteButtons } from "./parent-forms";
import { getFamilySettings, getGiftWrap, type FamilySettings } from "@repo/families/settings";
import { familyTallies } from "@repo/families/votes";
import { payUpCount } from "@repo/wishlists/payup";
import { addressMissing } from "@repo/families/address";
import { getFormatter } from "next-intl/server";
import { Alert } from "@repo/ui/alert";
import { listPendingThankNotes } from "@repo/deeds/deeds";
import { ThankNotes } from "./thank-notes";
import { getLocale } from "next-intl/server";
import { buttonClass } from "@repo/ui/button";
import { parentPageRequests } from "@repo/families/page-requests";
import { parentSnapView } from "@repo/families/photo-gifts";
import { formatCents, formatPoints } from "@repo/lib/format";
import { EXTENSION_STORE_LINKS } from "@repo/lib/page-requests";
import { barcodeOnlyUpc } from "@repo/lib/photo-gifts";
import { intlLocale } from "@repo/lib/locales";
import { itemPriceCentsToCentipoints } from "@repo/lib/points";
import { SnapConfirmRow, SnapLinkRow } from "./snap-confirm";
import { listParentQueue } from "@repo/deeds/offers";
import { formatLongDate } from "@repo/lib/format";
import { startOfDayInZone } from "@repo/lib/season";
import { OfferRow } from "./offer-row";
import { aliasShown } from "@repo/deeds/other-text";
import { pushPublicKey } from "@repo/deeds/push-devices";

/**
 * Which line the parent sees under their nickname. Uses THE public rule (aliasShown), so this page can never say
 * "shown" when the QR page doesn't show it, or the other way round:
 *   - an admin hid it → "aliasRejected" (choose another);
 *   - cleared by the rule (parent's save, or an admin approved an older one) → "aliasShownNow", only while switched on;
 *   - an older nickname saved before parents could approve (no aliasParentOk) → "aliasPending" (still waiting for our
 *     team, as that parent was promised).
 */
function aliasNoteKey(s: FamilySettings | null): "aliasRejected" | "aliasShownNow" | "aliasPending" | null {
  if (!s?.alias) return null;
  if (s.review === "rejected") return "aliasRejected";
  if (aliasShown(s.review, s.parentOk)) return s.show ? "aliasShownNow" : null;
  return "aliasPending";
}

/** "+15552345678" → "(555) 234-5678": the parent needs the full number to call back (parent-only page). */
const usPhone = (e164: string) => `(${e164.slice(2, 5)}) ${e164.slice(5, 8)}-${e164.slice(8)}`;

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Parent");
  // Private pages: never indexed.
  return { title: t("title"), robots: { index: false, follow: false } };
}

async function Content() {
  await connection();
  const parent = await requireUnlockedPage();
  const [kids, t, tallies, settings, payUp, needAddress] = await Promise.all([listKids(parent), getTranslations("Parent"), familyTallies(parent), getFamilySettings(parent), payUpCount(parent), addressMissing(parent)]);
  const aliasNote = aliasNoteKey(settings);
  // Gift wrapping (owner 2026-12-25): the family's switch + the admin's fee. A fee of 0 = not offered: no card at all.
  const wrap = await getGiftWrap(parent);
  const format = await getFormatter();
  const kidT = await getTranslations("Kid");
  const pendingNotes = await listPendingThankNotes(parent, (await getLocale()) as "en" | "es", kidT("aDeed"));
  // Snap a Gift (S4): who has it on, and requests the elves couldn't get (the child sees nothing about these).
  const [snap, snapLinks, snapT] = await Promise.all([parentSnapView(parent), parentPageRequests(parent), getTranslations("Snap.parent")]);
  // Barcode first (2026-12-25): a barcode-only picture has no product name, only "UPC <number>": say so in words.
  const snapProduct = (brand: string, name: string) => {
    const upc = barcodeOnlyUpc(name);
    return upc ? snapT("barcodeProduct", { upc }) : [brand, name].filter(Boolean).join(" ");
  };
  const snapOn = new Set(snap.kids.filter((k) => k.optedIn).map((k) => k.id));
  // Opted in to OLDER wording (S4 review): snapping is paused until the parent confirms the new notice.
  const snapStale = new Set(snap.kids.filter((k) => k.needsReconsent).map((k) => k.id));
  // Children the parent could turn Snap a Gift on for (in the view = may use it; not on, no older opt-in to confirm).
  const snapOffer = new Set(snap.kids.filter((k) => !k.optedIn && !k.needsReconsent).map((k) => k.id));
  const locale = (await getLocale()) as "en" | "es";
  // Deed helpers H1: offers/requests waiting for a Yes/No. The ONLY page that shows the place and a requester's contact.
  const [offers, offerT] = [await listParentQueue(parent, locale), await getTranslations("DeedOffers.parent")];
  return (
    <>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold">{t("title")}</h1>
        <div className="flex flex-wrap gap-3">
          {/* Deed helpers H2: invite / switch off trusted good-deed helpers. */}
          <Link href="/parent/helpers" className="rounded-lg border border-current px-4 py-2 font-semibold" data-testid="helpers-link">
            {offerT("helpersLink")}
          </Link>
          {/* Good-deed reminders on the phone (2026-12-21): only once the push keys are set up (else hidden). */}
          {pushPublicKey() && (
            <Link href="/parent/reminders" className="rounded-lg border border-current px-4 py-2 font-semibold" data-testid="reminders-link">
              {t("remindersLink")}
            </Link>
          )}
          {/* The browser add-on: linked from here once it is in a store. */}
          {(EXTENSION_STORE_LINKS.chrome || EXTENSION_STORE_LINKS.edge) && (
            <Link href="/parent/browser" className="rounded-lg border border-current px-4 py-2 font-semibold" data-testid="browser-link">
              {(await getTranslations("BrowserButton"))("title")}
            </Link>
          )}
          <Link href="/parent/notifications" className="rounded-lg border border-current px-4 py-2 font-semibold">
            {t("emailSettings")}
          </Link>

          <Link href="/parent/pin/setup" className="rounded-lg border border-current px-4 py-2 font-semibold">
            {t("changePin")}
          </Link>
          <LockButton label={t("lock")} />
        </div>
      </div>
      {needAddress && (
        <Alert tone="error" className="mb-6">
          <span data-testid="address-alert">{t("addressAlert")}</span>{" "}
          <Link href="/parent/address" className="font-semibold underline underline-offset-4">
            {t("addressLink")}
          </Link>
        </Alert>
      )}
      {payUp.count > 0 && (
        <Alert className="mb-6">
          <span data-testid="payup-alert">{t("payUpAlert", { count: payUp.count, last: format.dateTime(payUp.window.lastPayDay, { month: "long", day: "numeric" }) })}</span>{" "}
          <Link href="/parent/payup" className="font-semibold underline underline-offset-4">
            {t("payUpLink")}
          </Link>
        </Alert>
      )}
      {pendingNotes.length > 0 && (
        <Card className="mb-6">
          <h2 className="mb-1 text-lg font-semibold">{t("notesTitle")}</h2>
          <p className="mb-3 text-sm text-muted">{t("notesIntro")}</p>
          <ThankNotes notes={pendingNotes} />
        </Card>
      )}
      {offers.length > 0 && (
        <Card className="mb-6" data-testid="deed-offers">
          <h2 className="mb-1 text-lg font-semibold">{offerT("title")}</h2>
          <p className="mb-3 text-sm text-muted">{offerT("intro")}</p>
          <ul className="flex flex-col gap-4">
            {offers.map((o) => (
              <OfferRow
                key={o.id}
                id={o.id}
                lines={[
                  offerT("deed", { deed: o.deed ?? offerT("aDeed") }),
                  offerT("kids", { names: o.kidNames.join(", ") }),
                  offerT("when", { date: formatLongDate(startOfDayInZone(o.when.day), locale), part: offerT(`parts.${o.when.part}`) }),
                  offerT("where", { where: o.where }),
                  ...(o.suggestedTipCents ? [offerT("tip", { amount: format.number(o.suggestedTipCents / 100, { style: "currency", currency: "USD" }) })] : []),
                  o.from.kind === "helper"
                    ? offerT("fromHelper", { name: o.from.name })
                    : o.from.phoneE164
                      ? offerT("fromPublicPhone", { name: o.from.name, email: o.from.email, phone: usPhone(o.from.phoneE164) })
                      : offerT("fromPublic", { name: o.from.name, email: o.from.email }),
                ]}
                // "Other" words: the parent's Yes is what makes them public on the /d/ thank-you page (no admin wait).
                notes={[...(o.otherText ? [offerT("otherShown")] : []), ...(o.from.kind === "public" ? [offerT("publicNote")] : [])]}
              />
            ))}
          </ul>
        </Card>
      )}
      {snapLinks.length > 0 && (
        <Card className="mb-6" data-testid="snap-links">
          {/* Links a child sent (snap-simple.md): nothing goes to the elves before a parent says yes. */}
          <h2 className="mb-1 text-lg font-semibold">{snapT("linksTitle")}</h2>
          <p className="mb-3 text-sm text-muted">{snapT("linksIntro")}</p>
          <ul className="flex flex-col gap-6">
            {snapLinks.map((l) => (
              <SnapLinkRow key={l.id} id={l.id} kidName={l.kidName} title={l.title} url={l.url} host={l.host} price={l.priceCents === null ? "" : formatCents(l.priceCents)} />
            ))}
          </ul>
        </Card>
      )}
      {snap.confirm.length > 0 && (
        <Card className="mb-6" data-testid="snap-confirms">
          <h2 className="mb-1 text-lg font-semibold">{snapT("confirmTitle")}</h2>
          <p className="mb-3 text-sm text-muted">{snapT("confirmIntro")}</p>
          {/* Review 2026-12-26: the amounts below are price + wrapping (what a Yes really takes); say which part is wrapping. */}
          {snap.wrapCents > 0 && (
            <p className="mb-3 text-sm text-muted" data-testid="snap-confirm-wrap">
              {snapT("wrapIncluded", { points: formatPoints(itemPriceCentsToCentipoints(snap.wrapCents), intlLocale(locale)) })}
            </p>
          )}
          <ul className="flex flex-col gap-4">
            {/* S5 close matches: Yes puts it on the list (when Christmas Magic covers it), No closes it. */}
            {snap.confirm.map((c) => (
              <SnapConfirmRow
                key={c.id}
                id={c.id}
                kidName={c.kidName}
                title={locale === "es" && c.titleEs ? c.titleEs : c.title}
                product={snapProduct(c.brand, c.productName)}
                magic={formatPoints(itemPriceCentsToCentipoints(c.priceCents + snap.wrapCents), intlLocale(locale))}
              />
            ))}
          </ul>
        </Card>
      )}
      {snap.waiting.length > 0 && (
        <Card className="mb-6" data-testid="snap-waiting">
          {/* S5 review: where a "Yes" (or an exact match) ended up when it couldn't be added at once. Admin-set
              title + server price only (no AI text needed here). */}
          <h2 className="mb-1 text-lg font-semibold">{snapT("waitingTitle")}</h2>
          <p className="mb-3 text-sm text-muted">{snapT("waitingIntro")}</p>
          {snap.wrapCents > 0 && (
            <p className="mb-3 text-sm text-muted" data-testid="snap-waiting-wrap">
              {snapT("wrapIncluded", { points: formatPoints(itemPriceCentsToCentipoints(snap.wrapCents), intlLocale(locale)) })}
            </p>
          )}
          <ul className="flex flex-col gap-2 text-sm">
            {snap.waiting.map((w) => (
              <li key={w.id} data-testid="snap-waiting-item" data-id={w.id}>
                {snapT("waitingItem", {
                  name: w.kidName,
                  title: locale === "es" && w.titleEs ? w.titleEs : w.title,
                  magic: formatPoints(itemPriceCentsToCentipoints(w.priceCents + snap.wrapCents), intlLocale(locale)),
                })}
                {/* Owner 2026-12-25: priced in the closed week for next Christmas; nothing is added before the season opens. */}
                {w.early && <> <span data-testid="snap-waiting-early">{snapT("waitingEarly")}</span></>}
              </li>
            ))}
          </ul>
        </Card>
      )}
      {snap.notes.length > 0 && (
        <Card className="mb-6" data-testid="snap-notes">
          <h2 className="mb-1 text-lg font-semibold">{snapT("notesTitle")}</h2>
          <p className="mb-3 text-sm text-muted">{snapT("notesIntro")}</p>
          <ul className="flex flex-col gap-2 text-sm">
            {/* AI-named product, parent-only, plain text (React escapes it); never shown on a child's page. */}
            {snap.notes.map((n) => (
              <li key={n.id} data-testid="snap-note">
                {snapT("note", { name: n.kidName, product: snapProduct(n.brand, n.productName) })}
              </li>
            ))}
          </ul>
        </Card>
      )}
      <Card>
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-lg font-semibold">{t("kidsTitle")}</h2>
          <Link href="/parent/kids/new" className={buttonClass()}>
            {t("addKid")}
          </Link>
        </div>
        {kids.length === 0 ? (
          <p className="text-muted">{t("noKids")}</p>
        ) : (
          <ul className="flex flex-col divide-y divide-foreground/10">
            {kids.map((k) => (
              <li key={k.id} className="flex flex-col gap-3 py-4 sm:flex-row sm:items-start sm:justify-between">
                <div>
                  <Link href={`/parent/kids/${k.id}`} className="font-semibold underline underline-offset-4">
                    {k.firstName}
                  </Link>
                  <p className="text-sm text-muted">{t("kidLine", { displayName: k.displayName, year: k.birthYear })}</p>
                  <p className="text-sm" data-testid={`tally-${k.id}`}>
                    {tallies.has(k.id) && <>{t("tally", { nice: tallies.get(k.id)!.nice, naughty: tallies.get(k.id)!.naughty, year: tallies.get(k.id)!.listYear })} · </>}
                    {t("capLine", { cap: k.itemCap })}
                    {snap.switchOn && snapOn.has(k.id) && <> · {snapT("dashboardOn")}</>}
                    {/* Not turned on yet: say so and link straight to the switch (UX test 2026-12-25: a parent had
                        no way to learn the feature exists; the switch is far down the child's settings page). */}
                    {snap.switchOn && snapOffer.has(k.id) && (
                      <>
                        {" · "}
                        <Link href={`/parent/kids/${k.id}#snap`} className="underline underline-offset-4" data-testid={`snap-offer-${k.id}`}>
                          {snapT("dashboardOff")}
                        </Link>
                      </>
                    )}
                    {snap.switchOn && snapStale.has(k.id) && <> · <Link href={`/parent/kids/${k.id}#snap`} className="underline underline-offset-4" data-testid={`snap-stale-${k.id}`}>{snapT("dashboardConfirm")}</Link></>}
                  </p>
                  {k.registered && (
                    <div className="mt-2 flex flex-wrap items-center gap-3">
                      <VoteButtons kidId={k.id} name={k.firstName} today={tallies.get(k.id)?.today} />
                      <Link href={`/parent/bonus?kid=${k.id}`} className="text-sm underline underline-offset-4">
                        {t("giveBonus")}
                      </Link>
                    </div>
                  )}
                  <span className="mt-1 inline-block rounded-full border border-foreground/30 px-2 text-xs">{k.registered ? t("registered") : t("awaiting")}</span>
                </div>
                <DeleteKidForm id={k.id} name={k.firstName} />
              </li>
            ))}
          </ul>
        )}
        <p className="mt-4 text-sm text-muted">{t("awaitingNote")}</p>
        {kids.some((k) => !k.registered) && (
          <Link href="/parent/register" className={buttonClass("primary", "mt-3")}>
            {t("registerKids")}
          </Link>
        )}
      </Card>
      {wrap && wrap.feeCents > 0 && (
        <Card className="mt-6" data-testid="wrap-card">
          <h2 className="mb-1 text-lg font-semibold">{t("wrapTitle")}</h2>
          <p className="mb-4 text-sm text-muted" data-testid="wrap-intro">
            {t("wrapIntro", { points: formatPoints(itemPriceCentsToCentipoints(wrap.feeCents)) })}
          </p>
          {/* Review 2, L5: frozen / closed = no gift of this Christmas gets wrapping added; say so plainly. */}
          {wrap.fromNextSeason && (
            <p className="mb-4 text-sm" data-testid="wrap-next-season">
              {t("wrapNextSeason")}
            </p>
          )}
          <GiftWrapForm on={wrap.on} points={formatPoints(itemPriceCentsToCentipoints(wrap.feeCents))} />
          {/* Review 2, L4: off in the December freeze can't be undone until the freeze is over. */}
          <p className="mt-3 text-sm text-muted" data-testid="wrap-freeze-note">
            {t("wrapFreezeNote")}
          </p>
          {/* Owner 2026-12-25: a surprise is always wrapped; the switch above is about the other gifts. */}
          <p className="mt-3 text-sm text-muted" data-testid="wrap-surprise-note">
            {t("wrapSurpriseNote")}
          </p>
        </Card>
      )}
      <Card className="mt-6">
        <h2 className="mb-1 text-lg font-semibold">{t("familyTitle")}</h2>
        <p className="mb-4 text-sm text-muted">{t("familyIntro")}</p>
        <AliasForm alias={settings?.alias ?? ""} show={settings?.show ?? false} />
        {aliasNote && (
          <p className="mt-3 text-sm text-muted" data-testid="alias-note">
            {t(aliasNote)}
          </p>
        )}
      </Card>
      {/* At the bottom on purpose: a destructive action is never one of the everyday buttons. */}
      <p className="mt-8 flex flex-wrap gap-x-6 gap-y-2 text-sm">
        <Link href="/parent/our-data" className="text-muted underline underline-offset-4">
          {t("ourData")}
        </Link>
        <Link href="/parent/delete-account" className="text-muted underline underline-offset-4">
          {t("deleteAccount")}
        </Link>
      </p>
    </>
  );
}

export default async function ParentPage() {
  return (
    <main className="mx-auto w-full max-w-3xl flex-1 p-6">
      {/* Closed Dec 26–31: the parent area stays open (data, download, delete are rights that never close). */}
      <SeasonNotice />
      <Suspense fallback={null}>
        <Content />
      </Suspense>
    </main>
  );
}
