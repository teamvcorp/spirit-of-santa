/**
 * Good-deed reminders on the phone: the PHONES (save / list / remove / test) and DELIVERY to them. SERVER-ONLY.
 * Plan: docs/plans/deed-reminders.md (owner 2026-12-21). Protocol: @repo/push. Pure rules: @repo/lib/reminders.
 * The WHEN (approval + every 2 days + last day) lives in reminders.ts; this file only knows "notify these children".
 *
 * Privacy rules kept here (children first):
 *  - a notification names ONLY the child's display name (Kid.displayName), never the deed, the helper, the person who
 *    asked or the place: the lock screen is visible to anyone holding the phone;
 *  - a child's notifications go only to phones the PARENT ticked for that child, in the parent's own family;
 *  - nothing about a phone (endpoint, keys) or a child's name is ever logged: outcomes by kind only.
 */
import "server-only";
import { createHash, createHmac } from "node:crypto";
import { AuditLog, connectDb, ensureLock, Family, Kid, PushDevice, takeLock, trusted, withTransaction } from "@repo/db";
import { ownFamilyId, type Parent } from "@repo/auth/family-owner";
import { sessionPurposeKey } from "@repo/auth/purpose-key";
import { hitRateLimit } from "@repo/auth/rate-limit";
import enCommon from "@repo/i18n/messages/en.json" with { type: "json" };
import esCommon from "@repo/i18n/messages/es.json" with { type: "json" };
import { PUSH_DEVICES_PER_FAMILY, PUSH_FAIL_LIMIT, PUSH_TESTS_PER_HOUR, PUSH_TTL_SECONDS } from "@repo/lib/limits";
import { isLocale, type Locale } from "@repo/lib/locales";
import { pushDeviceIdSchema, pushDeviceInputSchema, pushDevicesLock, reminderDay, reminderPath, type PushDeviceInput, type PushDeviceKind, type PushMessageKind } from "@repo/lib/reminders";
import { pushEndpointProblem, sendPush, vapidFromEnv, type PushResult, type VapidKeys } from "@repo/push";

/** The VAPID public key for the browser, or null = reminders are not set up (the feature hides itself). */
export function pushPublicKey(): string | null {
  const cfg = vapidFromEnv();
  return cfg.ok ? cfg.keys.publicKey : null;
}

/**
 * A short one-way code of a phone's endpoint (first 22 chars of base64url SHA-256). The page computes the same code from
 * its OWN subscription in the browser to mark "This phone", so we never have to send endpoints back to the page.
 */
export const deviceTag = (endpoint: string) => createHash("sha256").update(endpoint).digest("base64url").slice(0, 22);

/** One phone as the parent page shows it. `kidIds` = only children still in the family (the page shows their first names). */
export type PushDeviceRow = { id: string; kind: PushDeviceKind; kidIds: string[]; createdAt: Date; lastSentAt: Date | null; tag: string };

/** The family's phones, oldest first (parent page, PIN). Never the keys; the endpoint only as its one-way tag. */
export async function listPushDevices(parent: Parent): Promise<PushDeviceRow[]> {
  const fid = await ownFamilyId(parent);
  if (!fid) return [];
  const [rows, kids] = await Promise.all([
    PushDevice.find({ familyId: fid }).sort({ createdAt: 1, _id: 1 }).limit(PUSH_DEVICES_PER_FAMILY).select("endpoint kidIds kind createdAt lastSentAt").lean<{ _id: unknown; endpoint: string; kidIds: unknown[]; kind: PushDeviceKind; createdAt: Date; lastSentAt?: Date | null }[]>(),
    Kid.find({ familyId: fid, archivedAt: null }).select("_id").lean<{ _id: unknown }[]>(),
  ]);
  const live = new Set(kids.map((k) => String(k._id)));
  return rows.map((r) => ({ id: String(r._id), kind: r.kind, kidIds: r.kidIds.map(String).filter((k) => live.has(k)), createdAt: r.createdAt, lastSentAt: r.lastSentAt ?? null, tag: deviceTag(r.endpoint) }));
}

export type SaveDeviceError = "invalid" | "notFound" | "kids" | "tooMany" | "off";
export type SaveDeviceResult = { ok: true; id: string } | { ok: false; error: SaveDeviceError };

/**
 * "Turn on reminders on this phone" (parent page, PIN re-checked by the action). Saves the browser's subscription for
 * the ticked children, or updates it when this browser is already saved (same endpoint = same phone). Rules:
 *  - Zod shape (pushDeviceInputSchema), then the endpoint must be an allowed push service (SSRF, @repo/push/hosts);
 *  - INSIDE the transaction, under the family's phone lock: the family still exists, every ticked child is a
 *    registered, not-archived child OF THIS FAMILY (re-read, never trusted from the browser), and the family has
 *    fewer than PUSH_DEVICES_PER_FAMILY phones;
 *  - the same browser saved earlier by ANOTHER family (a shared tablet, a different account signed in) MOVES to this
 *    family: the old family's row is deleted and a NEW row is created in the same transaction (a fresh id and
 *    createdAt: Mongoose never changes createdAt on an update, and the old family's dates are not ours to keep). A
 *    browser has one subscription, and only the account using it now can have tapped "Turn on".
 * Two taps at once from the same browser can both try to create the row: the unique endpoint index refuses the second
 * (E11000). That error's message CONTAINS the endpoint, so it is caught here (never logged) and the save is retried
 * once, which then finds the row and updates it.
 */
export async function savePushDevice(parent: Parent, raw: unknown): Promise<SaveDeviceResult> {
  if (!pushPublicKey()) return { ok: false, error: "off" };
  const parsed = pushDeviceInputSchema.safeParse(raw);
  if (!parsed.success || pushEndpointProblem(parsed.data.endpoint)) return { ok: false, error: "invalid" };
  const input = parsed.data;
  const fid = await ownFamilyId(parent);
  if (!fid) return { ok: false, error: "notFound" };
  await ensureLock(pushDevicesLock(fid));
  for (let attempt = 0; ; attempt++) {
    try {
      return await saveDeviceTx(parent, fid, input);
    } catch (e) {
      if ((e as { code?: number }).code !== 11000) throw new Error(`push device save failed (${e instanceof Error ? e.name : "unknown"})`); // no message: it could hold the endpoint
      if (attempt >= 1) return { ok: false, error: "invalid" };
    }
  }
}

async function saveDeviceTx(parent: Parent, fid: string, input: PushDeviceInput): Promise<SaveDeviceResult> {
  return withTransaction(async (session): Promise<SaveDeviceResult> => {
    await takeLock(pushDevicesLock(fid), session);
    if (!(await Family.exists({ _id: fid, deletionRequestedAt: null }).session(session))) return { ok: false, error: "notFound" };
    const kidCount = await Kid.countDocuments({ _id: trusted({ $in: input.kidIds }), familyId: fid, archivedAt: null, "registration.status": "registered" }).session(session);
    if (kidCount !== input.kidIds.length) return { ok: false, error: "kids" };
    const existing = await PushDevice.findOne({ endpoint: input.endpoint }).select("familyId").session(session).lean<{ _id: unknown; familyId: unknown }>();
    const ours = !!existing && String(existing.familyId) === fid;
    if (!ours && (await PushDevice.countDocuments({ familyId: fid }).session(session)) >= PUSH_DEVICES_PER_FAMILY) return { ok: false, error: "tooMany" };
    const fields = { familyId: fid, kidIds: input.kidIds, keys: input.keys, kind: input.kind, locale: input.locale, createdByUserId: parent.id, failCount: 0 };
    let id: string;
    if (existing && ours) {
      // Same browser, same family: new children / keys / language; failures forgotten (it was just re-confirmed).
      await PushDevice.updateOne({ _id: String(existing._id) }, { $set: fields, $unset: { lastFailDay: "" } }, { session, runValidators: true });
      id = String(existing._id);
    } else {
      if (existing) {
        // Moved from another family: the other family's row goes (audited for them), this family gets a new one.
        await PushDevice.deleteOne({ _id: String(existing._id) }, { session });
        await AuditLog.create([{ actorUserId: parent.id, action: "push_device.remove", targetType: "push_device", targetId: String(existing._id), details: { by: "system", reason: "moved" } }], { session });
      }
      const [doc] = await PushDevice.create([{ ...fields, endpoint: input.endpoint }], { session });
      id = String(doc!._id);
    }
    await AuditLog.create([{ actorUserId: parent.id, action: "push_device.add", targetType: "push_device", targetId: id, details: { kids: input.kidIds.length, kind: input.kind, ...(ours ? { updated: true } : {}), ...(existing && !ours ? { moved: true } : {}) } }], { session });
    return { ok: true, id };
  });
}

/** "Remove" on the parent page: deletes one of THIS family's phones (another family's id simply matches nothing). */
export async function removePushDevice(parent: Parent, rawId: unknown): Promise<boolean> {
  const id = pushDeviceIdSchema.safeParse(rawId);
  const fid = await ownFamilyId(parent);
  if (!id.success || !fid) return false;
  return withTransaction(async (session) => {
    const d = await PushDevice.deleteOne({ _id: id.data, familyId: fid }, { session });
    if (d.deletedCount !== 1) return false;
    await AuditLog.create([{ actorUserId: parent.id, action: "push_device.remove", targetType: "push_device", targetId: id.data, details: { by: "parent" } }], { session });
    return true;
  });
}

/**
 * Notification words: the shared `Push` messages (packages/i18n/messages/<locale>.json, EN + ES, parity-tested). Read
 * straight from the JSON with one plain "{name}" substitution (not next-intl: this also runs in the daily job and in
 * scripts outside a page render). The name is inserted as plain text; notifications never render HTML.
 */
const PUSH_TEXT: Record<Locale, Record<"title" | PushMessageKind, string>> = { en: enCommon.Push, es: esCommon.Push };

/**
 * A child's push Topic (RFC 8030: ≤ 32 chars of [A-Za-z0-9_-]), also the notification's tag on the phone, so a newer
 * reminder for the same child replaces an unread older one. It is a keyed one-way code of the child's id
 * (HMAC-SHA256 with a purpose key from NEXTAUTH_SECRET, @repo/auth/purpose-key), so the push service (which sees the
 * Topic header in the clear) never learns our child ids, and nobody can work it out without our secret.
 */
export function pushTopic(kidId: string): string {
  return createHmac("sha256", sessionPurposeKey("sos/push-topic/v1")).update(kidId).digest("base64url").slice(0, 32);
}

/** The test notification's topic + tag (fixed, never a child). */
export const TEST_PUSH_TAG = "sostest";

/** The words for one notification, in the device's language. ONLY the child's display name (or no name at all). */
export async function pushMessage(kind: PushMessageKind, locale: Locale, child?: { id: string; displayName: string }) {
  const t = PUSH_TEXT[locale] ?? PUSH_TEXT.en;
  if (kind === "test" || !child) return { title: t.title, body: t.test, url: `${locale === "es" ? "/es" : ""}/parent/reminders`, tag: TEST_PUSH_TAG };
  return { title: t.title, body: t[kind].split("{name}").join(child.displayName), url: reminderPath(child.id, locale), tag: pushTopic(child.id) };
}

type DeviceDoc = { _id: unknown; endpoint: string; kidIds: unknown[]; locale?: string; keys: { p256dh: string; auth: string } };

/** `config` = pushes refused because of OUR setup (keys, request): never held against a phone, but loud. */
export type DeliveryCounts = { sent: number; removed: number; failed: number; config: number };

const emptyCounts = (): DeliveryCounts => ({ sent: 0, removed: 0, failed: 0, config: 0 });

/**
 * Bookkeeping after ONE send (teaching note: deleting a WORKING phone is the mistake to avoid, so only the push
 * service's own "this subscription is gone" deletes at once):
 *  - ok: failures forgotten (failCount 0, lastFailDay unset), lastSentAt set;
 *  - gone (404/410): the row is deleted (audit by system, reason gone);
 *  - config (401/403, a request we built wrong, a host we no longer allow): logged LOUDLY as an error, the phone is
 *    not touched: the fix is ours (VAPID keys, code), and counting it would delete every phone within days;
 *  - failed (429, 5xx, timeout, network, broken keys): counts ONE failure per phone per Central day (compare-and-set on
 *    lastFailDay), so a bad hour of a push service can't use up a phone's chances; PUSH_FAIL_LIMIT different days
 *    with no success between = deleted (reason failures).
 * Every write compares the endpoint we used, so a phone re-saved meanwhile is left alone. Logs the outcome KIND only.
 */
async function settle(device: DeviceDoc, r: PushResult, now: Date, counts: DeliveryCounts): Promise<void> {
  const id = String(device._id);
  if (r.ok) {
    counts.sent += 1;
    await PushDevice.updateOne({ _id: id, endpoint: device.endpoint }, { $set: { lastSentAt: now, failCount: 0 }, $unset: { lastFailDay: "" } });
    return;
  }
  if (r.kind === "config") {
    counts.config += 1;
    console.error("[push] NOT SENT, our configuration needs fixing (phone kept):", r.reason, r.status ?? "");
    return;
  }
  console.warn("[push] not delivered:", r.kind, r.reason, r.status ?? "");
  const remove = async (reason: string) => {
    const d = await PushDevice.deleteOne({ _id: id, endpoint: device.endpoint });
    if (d.deletedCount === 1) {
      counts.removed += 1;
      await AuditLog.create({ action: "push_device.remove", targetType: "push_device", targetId: id, details: { by: "system", reason } });
    }
  };
  if (r.kind === "gone") return remove("gone");
  counts.failed += 1;
  const today = reminderDay(now);
  const after = await PushDevice.findOneAndUpdate(
    { _id: id, endpoint: device.endpoint, lastFailDay: trusted({ $ne: today }) },
    { $inc: { failCount: 1 }, $set: { lastFailDay: today } },
    { returnDocument: "after", projection: { failCount: 1 } },
  ).lean<{ failCount: number }>();
  if (after && after.failCount >= PUSH_FAIL_LIMIT) await remove("failures");
}

/**
 * Notify each of these children (one family) on every phone ticked for them: one push per (phone, child). Phones run
 * in parallel (at most PUSH_DEVICES_PER_FAMILY), children one after another per phone. Never throws for a bad phone.
 * Returns null when reminders aren't set up (no VAPID keys): nothing is sent, nothing is an error.
 */
export async function notifyKids(familyId: string, kidIds: string[], kind: Exclude<PushMessageKind, "test">, opts: { now?: Date; timeoutMs?: number } = {}): Promise<DeliveryCounts | null> {
  const cfg = vapidFromEnv();
  if (!cfg.ok) return null;
  const now = opts.now ?? new Date();
  const counts = emptyCounts();
  if (kidIds.length === 0) return counts;
  await connectDb();
  const kids = await Kid.find({ _id: trusted({ $in: kidIds }), familyId, archivedAt: null }).select("displayName").lean<{ _id: unknown; displayName: string }[]>();
  if (kids.length === 0) return counts;
  const kidById = new Map(kids.map((k) => [String(k._id), { id: String(k._id), displayName: k.displayName }]));
  // `+keys`: the ONE read that loads a phone's encryption keys, because we are about to encrypt for it.
  const devices = await PushDevice.find({ familyId, kidIds: trusted({ $in: [...kidById.keys()] }) })
    .limit(PUSH_DEVICES_PER_FAMILY)
    .select("+keys endpoint kidIds locale")
    .lean<DeviceDoc[]>();
  await Promise.all(devices.map((d) => deliverToDevice(d, kidById, kind, cfg.keys, now, counts, opts.timeoutMs)));
  return counts;
}

async function deliverToDevice(d: DeviceDoc, kidById: Map<string, { id: string; displayName: string }>, kind: Exclude<PushMessageKind, "test">, keys: VapidKeys, now: Date, counts: DeliveryCounts, timeoutMs?: number) {
  const locale: Locale = isLocale(d.locale) ? d.locale : "en";
  for (const kidId of d.kidIds.map(String)) {
    const child = kidById.get(kidId);
    if (!child) continue;
    const message = await pushMessage(kind, locale, child);
    const r = await sendPush({ endpoint: d.endpoint, p256dh: d.keys.p256dh, auth: d.keys.auth }, message, { ttlSeconds: PUSH_TTL_SECONDS, urgency: "normal", topic: message.tag, ...(timeoutMs ? { timeoutMs } : {}) }, keys);
    await settle(d, r, now, counts);
    // Any failure ends this phone's turn: a removed row has nothing left to send to, and a push service that just failed
    // or timed out would most likely fail again (the daily job must not wait on a hung service for every child).
    if (!r.ok) return;
  }
}

export type TestPushResult = { ok: true } | { ok: false; error: "off" | "notFound" | "rateLimited" | "gone" | "failed" };

/** "Send a test" for one of THIS family's phones (rate-limited per family; no child's name in it). */
export async function sendTestPush(parent: Parent, rawId: unknown, now = new Date()): Promise<TestPushResult> {
  const cfg = vapidFromEnv();
  if (!cfg.ok) return { ok: false, error: "off" };
  const id = pushDeviceIdSchema.safeParse(rawId);
  const fid = await ownFamilyId(parent);
  if (!id.success || !fid) return { ok: false, error: "notFound" };
  const device = await PushDevice.findOne({ _id: id.data, familyId: fid }).select("+keys endpoint kidIds locale").lean<DeviceDoc>();
  if (!device) return { ok: false, error: "notFound" };
  if (!(await hitRateLimit(`push-test:${fid}`, PUSH_TESTS_PER_HOUR, 3600))) return { ok: false, error: "rateLimited" };
  const locale: Locale = isLocale(device.locale) ? device.locale : "en";
  const message = await pushMessage("test", locale);
  const r = await sendPush({ endpoint: device.endpoint, p256dh: device.keys.p256dh, auth: device.keys.auth }, message, { ttlSeconds: 600, urgency: "normal", topic: TEST_PUSH_TAG }, cfg.keys);
  await settle(device, r, now, emptyCounts());
  if (r.ok) return { ok: true };
  return { ok: false, error: r.kind === "gone" ? "gone" : "failed" };
}
