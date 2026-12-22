/**
 * Good-deed reminders on the phone: the PURE rules (CLIENT-SAFE, no DB, no secrets). Plan: docs/plans/deed-reminders.md.
 * Engine (who gets what, sending): @repo/deeds/push-devices + @repo/deeds/reminders. Protocol: @repo/push.
 *
 * Owner answers (2026-12-21), encoded here so the unit tests pin them:
 *  - a notification right away when the parent says Yes (approval; not counted below);
 *  - then a reminder every DEED_REMINDER_EVERY_DAYS days (after school, the ~4 pm Central daily job), at most
 *    DEED_REMINDERS_MAX of them;
 *  - plus ONE on the offer's last day ("the day before it expires": expiresAt is the START of the first day it can no
 *    longer be done, so the day before that is the last day);
 *  - never more than one per offer per day, and never at night (REMINDER_DAY_START_HOUR..END, Central).
 */
import { z } from "zod";
import { addDaysIso } from "./deed-offers.ts";
import { OBJECT_ID_RE } from "./ids.ts";
import { DEED_REMINDER_EVERY_DAYS, DEED_REMINDERS_MAX, MAX_KIDS_PER_FAMILY, REMINDER_DAY_END_HOUR, REMINDER_DAY_START_HOUR } from "./limits.ts";
import { LOCALES } from "./locales.ts";
import { calendarDateIn, isoDay, SEASON_TIME_ZONE } from "./season.ts";

/** What kind of device a phone row is (picked by the browser's own code, shown translated; never free text). */
export const PUSH_DEVICE_KINDS = ["iphone", "ipad", "android", "computer", "other"] as const;
export type PushDeviceKind = (typeof PUSH_DEVICE_KINDS)[number];

/** Which words a notification uses (all of them name ONLY the child's display name, or nobody). */
export const PUSH_MESSAGE_KINDS = ["approved", "reminder", "lastDay", "test"] as const;
export type PushMessageKind = (typeof PUSH_MESSAGE_KINDS)[number];

/** "YYYY-MM-DD" of an instant in the season time zone (Central). */
const dayOf = (d: Date) => isoDay(calendarDateIn(d));

const hourFmt = new Intl.DateTimeFormat("en-US", { timeZone: SEASON_TIME_ZONE, hour: "numeric", hourCycle: "h23" });
/** The hour (0–23) on a Central clock. */
export function centralHour(now: Date): number {
  return Number(hourFmt.formatToParts(now).find((p) => p.type === "hour")?.value ?? "0");
}

/**
 * May the reminder job notify children right now? Only 9 am – 8 pm Central. The cron is set for 22:00 UTC (4–5 pm
 * Central), so this is a SAFETY NET: a mistaken schedule (or a manual run at night) sends nothing.
 */
export function isReminderDaytime(now: Date): boolean {
  const h = centralHour(now);
  return h >= REMINDER_DAY_START_HOUR && h < REMINDER_DAY_END_HOUR;
}

/** The reminder fields of an APPROVED offer (DeedOffer.decidedAt / expiresAt / remindersSent / ...). */
export type ReminderState = {
  decidedAt: Date;
  expiresAt: Date;
  remindersSent?: number | null;
  lastReminderAt?: Date | null;
  expiryReminderAt?: Date | null;
};

/**
 * Which reminder (if any) an approved offer is due TODAY: "lastDay" (its last day, once), "regular" (every N days after
 * the approval / the previous reminder, at most DEED_REMINDERS_MAX), or null. Calendar days are Central.
 */
export function dueReminder(s: ReminderState, now: Date): "regular" | "lastDay" | null {
  if (!(now.getTime() < s.expiresAt.getTime())) return null; // over
  const today = dayOf(now);
  const touched = [s.decidedAt, s.lastReminderAt, s.expiryReminderAt].filter((d): d is Date => d instanceof Date);
  const lastTouch = new Date(Math.max(...touched.map((d) => d.getTime())));
  // At most ONE notification per offer per day (an approval late on the last day = no "last day" one too).
  if (today <= dayOf(lastTouch)) return null;
  const lastDay = dayOf(new Date(s.expiresAt.getTime() - 1));
  if (today === lastDay) return s.expiryReminderAt ? null : "lastDay";
  const sent = s.remindersSent ?? 0;
  if (sent >= DEED_REMINDERS_MAX) return null;
  const due = addDaysIso(dayOf(s.lastReminderAt ?? s.decidedAt), DEED_REMINDER_EVERY_DAYS);
  return due !== null && today >= due ? "regular" : null;
}

/**
 * Browsers give the keys as base64url, some with "=" padding. Accept both, store WITHOUT padding.
 * p256dh = 65 bytes (87 chars), auth = 16 bytes (22 chars).
 */
const b64uKey = (len: number) =>
  z
    .string()
    .regex(new RegExp(`^[A-Za-z0-9_-]{${len}}=*$`))
    .max(len + 2)
    .transform((s) => s.replace(/=+$/, ""));

/**
 * What the "Turn on reminders on this phone" button sends (Zod, server-side). `endpoint` is only shape-checked here:
 * the SERVER then checks it against the allowed push hosts (@repo/push/hosts) before saving. Kid ids are checked
 * against the parent's OWN family inside the write (never trusted from here).
 */
export const pushDeviceInputSchema = z
  .object({
    endpoint: z.string().min(1).max(1024),
    keys: z.object({ p256dh: b64uKey(87), auth: b64uKey(22) }).strict(),
    kidIds: z
      .array(z.string().trim().toLowerCase().regex(OBJECT_ID_RE))
      .min(1)
      .max(MAX_KIDS_PER_FAMILY)
      .transform((ids) => [...new Set(ids)]),
    kind: z.enum(PUSH_DEVICE_KINDS),
    locale: z.enum(LOCALES),
  })
  .strict();
export type PushDeviceInput = z.infer<typeof pushDeviceInputSchema>;

/** A device row id from a form (Remove / Send a test). */
export const pushDeviceIdSchema = z.string().trim().toLowerCase().regex(OBJECT_ID_RE);

/**
 * The Topic header for a child (RFC 8030: ≤ 32 chars of [A-Za-z0-9_-]): "d" + the 24-hex kid id. A newer reminder for
 * the same child replaces an unread older one on the push service.
 */
export const reminderTopic = (kidId: string) => `d${kidId}`;

/**
 * The path a notification opens: the child's own page (where the "Good deeds you can do" board is), in the device's
 * language. ALWAYS a same-origin path; the service worker re-checks it.
 */
export const reminderPath = (kidId: string, locale: string) => `${locale === "es" ? "/es" : ""}/kids/${kidId}`;

/**
 * Lock name for a family's phone list (saving a phone vs. the per-family cap, and vs. deleting a child or the family:
 * both sides take it inside their transaction, so a phone can't be saved for a child being deleted at that moment).
 */
export const pushDevicesLock = (familyId: string) => `push-devices:${familyId}`;
