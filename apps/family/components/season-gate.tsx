/**
 * Year-round calendar (owner 2026-11-07): the family site is open Jan 1 – Dec 25 and CLOSED Dec 26 – 31. It also
 * waits ("resetting") on Jan 1 until last season's reset has run. See docs/plans/year-round-season.md slice 2.
 *
 *  - <SeasonGate> goes INSIDE a page's <main> (after its back link) around the part that only makes sense while the
 *    season runs (kid pages, QR/donation links, pay-up, bonus, registration). NOT around the gift shop (gift browser,
 *    gift page, /partners): owner 2026-12-26, "visible year round, just not allowed to add", and not around /donate. While closed it shows a
 *    friendly "back January 1" card INSTEAD. Keeping <main> + back link outside lets PPR prerender that frame every
 *    day; only this part waits for the season read (review 2026-11-07).
 *  - <SeasonNotice> is a banner for pages that stay open (home, parent area, kid page): parents can still review,
 *    download or delete their family's data at any time (COPPA rights never close), sign in, and read the legal pages.
 *    It ALSO shows during the December freeze (owner 2026-12-05: families took the set lists and closed giving for a
 *    broken site): "nothing is broken, it opens again January 1". Its data-testid differs so the closed-season e2e
 *    check (no `season-notice` while open) is unaffected.
 *
 * Teaching note: this is only the friendly face. Every money/points service ALSO refuses on its own while closed
 * (giftWindow, donationWindow, startRegistration, wish-list engine, deeds, pay-up), so a hand-made request that
 * skips these pages still can't do anything. Never rely on hiding a page for security.
 *
 * Both read the season in a Suspense hole (Cache Components / PPR): the date and the reset record are per-request.
 *
 * EARLY SNAP A GIFT (owner 2026-12-25, docs/plans/snap-early-open.md): from Dec 26 children may already snap gifts
 * for NEXT Christmas; everything else still waits for January 1. The gate stays shut by default. It is an ALLOW-LIST:
 * a page is let through only if it passes the `earlySnap` prop (today exactly two pages: the child's page, which
 * shows its normal content since 2026-12-26, and the snap page), and only when the server says THIS signed-in family's child may
 * snap right now (earlySnapOpen below = snapStatus: kill switch on + the parent's current opt-in + the early window).
 * A page that doesn't pass the prop can't be opened by any flag, cookie or URL. Signed out, another family's child,
 * switch off or no opt-in → the same closed card as before.
 */
import { connection } from "next/server";
import { getTranslations } from "next-intl/server";
import { Suspense, type ReactNode } from "react";
import { getSessionUser } from "@repo/auth";
import { earlySnapKids, snapStatus } from "@repo/families/photo-gifts";
import { familySiteClosed, getSeasonState } from "@repo/stores/season";
import { Alert } from "@repo/ui/alert";
import { buttonClass } from "@repo/ui/button";
import { Card } from "@repo/ui/card";
import { authOptions } from "@/auth";
import { Link } from "@/i18n/navigation";
import { PICTURES } from "@/lib/illustrations";
import { Illustration } from "./illustration";

/**
 * How a page asks to stay reachable in the early Snap a Gift window. `params` = the page's own route params (the
 * untouched promise: it is awaited only inside the gate's Suspense hole, so the page frame still prerenders); its
 * `id` is the child in the URL. `page` = what to render INSTEAD of the normal content while the site is closed (the child's
 * page passed a reduced early page until 2026-12-26); left out, the normal content is rendered (the snap page: it has nothing else).
 */
export type EarlySnapPass = { params: Promise<{ id: string }>; page?: ReactNode };

/** The signed-in parent session or null. Never redirects: a signed-out visitor must keep seeing the closed card. */
async function signedInParent(): Promise<{ id: string; familyId?: string } | null> {
  const user = await getSessionUser(authOptions);
  return user?.role === "parent" ? { id: user.id, familyId: user.familyId } : null;
}

/**
 * The allow-list test. true ONLY when the signed-in family's own registered child may snap right now in the early
 * window. snapStatus is the same server rule submitSnap enforces, so the page and the action can never disagree.
 */
async function earlySnapOpen(rawKidId: string): Promise<boolean> {
  const parent = await signedInParent();
  if (!parent) return false;
  const status = await snapStatus(parent, rawKidId);
  return !!status && status.early && status.linkVisible;
}

export function SeasonGate({ children, earlySnap }: { children: ReactNode; earlySnap?: EarlySnapPass }) {
  return (
    // Reserve the space and tell screen readers something is loading (not an empty hole).
    <Suspense fallback={<div role="status" aria-busy="true" className="min-h-40" />}>
      <Gate earlySnap={earlySnap}>{children}</Gate>
    </Suspense>
  );
}

async function Gate({ children, earlySnap }: { children: ReactNode; earlySnap?: EarlySnapPass }) {
  await connection();
  const closed = await familySiteClosed();
  // Not returned = never rendered: the gated page's own data loading doesn't run while closed.
  if (!closed) return children;
  if (earlySnap && (await earlySnapOpen((await earlySnap.params).id))) return earlySnap.page ?? children;
  const t = await getTranslations("SeasonClosed");
  return (
    <Card className="mx-auto w-full max-w-xl" data-testid="season-closed" data-reason={closed}>
        {/* Closed-for-Christmas picture (Firefly 2026-12-05), decorative. */}
        <Illustration picture={PICTURES.seasonClosed} sizes="(min-width: 640px) 528px, 90vw" className="mb-5 rounded-2xl" />
        <h1 className="mb-2 text-2xl font-bold">{t(`${closed}.title`)}</h1>
        <p className="mb-4">{t(`${closed}.body`)}</p>
        <p className="mb-6 text-sm text-muted">{t("rights")}</p>
        <EarlySnapNote />
        <div className="flex flex-wrap gap-3">
          <Link href="/" className={buttonClass("primary")}>
            {t("home")}
          </Link>
          {/* The shop is open to look at all year. /partners is public, so this works on every page with this card. */}
          <Link href="/partners" className={buttonClass("secondary")} data-testid="closed-shop-link">
            {t("shop")}
          </Link>
          <Link href="/parent" className={buttonClass("secondary")}>
            {t("parentArea")}
          </Link>
        </div>
      </Card>
  );
}

/**
 * "Snap a Gift is already open for next Christmas" + a link per child who may snap now. Renders NOTHING unless the
 * visitor is a signed-in parent session whose family has such a child (earlySnapKids: early window + kill switch on +
 * current opt-in), so a family that can't use it, and every stranger on a public page (/k/, /d/, /partners), never
 * sees it. First names are the family's own, on the family's own device (the home page shows the same).
 */
async function EarlySnapNote() {
  const parent = await signedInParent();
  if (!parent) return null;
  const kids = await earlySnapKids(parent);
  if (kids.length === 0) return null;
  const t = await getTranslations("SeasonClosed");
  return (
    <div className="mb-6 text-left" data-testid="early-snap-note">
      <p className="mb-3 font-semibold">{t("snapEarly")}</p>
      <div className="flex flex-wrap gap-3">
        {kids.map((k) => (
          <Link key={k.id} href={`/kids/${k.id}/snap`} className={buttonClass("festive")} data-testid="early-snap-link">
            {t("snapEarlyLink", { name: k.firstName })}
          </Link>
        ))}
      </div>
    </div>
  );
}

/** `snapNote={false}`: the child's page (its early page already carries the snap button; don't say it twice). */
export function SeasonNotice({ snapNote = true }: { snapNote?: boolean }) {
  return (
    <Suspense fallback={null}>
      <Notice snapNote={snapNote} />
    </Suspense>
  );
}

async function Notice({ snapNote }: { snapNote: boolean }) {
  await connection();
  const season = await getSeasonState();
  if (season.phase === "closed" || season.phase === "resetting") {
    const closed = season.phase;
    const t = await getTranslations("SeasonClosed");
    return (
      <div className="mb-4 w-full text-left" data-testid="season-notice" data-reason={closed}>
        <Alert>
          <strong>{t(`${closed}.title`)}</strong> {t(`${closed}.body`)}
        </Alert>
        {/* Home / parent area / child's page: the same early Snap a Gift line as the closed card (or nothing). */}
        {snapNote && (
          <div className="mt-3">
            <EarlySnapNote />
          </div>
        )}
      </div>
    );
  }
  if (season.phase !== "frozen") return null;
  // Dec 1 - 25 (lists set, giving closed): say so, or families read the quiet as an outage. The freeze DATE
  // decides the wording, like the home countdown: an admin force-freeze before Dec 1 is a pause, not Christmas.
  const reason = season.datesLocked ? "christmas" : "paused";
  const t = await getTranslations("SeasonFrozen");
  return (
    <div className="mb-4 w-full text-left" data-testid="season-frozen-notice" data-reason={reason}>
      <Alert>
        <strong>{t(`${reason}.title`)}</strong> {t(`${reason}.body`)}
      </Alert>
    </div>
  );
}
