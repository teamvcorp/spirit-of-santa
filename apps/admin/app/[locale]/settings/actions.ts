"use server";
/**
 * Admin platform settings (Phase 5 slice 2): donation-pool fee %, charity on tax receipts, the
 * receipts switch and the day receipts start covering. requireRole admin (a Server Action is a
 * public POST endpoint) → service (the ONE place the rules live: Zod + audit) → send a small
 * batch of waiting receipts (the rest go out on the daily cron).
 */
import { randomUUID } from "node:crypto";
import { refresh } from "next/cache";
import { requireRole } from "@repo/auth";
import { sendPendingReceipts } from "@repo/payments/receipts";
import { getPlatformSettings, percentToBps, setPhotoGiftsEnabled, updateGiftWrap, updatePlatformSettings, updatePriceBuffer } from "@repo/payments/settings";
import { isDateFrozen } from "@repo/lib/season";
import { getSeasonState } from "@repo/stores/season";
import { resyncWrapFees } from "@repo/wishlists/engine";
import { parseDollarsToCents } from "@repo/lib/format";
import { authOptions } from "@/auth";

export type SettingsFormState = {
  status: "idle" | "done" | "error";
  error?: string;
  /** Receipts emailed right after saving (they were waiting for the switch / charity details). */
  sent?: number;
  values?: Record<string, string>;
  nonce?: string;
};

const FIELDS = ["fee", "legalName", "ein", "address", "receipts", "fromDay", "shippingAddress", "badge"] as const;
// Capped echo copies (the service's Zod schema is the real length check).
const str = (fd: FormData, k: string) => (typeof fd.get(k) === "string" ? String(fd.get(k)).slice(0, 400) : "");

export async function saveSettingsAction(_prev: SettingsFormState, fd: FormData): Promise<SettingsFormState> {
  const admin = await requireRole(authOptions, "admin");
  const values = Object.fromEntries(FIELDS.map((k) => [k, str(fd, k)])) as Record<(typeof FIELDS)[number], string>;
  const fail = (error: string): SettingsFormState => ({ status: "error", error, values, nonce: randomUUID() });
  const bps = percentToBps(values.fee);
  if (bps === null) return fail("fee");
  // North Star badge threshold in dollars ("" = no badge).
  const badge = values.badge.trim() === "" ? null : parseDollarsToCents(values.badge.trim());
  if (values.badge.trim() !== "" && (badge === null || badge < 1)) return fail("badge");
  const r = await updatePlatformSettings(admin.id, {
    donationFeeBps: bps,
    legalName: values.legalName.trim(),
    ein: values.ein.trim(),
    address: values.address.trim(),
    receiptsEnabled: values.receipts === "on",
    receiptsFromDay: values.fromDay.trim(),
    shippingAddress: values.shippingAddress,
    donorBadgeCents: badge,
  });
  if (!r.ok) return fail(r.error);
  // A SMALL batch now (keeps Save fast); sendPendingReceipts checks the settings itself.
  const { sent } = await sendPendingReceipts({ limit: 10 });
  refresh();
  return { status: "done", sent, nonce: randomUUID() };
}

export type SnapSwitchState = { status: "idle" | "done" | "error"; error?: "changed"; nonce?: string };

/**
 * Snap a Gift kill switch (S4). The form sends the value the admin SAW ("from") and the one wanted ("to"): the service
 * compare-and-sets on "from", so two admins flipping it at once can't silently undo each other. Audited.
 */
export async function snapSwitchAction(_prev: SnapSwitchState, fd: FormData): Promise<SnapSwitchState> {
  const admin = await requireRole(authOptions, "admin");
  const from = fd.get("from") === "on";
  const to = fd.get("to") === "on";
  const r = await setPhotoGiftsEnabled(admin.id, from, to);
  if (!r.ok) return { status: "error", error: r.error, nonce: randomUUID() };
  refresh();
  return { status: "done", nonce: randomUUID() };
}

export type BufferState = { status: "idle" | "done" | "error"; error?: "buffer"; values?: { percent: string; min: string }; nonce?: string };

/**
 * Elf Shop price buffer (soft prices, owner 2026-12-25). A whole percentage and a minimum in dollars; the service
 * checks the bounds again (Zod) and writes the audit row. Nothing is re-priced here (see updatePriceBuffer).
 */
export async function saveBufferAction(_prev: BufferState, fd: FormData): Promise<BufferState> {
  const admin = await requireRole(authOptions, "admin");
  const values = { percent: str(fd, "percent").trim().slice(0, 6), min: str(fd, "min").trim().slice(0, 12) };
  const fail = (): BufferState => ({ status: "error", error: "buffer", values, nonce: randomUUID() });
  // Whole percent only ("12", not "12.5"): simple to read back, and bps = percent × 100 without any float.
  if (!/^\d{1,2}$/.test(values.percent)) return fail();
  const minCents = values.min === "" ? 0 : parseDollarsToCents(values.min);
  if (minCents === null) return fail();
  const r = await updatePriceBuffer(admin.id, { bps: Number(values.percent) * 100, minCents });
  if (!r.ok) return fail();
  refresh();
  return { status: "done", nonce: randomUUID() };
}

export type GiftWrapState = { status: "idle" | "done" | "error"; error?: "wrap" | "wrapFrozen"; values?: { fee: string }; left?: boolean; nonce?: string };

/**
 * Gift wrapping fee (owner 2026-12-25). One amount in dollars (0 = not offered). The service checks the bounds again
 * (Zod) and writes the audit row; then the unfinished gifts are brought in step with the new fee as far as a short
 * time budget goes (`left` = the daily job finishes the rest). A fully funded gift is never touched.
 */
export async function saveGiftWrapAction(_prev: GiftWrapState, fd: FormData): Promise<GiftWrapState> {
  const admin = await requireRole(authOptions, "admin");
  const values = { fee: str(fd, "fee").trim().slice(0, 12) };
  const fail = (error: "wrap" | "wrapFrozen" = "wrap"): GiftWrapState => ({ status: "error", error, values, nonce: randomUUID() });
  const cents = parseDollarsToCents(values.fee);
  if (cents === null) return fail();
  // Safety (teaching): from the freeze to the end of the season parents are PAYING to complete gifts, at the amount
  // the pay-up page showed them. A new fee would change what an unfinished gift needs under a payment that is already
  // on its way, and that gift could then miss its amount and drop off. So the fee stays as it is until the season is
  // open again. (Saving the same value is fine: nothing changes.) Only the DECEMBER freeze (by date): during an
  // emergency force-freeze nobody is paying to complete gifts, and the engine keeps its open-season rules (review 2).
  if (cents !== (await getPlatformSettings()).giftWrapCents && isDateFrozen(await getSeasonState())) return fail("wrapFrozen");
  const r = await updateGiftWrap(admin.id, { cents });
  if (!r.ok) return fail();
  const sync = r.fromCents === r.toCents ? { left: false } : await resyncWrapFees();
  refresh();
  return { status: "done", left: sync.left, nonce: randomUUID() };
}
