// No-database tests for the good-deed reminder rules (src/reminders.ts): daytime hours, the "every 2 days, at most 3,
// plus the last day" calendar, and the phone input checks. Plan: docs/plans/deed-reminders.md.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEED_REMINDERS_MAX } from "../src/limits.ts";
import { centralHour, dueReminder, isReminderDaytime, pushDeviceInputSchema, reminderDay, reminderPath, type ReminderState } from "../src/reminders.ts";

/** A Central WINTER clock time (UTC-6). January dates only below, so daylight saving never shifts them. */
const ct = (day: string, hh: number, mm = 0) => new Date(`${day}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00-06:00`);

test("daytime: 9 am – 8 pm Central only, winter and summer", () => {
  assert.equal(centralHour(new Date("2026-12-21T22:00:00Z")), 16); // the cron time, CST
  assert.equal(centralHour(new Date("2026-07-01T22:00:00Z")), 17); // the cron time, CDT
  assert.equal(isReminderDaytime(new Date("2026-12-21T22:00:00Z")), true);
  assert.equal(isReminderDaytime(new Date("2026-07-01T22:59:00Z")), true);
  assert.equal(isReminderDaytime(ct("2026-01-07", 9)), true);
  assert.equal(isReminderDaytime(ct("2026-01-07", 8, 59)), false);
  assert.equal(isReminderDaytime(ct("2026-01-07", 19, 59)), true);
  assert.equal(isReminderDaytime(ct("2026-01-07", 20)), false);
  assert.equal(isReminderDaytime(ct("2026-01-07", 3)), false);
});

test("schedule: approval day nothing, then every 2 days at most 3, then the last day once", () => {
  const base: ReminderState = { decidedAt: ct("2026-01-05", 19), expiresAt: ct("2026-01-20", 0) };
  assert.equal(dueReminder(base, ct("2026-01-05", 21)), null, "same day as the approval: the approval push was the one");
  assert.equal(dueReminder(base, ct("2026-01-06", 16)), null, "1 day later");
  assert.equal(dueReminder(base, ct("2026-01-07", 16)), "regular", "2 days later");
  const one = { ...base, remindersSent: 1, lastReminderAt: ct("2026-01-07", 16) };
  assert.equal(dueReminder(one, ct("2026-01-07", 18)), null, "never twice the same day");
  assert.equal(dueReminder(one, ct("2026-01-08", 16)), null);
  assert.equal(dueReminder(one, ct("2026-01-09", 16)), "regular");
  assert.equal(dueReminder(one, ct("2026-01-12", 16)), "regular", "a missed day still sends (late, once)");
  const two = { ...base, remindersSent: 2, lastReminderAt: ct("2026-01-09", 16) };
  assert.equal(dueReminder(two, ct("2026-01-11", 16)), "regular");
  const three = { ...base, remindersSent: DEED_REMINDERS_MAX, lastReminderAt: ct("2026-01-11", 16) };
  assert.equal(dueReminder(three, ct("2026-01-13", 16)), null, "at most 3");
  assert.equal(dueReminder(three, ct("2026-01-18", 16)), null);
  assert.equal(dueReminder(three, ct("2026-01-19", 16)), "lastDay", "the last day comes on top of the 3");
  assert.equal(dueReminder({ ...three, expiryReminderAt: ct("2026-01-19", 16) }, ct("2026-01-19", 18)), null, "last day once");
  assert.equal(dueReminder(three, ct("2026-01-20", 0)), null, "expired");
  assert.equal(dueReminder(three, ct("2026-01-25", 16)), null);
});

test("schedule edges: last day wins over a regular one; an approval ON the last day sends nothing more", () => {
  const exp = ct("2026-01-20", 0);
  assert.equal(dueReminder({ decidedAt: ct("2026-01-10", 9), expiresAt: exp, remindersSent: 1, lastReminderAt: ct("2026-01-17", 16) }, ct("2026-01-19", 16)), "lastDay");
  assert.equal(dueReminder({ decidedAt: ct("2026-01-19", 10), expiresAt: exp }, ct("2026-01-19", 16)), null);
  assert.equal(dueReminder({ decidedAt: ct("2026-01-18", 10), expiresAt: exp }, ct("2026-01-19", 16)), "lastDay", "approved the day before the last day");
  // A reminder sent on the last day (as the regular one) is not followed by a second one that day.
  assert.equal(dueReminder({ decidedAt: ct("2026-01-10", 9), expiresAt: exp, remindersSent: 1, lastReminderAt: ct("2026-01-19", 10) }, ct("2026-01-19", 16)), null);
});

test("path + day: a same-origin path in the phone's language; the Central calendar day", () => {
  const kid = "6b29e09245da2dc7d7506438";
  assert.equal(reminderDay(new Date("2026-12-22T05:59:00Z")), "2026-12-21"); // 11:59 pm Central
  assert.equal(reminderDay(new Date("2026-12-22T06:00:00Z")), "2026-12-22");
  assert.equal(reminderPath(kid, "en"), `/kids/${kid}`);
  assert.equal(reminderPath(kid, "es"), `/es/kids/${kid}`);
});

test("phone input: strict shape, padded keys accepted and stored unpadded, kid ids lowercased + deduped", () => {
  const p256dh = "B" + "A".repeat(86);
  const auth = "Q".repeat(22);
  const kid = "6B29E09245DA2DC7D7506438";
  const ok = pushDeviceInputSchema.safeParse({ endpoint: "https://fcm.googleapis.com/fcm/send/x", keys: { p256dh: p256dh + "=", auth: auth + "==" }, kidIds: [kid, kid.toLowerCase()], kind: "android", locale: "es" });
  assert.equal(ok.success, true);
  assert.equal(ok.data?.keys.p256dh, p256dh);
  assert.equal(ok.data?.keys.auth, auth);
  assert.deepEqual(ok.data?.kidIds, [kid.toLowerCase()]);
  const good = { endpoint: "https://fcm.googleapis.com/fcm/send/x", keys: { p256dh, auth }, kidIds: [kid], kind: "iphone", locale: "en" };
  for (const bad of [
    { ...good, extra: 1 },
    { ...good, kidIds: [] },
    { ...good, kidIds: ["not-an-id"] },
    { ...good, kind: "toaster" },
    { ...good, locale: "fr" },
    { ...good, endpoint: "https://fcm.googleapis.com/" + "x".repeat(1024) },
    { ...good, keys: { p256dh: p256dh.slice(1), auth } },
    { ...good, keys: { p256dh, auth: auth + "!" } },
    { ...good, keys: { p256dh, auth, extra: "x" } },
  ]) {
    assert.equal(pushDeviceInputSchema.safeParse(bad).success, false, JSON.stringify(bad).slice(0, 80));
  }
});
