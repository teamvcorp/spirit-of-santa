/**
 * /settings: platform settings (Phase 5 slice 2): donation-pool fee %, the charity named on tax
 * receipts, the receipts switch, and receipt counts. Admin only (requireRole); saves are audited.
 */
import type { Metadata } from "next";
import { connection } from "next/server";
import { getLocale, getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { requireRole } from "@repo/auth";
import { receiptCounts } from "@repo/payments/receipts";
import { addressKeyCheck, getPlatformSettings } from "@repo/payments/settings";
import { Alert } from "@repo/ui/alert";
import { Card } from "@repo/ui/card";
import { calendarDateIn, isoDay, SEASON_TIME_ZONE } from "@repo/lib/season";
import { authOptions } from "@/auth";
import { SettingsForm } from "./settings-form";
import { SnapSwitch } from "./snap-switch";
import { BufferForm } from "./buffer-form";
import { GiftWrapFeeForm } from "./wrap-form";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Settings");
  return { title: t("title"), robots: { index: false, follow: false } };
}

async function Content() {
  await connection();
  await requireRole(authOptions, "admin");
  const [s, counts, keyCheck, t, locale] = await Promise.all([getPlatformSettings(), receiptCounts(), addressKeyCheck(), getTranslations("Settings"), getLocale()]);
  // When the family job last recorded its code (Central Time, like the rest of the season dates).
  const fmtAt = (d: Date) => new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone: SEASON_TIME_ZONE }).format(d);
  return (
    <div className="flex flex-col gap-6">
      {s.donationFeeBps === null && <Alert tone="error">{t("feeMissing")}</Alert>}
      {!s.shippingAddress && <Alert tone="error">{t("shippingMissing")}</Alert>}
      <Card>
        <h2 className="mb-1 text-lg font-semibold">{t("donationsTitle")}</h2>
        <p className="mb-4 text-sm text-muted">{t("donationsIntro")}</p>
        <SettingsForm
          saved={{
            fee: s.donationFeeBps === null ? "" : String(s.donationFeeBps / 100),
            legalName: s.charity.legalName,
            ein: s.charity.ein,
            address: s.charity.address,
            receipts: s.receiptsEnabled,
            // Not chosen yet: suggest today (Central Time), the admin confirms it.
            fromDay: s.receiptsFromDay || isoDay(calendarDateIn(new Date())),
            shippingAddress: s.shippingAddress,
            badge: s.donorBadgeCents === null ? "" : String(s.donorBadgeCents / 100),
          }}
        />
      </Card>
      {/* Snap a Gift kill switch (S4, docs/plans/photo-gifts.md): off by default. */}
      <Card>
        <h2 className="mb-1 text-lg font-semibold">{t("snapTitle")}</h2>
        <p className="mb-4 text-sm text-muted">{t("snapIntro")}</p>
        <SnapSwitch on={s.photoGiftsEnabled} />
      </Card>
      {/* Soft prices (owner 2026-12-25): the admin-set buffer the ONE pricing function adds to every Elf Shop price. */}
      <Card>
        <h2 className="mb-1 text-lg font-semibold">{t("bufferTitle")}</h2>
        <p className="mb-4 text-sm text-muted">{t("bufferIntro")}</p>
        <BufferForm saved={{ percent: String(s.priceBuffer.bps / 100), min: (s.priceBuffer.minCents / 100).toFixed(2) }} />
      </Card>
      {/* Gift wrapping fee (owner 2026-12-25): what one wrapped gift adds; parents switch it per family. 0 = not offered. */}
      <Card>
        <h2 className="mb-1 text-lg font-semibold">{t("wrapTitle")}</h2>
        <p className="mb-4 text-sm text-muted">{t("wrapIntro")}</p>
        <GiftWrapFeeForm saved={(s.giftWrapCents / 100).toFixed(2)} />
      </Card>
      {/* Address key check (owner 2026-12-15): compares one-way codes, never the key (packages/payments/src/settings.ts). */}
      <Card>
        <h2 className="mb-2 text-lg font-semibold">{t("keyCheckTitle")}</h2>
        <div data-testid="address-key-check" data-state={keyCheck.state}>
          {keyCheck.state === "match" && <Alert tone="info">{t("keyCheckMatch", { at: fmtAt(keyCheck.at) })}</Alert>}
          {keyCheck.state === "mismatch" && <Alert tone="error">{t("keyCheckMismatch", { at: fmtAt(keyCheck.at) })}</Alert>}
          {keyCheck.state === "notChecked" && <p className="text-sm">{t("keyCheckWaiting")}</p>}
          {keyCheck.state === "adminKeyBroken" && <Alert tone="error">{t("keyCheckAdminBroken")}</Alert>}
          {keyCheck.state !== "adminKeyBroken" && (
            <p className="mt-2 text-sm text-muted">
              {t("keyCheckCodes", { admin: keyCheck.admin, family: keyCheck.state === "notChecked" ? "–" : keyCheck.family })}
            </p>
          )}
        </div>
      </Card>
      <Card>
        <h2 className="mb-2 text-lg font-semibold">{t("receiptsTitle")}</h2>
        <p data-testid="receipt-counts">{t("counts", { pending: counts.pending, sent: counts.sent, failed: counts.failed })}</p>
        {/* Not "failed" for good: the family daily job asks Stripe again (the retry button is on /donations). */}
        {counts.lookup > 0 && <p className="mt-2 text-sm text-muted" data-testid="receipt-lookups">{t("lookupLine", { lookup: counts.lookup })}</p>}
        {counts.before > 0 && <p className="mt-2 text-sm text-muted">{t("before", { count: counts.before, day: s.receiptsFromDay })}</p>}
        {!s.receiptsReady && counts.pending > 0 && <p className="mt-2 text-sm text-muted">{t("waiting")}</p>}
      </Card>
    </div>
  );
}

export default async function SettingsPage() {
  const t = await getTranslations("Settings");
  return (
    <main className="mx-auto w-full max-w-3xl flex-1 p-6">
      <h1 className="mb-6 text-2xl font-bold">{t("title")}</h1>
      <Suspense fallback={null}>
        <Content />
      </Suspense>
    </main>
  );
}
