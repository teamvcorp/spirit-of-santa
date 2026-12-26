/**
 * A kid's own page (opened from the kid selector; NO PIN: kids use it). Shows points and their
 * deeds; a usable deed shows its QR code to hold up for the person they helped.
 * Recording a NEW deed needs the parent PIN (/kids/[id]/deed).
 * Deed helpers H4: "Good deeds you can do" = offers the parent APPROVED (deed, who from, when; NEVER the place, a
 * contact or a requester's name: listKidBoard reads a fixed field list), and a Share button for the donation link
 * while the parent leaves "people may ask for good deeds" on (Kid.publicAsks).
 * EARLY SNAP A GIFT: in the closed week (Dec 26 - 31, and Jan 1 until the reset is done) a child with the parent's
 * Snap a Gift opt-in is let through the gate (season-gate.tsx, allow-list) and sees this WHOLE page, with the Snap
 * button under the wish list (owner 2026-12-26, live: "snap a gift should just be a button below the wish list
 * component, everything should be visible"; the reduced page of 2026-12-25 looked broken). The page only SHOWS things
 * then: every service still refuses on its own while closed, and the pages behind the buttons keep the closed card.
 */
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { getFormatter, getLocale, getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { getKid } from "@repo/families/kids";
import { kidTally } from "@repo/families/votes";
import { localized } from "@repo/deeds/catalog";
import { listKidDeeds } from "@repo/deeds/deeds";
import { listKidBoard } from "@repo/deeds/offers";
import { pushPublicKey } from "@repo/deeds/push-devices";
import { startOfDayInZone } from "@repo/lib/season";
import { formatLongDate } from "@repo/lib/format";
import { ShareLinkButton } from "@/components/share-link-button";
import { donationLink, qrImage } from "@repo/deeds/donate";
import { ResetLinkForm } from "./donation-card";
import { WishListCard } from "./wish-list-card";
import { NIGHT_SCOPE } from "@repo/ui/site-header";
import { Celebration } from "../../../../components/celebration";
import { kidWishList } from "@repo/wishlists/catalog";
import { kidSnapTiles, snapStatus } from "@repo/families/photo-gifts";
import { formatPoints } from "@repo/lib/format";
import { Alert } from "@repo/ui/alert";
import { Card } from "@repo/ui/card";
import { Link } from "@/i18n/navigation";
import { requireParent } from "@/lib/parent";
import { buttonClass } from "@repo/ui/button";
import { SeasonGate, SeasonNotice } from "@/components/season-gate";
import { HiddenElf } from "@/components/hidden-elf";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Kid");
  return { title: t("title"), robots: { index: false, follow: false } };
}

async function Content({ params }: { params: PageProps<"/[locale]/kids/[id]">["params"] }) {
  await connection();
  const parent = await requireParent();
  const { id } = await params;
  const origin = process.env.NEXTAUTH_URL;
  if (!origin) throw new Error("NEXTAUTH_URL is not set");
  const [kid, deeds, t, format, locale, tallies, wishes] = await Promise.all([getKid(parent, id), listKidDeeds(parent, id, origin), getTranslations("Kid"), getFormatter(), getLocale(), kidTally(parent, id), kidWishList(parent, id)]);
  if (!kid || !deeds || !wishes) notFound(); // other families' kids look the same as missing ones
  const link = kid.registered ? await donationLink(parent, id, origin) : null;
  // Snap a Gift (S4): link + waiting-request tiles (fixed words only).
  const [snap, tiles] = [await snapStatus(parent, id), await kidSnapTiles(parent, id)];
  const donate = link ? { url: link, image: await qrImage(link) } : null;
  const day = (d?: Date) => (d ? format.dateTime(new Date(d), { month: "short", day: "numeric" }) : "");
  const notes = await getTranslations("Qr.notes");
  const gifts = await getTranslations("Gifts");
  const sn = await getTranslations("Snap");
  const title = (d: (typeof deeds)[number]) => d.custom || localized(d.title, locale) || t("aDeed");
  const lang = locale === "es" ? "es" : "en";
  const board = (await listKidBoard(parent, id, lang)) ?? [];
  const tb = await getTranslations("DeedOffers.board");
  return (
    <>
      {/* Night band (Phase 8.5): the child's name, their Christmas Magic and Santa's list. */}
      <div style={NIGHT_SCOPE} className="mb-6 flex flex-wrap items-end justify-between gap-4 rounded-3xl bg-[var(--t-band)] p-5 text-foreground shadow-card">
        <div className="flex flex-col gap-1">
          <h1 className="text-4xl font-bold">{kid.firstName}</h1>
          {tallies && <p className="text-sm text-muted" data-testid="kid-tally">{t("tally", { nice: tallies.nice, naughty: tallies.naughty, year: tallies.listYear })}</p>}
        </div>
        <p className="rounded-2xl bg-accent px-4 py-2 font-display text-xl font-bold text-on-accent">{t("points", { points: formatPoints(kid.availableCentipoints) })}</p>
        {kid.registered && (
          <Link href={`/kids/${kid.id}/deed`} className={buttonClass("festive", "w-full sm:w-auto")}>
            {t("record")}
          </Link>
        )}
      </div>
      {/* A surprise is never named here (its row is masked): "Your surprise gift is all yours". */}
      <Celebration funded={wishes.rows.filter((w) => ["fully_funded", "locked", "shipped", "delivered"].includes(w.status)).map((w) => ({ id: w.id, name: w.surprise ? gifts("surpriseName") : w.name }))} />
      {!kid.registered && <Alert className="mb-6">{t("notRegistered")}</Alert>}
      <WishListCard kidId={kid.id} registered={kid.registered} cap={kid.itemCap} list={wishes} tiles={tiles} />
      {/* Snap a Gift: one button right under the wish list (owner 2026-12-26). Shown only while a snap may be sent
          (kill switch on + parent's opt-in + window open: snapStatus decides on the server). In the closed week one
          line says the picture is for next Christmas. */}
      {kid.registered && snap?.linkVisible && (
        <div className="mb-6" data-testid="snap-block" data-early={snap.early ? "1" : "0"}>
          <Link href={`/kids/${kid.id}/snap`} className={buttonClass("festive", "w-full")} data-testid="snap-link">
            {sn("link")}
          </Link>
          {snap.early && <p className="mt-2 text-sm text-muted" data-testid="snap-block-early-note">{sn("early.note")}</p>}
        </div>
      )}
      {/* H4: hidden when empty. A neighbor who asked is always "a neighbor" here, never their name. */}
      {board.length > 0 && (
        <Card className="mb-6">
          <h2 className="mb-1 text-lg font-semibold">{tb("title")}</h2>
          <p className="mb-3 text-sm text-muted">{tb("intro")}</p>
          <ul className="flex flex-col divide-y divide-foreground/10" data-testid="kid-board">
            {board.map((o) => (
              <li key={o.id} className="py-3" data-testid="kid-board-row" data-id={o.id}>
                <p className="font-semibold">{o.deed ?? tb("aDeed")}</p>
                <p className="text-sm text-muted">
                  {o.from.kind === "helper" ? tb("fromHelper", { name: o.from.name }) : tb("fromNeighbor")} ·{" "}
                  {tb("when", { date: formatLongDate(startOfDayInZone(o.when.day), lang), part: tb(`parts.${o.when.part}`) })}
                </p>
              </li>
            ))}
          </ul>
          {/* Good-deed reminders (2026-12-21): a grown-up turns them on behind the parent PIN. Hidden without push keys. */}
          {pushPublicKey() && (
            <Link href="/parent/reminders" className="mt-3 inline-block text-sm underline underline-offset-4" data-testid="kid-reminders-link">
              {tb("remindersLink")}
            </Link>
          )}
        </Card>
      )}
      {donate && (
        <Card className="mb-6">
          <h2 className="mb-1 text-lg font-semibold">{t("donateTitle")}</h2>
          <p className="mb-3 text-sm text-muted">{t("donateIntro")}</p>
          <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
            {/* eslint-disable-next-line @next/next/no-img-element -- a data: URL; next/image adds nothing */}
            <img src={donate.image} alt={t("donateQrAlt")} width={220} height={220} className="rounded-lg bg-white p-2" data-donate-url={donate.url} />
            <div className="flex flex-col gap-3">
              <p className="break-all text-sm">{donate.url}</p>
              {/* H4: only while the parent leaves sharing on (off = the /k/ ask form is gone too; the tip still works). */}
              {kid.publicAsks && (
                <ShareLinkButton url={donate.url} title={tb("shareTitle")} text={tb("shareText", { name: kid.displayName })} shareLabel={tb("share")} copyLabel={tb("copy")} copiedLabel={tb("copied")} />
              )}
              <ResetLinkForm kidId={kid.id} />
            </div>
          </div>
        </Card>
      )}
      <Card>
        <h2 className="mb-3 text-lg font-semibold">{t("deedsTitle")}</h2>
        {deeds.length === 0 ? (
          <p className="text-muted">{t("noDeeds")}</p>
        ) : (
          <ul className="flex flex-col divide-y divide-foreground/10" data-testid="kid-deeds">
            {deeds.map((d) => (
              <li key={d.id} className="flex flex-col gap-3 py-4 sm:flex-row sm:items-start sm:justify-between">
                <div>
                  <p className="font-semibold">{title(d)}</p>
                  <p className="text-sm text-muted">
                    {day(d.createdAt)} · {t(`status.${d.status}` as never)}
                  </p>
                  {d.qr && <p className="mt-2 max-w-xs text-sm">{t("showQr", { until: day(d.expiresAt) })}</p>}
                  {/* Only notes the parent approved ever reach this page. */}
                  {d.note && (
                    <p className="mt-2 max-w-xs text-sm font-semibold" data-testid="deed-note">
                      {t("thankNote", { note: notes(d.note) })}
                    </p>
                  )}
                </div>
                {d.qr && (
                  // eslint-disable-next-line @next/next/no-img-element -- a data: URL; next/image adds nothing
                  <img src={d.qr.image} alt={t("qrAlt", { deed: title(d) })} width={220} height={220} className="rounded-lg bg-white p-2" data-qr-url={d.qr.url} />
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}

export default async function KidPage(props: PageProps<"/[locale]/kids/[id]">) {
  const t = await getTranslations("Kid");
  return (
    <main className="relative mx-auto w-full max-w-3xl flex-1 p-6">
      <Link href="/" className="mb-4 inline-block text-sm underline underline-offset-4">
        ← {t("back")}
      </Link>
      {/* December freeze / closure banner: the list below looks "stuck" otherwise (owner 2026-12-05). */}
      <SeasonNotice snapNote={false} />
      {/* earlySnap = this page's entry on the closed-week allow-list: the opted-in child then sees the normal page. */}
      <SeasonGate earlySnap={{ params: props.params }}>
        <Suspense fallback={null}>
          <Content params={props.params} />
        </Suspense>
      </SeasonGate>
      <HiddenElf page="kid" />
    </main>
  );
}
