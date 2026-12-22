/**
 * Good-deed reminders on the phone: the WHEN (docs/plans/deed-reminders.md, owner 2026-12-21). SERVER-ONLY.
 *  - right away when the parent says Yes to an offer (notifyOfferApproved, called by parentDecideOffer after its commit);
 *  - then the daily job (runDeedReminders, /api/cron/reminders at ~4 pm Central): every DEED_REMINDER_EVERY_DAYS days,
 *    at most DEED_REMINDERS_MAX times, plus one on the offer's last day. The calendar rule itself is the pure, unit-tested
 *    dueReminder() in @repo/lib/reminders.
 * The phones, the words and the delivery live in push-devices.ts; nothing here ever reads the deed, the place or who
 * asked: only which children an approved offer is for.
 *
 * Teaching note: "claim, then send". Before a reminder goes out, the job moves the offer's reminder fields forward with
 * a compare-and-set (the update only matches if the fields still hold what we read). If two runs overlap (a retry, a
 * manual call), only one claim matches, so a child never gets the same reminder twice. The price: if the server dies
 * between the claim and the send, that ONE reminder is skipped. For a reminder, missing one beats sending two.
 */
import "server-only";
import { connectDb, DeedOffer, PushDevice, trusted } from "@repo/db";
import { DEED_REMINDER_BUDGET_MS, DEED_REMINDER_OFFERS_PER_RUN, PUSH_SEND_TIMEOUT_MS } from "@repo/lib/limits";
import { dueReminder, isReminderDaytime } from "@repo/lib/reminders";
import { vapidFromEnv } from "@repo/push";
import { notifyKids, type DeliveryCounts } from "./push-devices.ts";

/**
 * Right after a parent's Yes (after the commit): notify the offer's children on their ticked phones. Best-effort: it
 * never throws (the Yes is already saved; a push service being down must not turn it into an error) and logs the error
 * TYPE only. Sent at once, day or night: the parent is awake and just tapped Yes (owner: "right away").
 */
export async function notifyOfferApproved(familyId: string, kidIds: string[]): Promise<DeliveryCounts | null> {
  try {
    return await notifyKids(familyId, kidIds, "approved", { timeoutMs: PUSH_SEND_TIMEOUT_MS });
  } catch (e) {
    console.error("[push] approval notification failed:", e instanceof Error ? e.name : "unknown");
    return null;
  }
}

export type ReminderRunResult =
  | { status: "off" }
  | { status: "night" }
  | { status: "ran"; checked: number; due: number; claimed: number; sent: number; removed: number; failed: number; incomplete: boolean };

type OfferDoc = {
  _id: unknown;
  familyId: unknown;
  kidIds: unknown[];
  decidedAt?: Date | null;
  expiresAt: Date;
  remindersSent?: number | null;
  lastReminderAt?: Date | null;
  expiryReminderAt?: Date | null;
};

type Due = { offer: OfferDoc; kind: "regular" | "lastDay"; kidIds: string[] };

/**
 * The daily reminder step. Refuses to send outside daytime hours (9 am – 8 pm Central), whatever called it: Vercel runs
 * a Hobby cron "within the scheduled hour", and a manual call could come at any time. Without VAPID keys it does
 * nothing ("off"); keys that are set but broken THROW, so the job fails loudly instead of silently never reminding.
 */
export async function runDeedReminders(now = new Date(), opts: { limit?: number; budgetMs?: number; timeoutMs?: number } = {}): Promise<ReminderRunResult> {
  const cfg = vapidFromEnv();
  if (!cfg.ok) {
    if (cfg.reason === "invalid") throw new Error("VAPID keys are set but invalid");
    return { status: "off" };
  }
  if (!isReminderDaytime(now)) return { status: "night" };
  await connectDb();
  const started = Date.now();
  const budget = opts.budgetMs ?? DEED_REMINDER_BUDGET_MS;
  const out = { status: "ran" as const, checked: 0, due: 0, claimed: 0, sent: 0, removed: 0, failed: 0, incomplete: false };

  // Open approved offers, soonest to expire first (a "last day" reminder is the one that can't wait). Index
  // {status, expiresAt}. Only the reminder fields: never the deed, the place or the requester.
  const offers = await DeedOffer.find({ status: "approved", expiresAt: trusted({ $gt: now }) })
    .sort({ expiresAt: 1, _id: 1 })
    .limit(opts.limit ?? DEED_REMINDER_OFFERS_PER_RUN)
    .select("familyId kidIds decidedAt expiresAt remindersSent lastReminderAt expiryReminderAt")
    .lean<OfferDoc[]>();
  out.checked = offers.length;

  const due: Due[] = [];
  for (const offer of offers) {
    if (!(offer.decidedAt instanceof Date)) continue; // approved rows always have it; never guess a start day
    const kind = dueReminder({ decidedAt: offer.decidedAt, expiresAt: offer.expiresAt, remindersSent: offer.remindersSent, lastReminderAt: offer.lastReminderAt, expiryReminderAt: offer.expiryReminderAt }, now);
    if (kind) due.push({ offer, kind, kidIds: offer.kidIds.map(String) });
  }
  out.due = due.length;
  if (due.length === 0) return out;

  // Which children have at least one phone? An offer whose children have none is left UNCLAIMED: if the parent turns
  // reminders on later, its next reminder still comes.
  const famIds = [...new Set(due.map((d) => String(d.offer.familyId)))];
  const devices = await PushDevice.find({ familyId: trusted({ $in: famIds }) }).select("familyId kidIds").lean<{ familyId: unknown; kidIds: unknown[] }[]>();
  const covered = new Map<string, Set<string>>();
  for (const d of devices) {
    const set = covered.get(String(d.familyId)) ?? new Set<string>();
    for (const k of d.kidIds) set.add(String(k));
    covered.set(String(d.familyId), set);
  }

  // Family by family: claim its due offers, then send ONE notification per child (a child with three offers due
  // today gets one reminder, not three; "last day" wins over a regular one).
  const byFamily = new Map<string, Due[]>();
  for (const d of due) {
    const fid = String(d.offer.familyId);
    const kids = d.kidIds.filter((k) => covered.get(fid)?.has(k));
    if (kids.length === 0) continue;
    byFamily.set(fid, [...(byFamily.get(fid) ?? []), { ...d, kidIds: kids }]);
  }
  for (const [fid, list] of byFamily) {
    if (Date.now() - started > budget) {
      out.incomplete = true; // tomorrow's run picks the rest up (nothing was claimed for them)
      break;
    }
    const kindByKid = new Map<string, "regular" | "lastDay">();
    for (const d of list) {
      if (!(await claim(d.offer, d.kind, now))) continue;
      out.claimed += 1;
      for (const k of d.kidIds) if (kindByKid.get(k) !== "lastDay") kindByKid.set(k, d.kind);
    }
    const lastDayKids = [...kindByKid].filter(([, k]) => k === "lastDay").map(([id]) => id);
    const regularKids = [...kindByKid].filter(([, k]) => k === "regular").map(([id]) => id);
    for (const [kids, kind] of [[lastDayKids, "lastDay"], [regularKids, "reminder"]] as const) {
      if (kids.length === 0) continue;
      const c = await notifyKids(fid, kids, kind, { now, timeoutMs: opts.timeoutMs ?? PUSH_SEND_TIMEOUT_MS });
      if (c) {
        out.sent += c.sent;
        out.removed += c.removed;
        out.failed += c.failed;
      }
    }
  }
  return out;
}

/**
 * Compare-and-set: move the offer's reminder fields forward ONLY if they still hold what we read (and it is still an
 * approved, unexpired offer). true = this run owns the reminder; false = someone else sent it, or the offer changed.
 */
async function claim(offer: OfferDoc, kind: "regular" | "lastDay", now: Date): Promise<boolean> {
  const filter = {
    _id: String(offer._id),
    status: "approved" as const,
    expiresAt: trusted({ $gt: now }),
    // `null` matches a missing field too (Mongo), so "none sent yet" compares correctly.
    remindersSent: offer.remindersSent ?? null,
    lastReminderAt: offer.lastReminderAt ?? null,
    expiryReminderAt: offer.expiryReminderAt ?? null,
  };
  const set = kind === "lastDay" ? { expiryReminderAt: now } : { lastReminderAt: now, remindersSent: (offer.remindersSent ?? 0) + 1 };
  const r = await DeedOffer.updateOne(filter, { $set: set }, { runValidators: true });
  return r.modifiedCount === 1;
}
