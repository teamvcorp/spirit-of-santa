/**
 * Platform settings (Phase 5 slice 2): donation-pool fee + the charity on tax receipts. SERVER-ONLY.
 * Reads: anyone's server code (the /donate page shows the fee). Writes: admins only (the caller
 * checks the role; we re-check the input with Zod here), one audited change per save. The one system write: the
 * family daily job's address key code (recordFamilyAddressKeyCheck; not a setting, never the key).
 */
import "server-only";
import { z } from "zod";
import { sealKeyFingerprint } from "@repo/auth/sealed";
import { AuditLog, connectDb, PlatformSettings, trusted, withTransaction, type DbSession } from "@repo/db";
import { giftWrapSetting } from "@repo/lib/gift-cost";
import {
  GIFT_WRAP_MAX_CENTS,
  MAX_DONATION_FEE_BPS,
  MAX_STORE_GIFT_CENTS,
  SOFT_PRICE_BUFFER_DEFAULT_BPS,
  SOFT_PRICE_BUFFER_DEFAULT_MIN_CENTS,
  SOFT_PRICE_BUFFER_MAX_BPS,
  SOFT_PRICE_BUFFER_MAX_MIN_CENTS,
  SOFT_PRICE_BUFFER_MIN_BPS,
} from "@repo/lib/limits";
import type { PriceBuffer } from "@repo/lib/soft-price";
import { parseIsoDay, startOfDayInZone } from "@repo/lib/season";

export type PlatformSettingsView = {
  /** null = never chosen (the Dec 1 split refuses to run until it is). */
  donationFeeBps: number | null;
  charity: { legalName: string; ein: string; address: string };
  receiptsEnabled: boolean;
  /** Receipts cover gifts from this calendar day ("" = not set). */
  receiptsFromDay: string;
  /** Receipts can actually go out: switched on AND name + EIN + start day filled in. */
  receiptsReady: boolean;
  /** Start of receiptsFromDay (Central-Time midnight), or null. */
  receiptsFrom: Date | null;
  /** Where stores ship funded gifts ("" = not set: store emails wait until it is). Multi-line. */
  shippingAddress: string;
  /** Christmas Magic donor badge threshold per season, cents; null = no badge (founding partners slice 3). */
  donorBadgeCents: number | null;
  /** Snap a Gift kill switch (S4). false = the feature is off everywhere (the default). */
  photoGiftsEnabled: boolean;
  /** "Request from Santa" (browser extension + pasted links) kill switch. */
  pageRequestsEnabled: boolean;
  /** Elf Shop price buffer (soft prices): what the ONE pricing function adds on top of the highest validated offer. */
  priceBuffer: PriceBuffer;
  /** Gift wrapping fee per wrapped gift, cents (owner 2026-12-25). 0 = not offered. Never set = the default ($3.00). */
  giftWrapCents: number;
};

/**
 * The buffer as stored, or the defaults when an admin never chose one. A stored value outside the bounds (a hand
 * edit) falls back to the default too: a broken setting must never price gifts with no cushion.
 */
function bufferFrom(raw: { bps?: number | null; minCents?: number | null } | null | undefined): PriceBuffer {
  const bps = raw?.bps;
  const minCents = raw?.minCents;
  return {
    bps: typeof bps === "number" && Number.isSafeInteger(bps) && bps >= SOFT_PRICE_BUFFER_MIN_BPS && bps <= SOFT_PRICE_BUFFER_MAX_BPS ? bps : SOFT_PRICE_BUFFER_DEFAULT_BPS,
    minCents: typeof minCents === "number" && Number.isSafeInteger(minCents) && minCents >= 0 && minCents <= SOFT_PRICE_BUFFER_MAX_MIN_CENTS ? minCents : SOFT_PRICE_BUFFER_DEFAULT_MIN_CENTS,
  };
}

/**
 * THE reader of the Elf Shop price buffer (owner 2026-12-25: admin-set, never hard-coded in a price). Every price of
 * a house item is computed with this value by @repo/lib/soft-price. Pass `session` to read it inside a transaction.
 */
export async function getPriceBuffer(session?: DbSession): Promise<PriceBuffer> {
  await connectDb();
  const q = PlatformSettings.findOne({ key: "platform" }).select("priceBuffer");
  const s = await (session ? q.session(session) : q).lean<{ priceBuffer?: { bps?: number; minCents?: number } }>();
  return bufferFrom(s?.priceBuffer);
}

export const priceBufferInputSchema = z.object({
  bps: z.number().int().min(SOFT_PRICE_BUFFER_MIN_BPS).max(SOFT_PRICE_BUFFER_MAX_BPS),
  minCents: z.number().int().min(0).max(SOFT_PRICE_BUFFER_MAX_MIN_CENTS),
});

/**
 * Admin: set the Elf Shop price buffer. Audited (settings.update, from/to) in the same transaction. It does NOT
 * re-price anything by itself: each item takes the new buffer at its next price check or admin price action, and a
 * fully funded gift keeps its price (always). Teaching note: that is deliberate. Re-pricing every item at once would
 * move the amount many children still need in one go; the checks spread it out and every change is audited per item.
 */
export async function updatePriceBuffer(adminUserId: string, raw: unknown): Promise<{ ok: true } | { ok: false; error: "invalid" }> {
  const parsed = priceBufferInputSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "invalid" };
  const v = parsed.data;
  await connectDb();
  await withTransaction(async (session) => {
    const before = await PlatformSettings.findOne({ key: "platform" }).select("priceBuffer").session(session).lean<{ priceBuffer?: { bps?: number; minCents?: number } }>();
    const after = await PlatformSettings.findOneAndUpdate(
      { key: "platform" },
      { $set: { priceBuffer: { bps: v.bps, minCents: v.minCents }, updatedByUserId: adminUserId } },
      { upsert: true, session, runValidators: true, returnDocument: "after", projection: { _id: 1 } },
    );
    if (!after) throw new Error("settings upsert returned nothing");
    await AuditLog.create(
      [{ actorUserId: adminUserId, action: "settings.update", targetType: "settings", targetId: String(after._id), details: { priceBuffer: { from: before?.priceBuffer?.bps != null ? { bps: before.priceBuffer.bps, minCents: before.priceBuffer.minCents ?? null } : null, to: v } } }],
      { session },
    );
  });
  return { ok: true };
}

export const giftWrapInputSchema = z.object({ cents: z.number().int().min(0).max(GIFT_WRAP_MAX_CENTS) });

/**
 * Admin: set the gift wrapping fee (cents per wrapped gift; 0 = wrapping is not offered and the parent's switch is
 * hidden). Audited (settings.update, from/to) in the same transaction. The fee is part of what a gift NEEDS only
 * while the gift is not yet fully funded: a funded gift keeps the fee it was funded with, always. This function only
 * saves the number; the caller then runs @repo/wishlists/engine resyncWrapFees so unfinished gifts take the new fee
 * (the daily sweep finishes what one run can't). Teaching note: the engine reads the fee at the start of every
 * allocation, so after this save commits no NEW allocation uses the old fee. (Honest limit, review 2026-12-26: an
 * allocation already running at that moment read the old fee in its own snapshot and may complete a gift on it. The
 * gift is still consistent: amount, wrap flag and fee were written together.)
 */
export async function updateGiftWrap(adminUserId: string, raw: unknown): Promise<{ ok: true; fromCents: number; toCents: number } | { ok: false; error: "invalid" }> {
  const parsed = giftWrapInputSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "invalid" };
  const cents = parsed.data.cents;
  await connectDb();
  const fromCents = await withTransaction(async (session) => {
    const before = await PlatformSettings.findOne({ key: "platform" }).select("giftWrapCents").session(session).lean<{ giftWrapCents?: number | null }>();
    const after = await PlatformSettings.findOneAndUpdate(
      { key: "platform" },
      { $set: { giftWrapCents: cents, updatedByUserId: adminUserId } },
      { upsert: true, session, runValidators: true, returnDocument: "after", projection: { _id: 1 } },
    );
    if (!after) throw new Error("settings upsert returned nothing");
    const from = giftWrapSetting(before?.giftWrapCents);
    await AuditLog.create([{ actorUserId: adminUserId, action: "settings.update", targetType: "settings", targetId: String(after._id), details: { giftWrapCents: { from, to: cents } } }], { session });
    return from;
  });
  return { ok: true, fromCents, toCents: cents };
}

export async function getPlatformSettings(): Promise<PlatformSettingsView> {
  await connectDb();
  const s = await PlatformSettings.findOne({ key: "platform" }).lean();
  const charity = { legalName: s?.charity?.legalName ?? "", ein: s?.charity?.ein ?? "", address: s?.charity?.address ?? "" };
  const receiptsEnabled = s?.receiptsEnabled ?? false;
  const receiptsFromDay = s?.receiptsFromDay ?? "";
  return {
    donationFeeBps: typeof s?.donationFeeBps === "number" ? s.donationFeeBps : null,
    charity,
    receiptsEnabled,
    receiptsFromDay,
    receiptsReady: receiptsEnabled && charity.legalName !== "" && charity.ein !== "" && receiptsFromDay !== "",
    receiptsFrom: receiptsFromDay ? startOfDayInZone(receiptsFromDay) : null,
    shippingAddress: s?.shippingAddress ?? "",
    donorBadgeCents: typeof s?.donorBadgeCents === "number" ? s.donorBadgeCents : null,
    photoGiftsEnabled: s?.photoGiftsEnabled === true,
    pageRequestsEnabled: s?.pageRequestsEnabled === true,
    priceBuffer: bufferFrom(s?.priceBuffer),
    giftWrapCents: giftWrapSetting(s?.giftWrapCents),
  };
}

/**
 * Is Snap a Gift switched on? The ONE reader of the kill switch (S4). Pass `session` to read it inside a transaction
 * (S5's add gate must: a switch turned off mid-add then conflicts instead of slipping through).
 */
export async function photoGiftsSwitchOn(session?: DbSession): Promise<boolean> {
  await connectDb();
  const q = PlatformSettings.exists({ key: "platform", photoGiftsEnabled: true });
  return Boolean(session ? await q.session(session) : await q);
}

/** Is "Request from Santa" switched on? The ONE reader of that switch; pass `session` inside a transaction. */
export async function pageRequestsSwitchOn(session?: DbSession): Promise<boolean> {
  await connectDb();
  const q = PlatformSettings.exists({ key: "platform", pageRequestsEnabled: true });
  return Boolean(session ? await q.session(session) : await q);
}

export type PhotoGiftsSwitchResult = { ok: true } | { ok: false; error: "changed" };

/**
 * Admin: turn Snap a Gift on or off (kill switch). Compare-and-set on the value the admin SAW (`from`): if another
 * admin flipped it meanwhile, nothing is written ("changed": reload). Audited as settings.update in the same
 * transaction. Turning it OFF stops new snaps and hides the parent opt-in and the child's link at once; requests
 * already waiting stay for the admin queue (S5).
 */
export async function setPhotoGiftsEnabled(adminUserId: string, from: boolean, to: boolean): Promise<PhotoGiftsSwitchResult> {
  return flipSwitch("photoGiftsEnabled", adminUserId, from, to);
}

/** Admin: turn "Request from Santa" on or off. Same rules as setPhotoGiftsEnabled. */
export async function setPageRequestsEnabled(adminUserId: string, from: boolean, to: boolean): Promise<PhotoGiftsSwitchResult> {
  return flipSwitch("pageRequestsEnabled", adminUserId, from, to);
}

async function flipSwitch(field: "photoGiftsEnabled" | "pageRequestsEnabled", adminUserId: string, from: boolean, to: boolean): Promise<PhotoGiftsSwitchResult> {
  if (from === to) return { ok: true };
  await connectDb();
  // Make sure the ONE settings document exists first (outside the transaction: a duplicate-key race there would abort
  // it). $setOnInsert only: an existing document is untouched.
  await PlatformSettings.updateOne({ key: "platform" }, { $setOnInsert: { key: "platform" } }, { upsert: true }).catch((e: unknown) => {
    if ((e as { code?: number }).code !== 11000) throw e; // another first write won: fine
  });
  return withTransaction(async (session) => {
    // "from: false" also matches a document that never had the field (default off).
    const filter = { key: "platform", [field]: from ? true : trusted({ $ne: true }) };
    const after = await PlatformSettings.findOneAndUpdate(filter as Record<string, unknown>,{ $set: { [field]: to, updatedByUserId: adminUserId } }, { session, runValidators: true, returnDocument: "after", projection: { _id: 1 } }).lean();
    if (!after) return { ok: false, error: "changed" } as const;
    await AuditLog.create([{ actorUserId: adminUserId, action: "settings.update", targetType: "settings", targetId: String(after._id), details: { [field]: { from, to } } }], { session });
    return { ok: true } as const;
  });
}

// ── Address key check (owner 2026-12-15) ──────────────────────────────────────────────────────────────────────────
// Family SAVES delivery addresses and admin READS them, so ADDRESS_ENCRYPTION_KEY must be the same value in both
// Vercel projects. Vercel hides "sensitive" values, so nobody can compare them by eye. Instead each app works out a
// one-way code from its key (sealKeyFingerprint); the family daily job stores its code here and admin Settings
// compares. The key itself never leaves either app.

/** Family daily job: store this app's key code. Throws if the key is missing or malformed (the job turns loud). */
export async function recordFamilyAddressKeyCheck(now: Date = new Date()): Promise<{ code: string }> {
  const code = sealKeyFingerprint("ADDRESS_ENCRYPTION_KEY");
  await connectDb();
  await PlatformSettings.updateOne({ key: "platform" }, { $set: { addressKeyCheck: { family: code, at: now } } }, { upsert: true, runValidators: true });
  return { code };
}

export type AddressKeyCheck =
  /** Admin's own key is missing or not 32 bytes: admin can't read any address at all. */
  | { state: "adminKeyBroken" }
  /** The family job hasn't recorded its code yet (first run after this change). */
  | { state: "notChecked"; admin: string }
  | { state: "match" | "mismatch"; admin: string; family: string; at: Date };

/** Pure comparison (unit-tested): admin's code (null = its key is broken) vs the family's stored one. */
export function compareAddressKeyCodes(admin: string | null, stored: { family?: string | null; at?: Date | null } | null | undefined): AddressKeyCheck {
  if (!admin) return { state: "adminKeyBroken" };
  if (!stored?.family || !stored.at) return { state: "notChecked", admin };
  return { state: stored.family === admin ? "match" : "mismatch", admin, family: stored.family, at: stored.at };
}

/** Admin Settings: does admin hold the same address key as the family site? */
export async function addressKeyCheck(): Promise<AddressKeyCheck> {
  let admin: string | null;
  try {
    admin = sealKeyFingerprint("ADDRESS_ENCRYPTION_KEY");
  } catch {
    admin = null; // missing or malformed: the message never includes the key
  }
  await connectDb();
  const s = await PlatformSettings.findOne({ key: "platform" }).select("addressKeyCheck").lean();
  return compareAddressKeyCodes(admin, s?.addressKeyCheck);
}

/** "12.5" (percent, up to 2 decimals) → 1250 basis points; null if not a valid fee. */
export function percentToBps(input: string): number | null {
  const m = /^(\d{1,2})(?:\.(\d{1,2}))?$/.exec(input.trim());
  if (!m) return null;
  const bps = Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0") || "0");
  return bps <= MAX_DONATION_FEE_BPS ? bps : null;
}

export const settingsInputSchema = z.object({
  donationFeeBps: z.number().int().min(0).max(MAX_DONATION_FEE_BPS),
  legalName: z.string().trim().max(120),
  ein: z.union([z.literal(""), z.string().regex(/^\d{2}-\d{7}$/)]),
  address: z.string().trim().max(200),
  receiptsEnabled: z.boolean(),
  receiptsFromDay: z.union([z.literal(""), z.string().refine((d) => parseIsoDay(d) !== null)]),
  /** Line breaks normalised to \n (browsers send \r\n); max 6 lines. */
  shippingAddress: z
    .string()
    .transform((v) => v.replace(/\r\n?/g, "\n").split("\n").map((l) => l.trim()).filter(Boolean).join("\n"))
    .pipe(z.string().max(300).refine((v) => v.split("\n").length <= 6)),
  /** null = no North Star badge. */
  donorBadgeCents: z.number().int().min(1).max(MAX_STORE_GIFT_CENTS).nullable(),
});
export type SettingsInput = z.infer<typeof settingsInputSchema>;

export type SettingsResult = { ok: true } | { ok: false; error: "invalid" | "fee" | "ein" | "fromDay" | "receiptsNeedCharity" | "shippingAddress" | "badge" };

/** Save all settings at once (admin). Turning receipts ON needs the charity's name + EIN. */
export async function updatePlatformSettings(adminUserId: string, raw: SettingsInput): Promise<SettingsResult> {
  const parsed = settingsInputSchema.safeParse(raw);
  if (!parsed.success) {
    // Name the field the admin got wrong (the ONE place these rules live).
    const field = parsed.error.issues[0]?.path[0];
    return { ok: false, error: field === "donationFeeBps" ? "fee" : field === "ein" ? "ein" : field === "receiptsFromDay" ? "fromDay" : field === "shippingAddress" ? "shippingAddress" : field === "donorBadgeCents" ? "badge" : "invalid" };
  }
  const v = parsed.data;
  if (v.receiptsEnabled && (v.legalName === "" || v.ein === "")) return { ok: false, error: "receiptsNeedCharity" };
  if (v.receiptsEnabled && v.receiptsFromDay === "") return { ok: false, error: "fromDay" };
  await connectDb();
  await withTransaction(async (session) => {
    const before = await PlatformSettings.findOne({ key: "platform" }).session(session).lean();
    const after = await PlatformSettings.findOneAndUpdate(
      { key: "platform" },
      {
        $set: {
          donationFeeBps: v.donationFeeBps,
          "charity.legalName": v.legalName,
          "charity.address": v.address,
          receiptsEnabled: v.receiptsEnabled,
          shippingAddress: v.shippingAddress,
          ...(v.donorBadgeCents != null ? { donorBadgeCents: v.donorBadgeCents } : {}),
          updatedByUserId: adminUserId,
          ...(v.ein ? { "charity.ein": v.ein } : {}),
          ...(v.receiptsFromDay ? { receiptsFromDay: v.receiptsFromDay } : {}),
        },
        ...(v.ein && v.receiptsFromDay && v.donorBadgeCents != null
          ? {}
          : { $unset: { ...(v.ein ? {} : { "charity.ein": 1 }), ...(v.receiptsFromDay ? {} : { receiptsFromDay: 1 }), ...(v.donorBadgeCents != null ? {} : { donorBadgeCents: 1 }) } }),
      },
      { upsert: true, session, runValidators: true, returnDocument: "after", projection: { _id: 1 } },
    );
    if (!after) throw new Error("settings upsert returned nothing");
    // Audit what changed (all of it is business data, no personal data).
    await AuditLog.create(
      [
        {
          actorUserId: adminUserId,
          action: "settings.update",
          targetType: "settings",
          targetId: String(after._id),
          details: {
            feeBps: { from: before?.donationFeeBps ?? null, to: v.donationFeeBps },
            receiptsEnabled: { from: before?.receiptsEnabled ?? false, to: v.receiptsEnabled },
            receiptsFromDay: { from: before?.receiptsFromDay ?? null, to: v.receiptsFromDay || null },
            shippingAddressChanged: (before?.shippingAddress ?? "") !== v.shippingAddress,
            donorBadgeCents: { from: before?.donorBadgeCents ?? null, to: v.donorBadgeCents },
            charityChanged:
              (before?.charity?.legalName ?? "") !== v.legalName || (before?.charity?.ein ?? "") !== v.ein || (before?.charity?.address ?? "") !== v.address,
          },
        },
      ],
      { session },
    );
  });
  return { ok: true };
}
