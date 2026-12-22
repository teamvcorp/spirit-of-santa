/**
 * /parent/reminders (good-deed reminders, owner 2026-12-21; plan docs/plans/deed-reminders.md). PIN required, never
 * indexed. The parent turns on notifications on THIS phone for the children they tick, sees the family's phones, sends
 * a test, removes one. Without the VAPID keys in the environment the feature hides itself: the links to this page are
 * not shown, and opening it directly just says reminders aren't available (no error). All rules live in
 * @repo/deeds/push-devices; this page only shows and posts.
 */
import type { Metadata } from "next";
import { connection } from "next/server";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { listPushDevices, pushPublicKey } from "@repo/deeds/push-devices";
import { listKids } from "@repo/families/kids";
import { DEED_REMINDER_EVERY_DAYS, DEED_REMINDERS_MAX, PUSH_DEVICES_PER_FAMILY } from "@repo/lib/limits";
import { Card } from "@repo/ui/card";
import { Link } from "@/i18n/navigation";
import { requireUnlockedPage } from "@/lib/parent";
import { RemindersPanel } from "./reminders-panel";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Reminders");
  return { title: t("title"), robots: { index: false, follow: false } };
}

async function Content() {
  await connection();
  const parent = await requireUnlockedPage("/parent/reminders");
  const publicKey = pushPublicKey();
  if (!publicKey) return <p className="text-muted" data-testid="reminders-off">{(await getTranslations("Reminders"))("errors.off")}</p>;

  const [allKids, devices] = await Promise.all([listKids(parent), listPushDevices(parent)]);
  // The parent sees their own children's first names here; a notification itself uses only the public display name.
  const kids = allKids.filter((k) => k.registered).map((k) => ({ id: k.id, name: k.firstName }));
  return (
    <RemindersPanel
      publicKey={publicKey}
      kids={kids}
      max={PUSH_DEVICES_PER_FAMILY}
      devices={devices.map((d) => ({ id: d.id, kind: d.kind, kidIds: d.kidIds, createdAt: d.createdAt.toISOString(), lastSentAt: d.lastSentAt?.toISOString() ?? null, tag: d.tag }))}
    />
  );
}

export default async function RemindersPage() {
  const t = await getTranslations("Reminders");
  return (
    <main className="mx-auto w-full max-w-xl flex-1 p-6">
      <Link href="/parent" className="mb-4 inline-block text-sm underline underline-offset-4">
        ← {t("back")}
      </Link>
      <Card>
        <h1 className="mb-1 text-2xl font-bold">{t("title")}</h1>
        <p className="mb-6 text-muted">{t("intro", { every: DEED_REMINDER_EVERY_DAYS, max: DEED_REMINDERS_MAX })}</p>
        <Suspense fallback={null}>
          <Content />
        </Suspense>
        {/* A browser can quietly replace a phone's subscription (pushsubscriptionchange). Saving the new one needs the
            parent's PIN, which a background service worker doesn't have, so we say how to fix it instead. */}
        <p className="mt-6 text-sm text-muted" data-testid="reminders-stopped-help">
          {t("stopped")}
        </p>
      </Card>
    </main>
  );
}
