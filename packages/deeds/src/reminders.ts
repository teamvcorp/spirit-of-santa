/**
 * Good-deed reminders on the phone: the WHEN (docs/plans/deed-reminders.md, owner 2026-12-21). SERVER-ONLY.
 *  - right away when the parent says Yes to an offer (notifyOfferApproved: parentDecideOffer returns `approvedFor` and the
 *    server action sends it in `after()`, so the parent's Yes never waits for a push service);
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
import { DEED_REMINDER_BUDGET_MS, DEED_REMINDER_FAMILIES_PER_PAGE, PUSH_SEND_TIMEOUT_MS } from "@repo/lib/limits";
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
  | { status: "ran"; families: number; checked: number; due: number; claimed: number; sent: number; removed: number; failed: number; config: number; incomplete: boolean };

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

/** One family that has at least one phone, and the children ticked on its phones. */
type FamilyPhones = { familyId: string; kids: Set<string> };

/**
 * The families that have a phone, one at a time, read with a database CURSOR (teaching note: a cursor streams rows in
 * batches instead of loading them all, so memory stays flat however many phones there are). Sorted by family, so all of
 * a family's phones arrive together. It starts at `start` and wraps around (two passes: from `start` up, then the ones
 * before it), so a different family goes first each run and none is always last when the time budget runs out.
 * Breaking out of the loop closes the cursor (the `finally`).
 */
async function* familiesWithPhones(start: string | null): AsyncGenerator<FamilyPhones> {
  const passes = start === null ? [{}] : [{ familyId: trusted({ $gte: start }) }, { familyId: trusted({ $lt: start }) }];
  for (const filter of passes) {
    const cursor = PushDevice.find(filter).sort({ familyId: 1, createdAt: 1 }).select("familyId kidIds").lean().cursor();
    let cur: FamilyPhones | null = null;
    try {
      for await (const raw of cursor) {
        const d = raw as unknown as { familyId: unknown; kidIds: unknown[] };
        const fid = String(d.familyId);
        if (cur && cur.familyId !== fid) {
          yield cur;
          cur = null;
        }
        cur ??= { familyId: fid, kids: new Set<string>() };
        for (const k of d.kidIds) cur.kids.add(String(k));
      }
      if (cur) yield cur;
    } finally {
      await cursor.close();
    }
  }
}

/**
 * The daily reminder step. Refuses to send outside daytime hours (9 am – 8 pm Central), whatever called it: Vercel runs
 * a Hobby cron "within the scheduled hour", and a manual call could come at any time. Without VAPID keys it does
 * nothing ("off"); keys that are set but broken THROW, so the job fails loudly instead of silently never reminding.
 *
 * Why it starts from the PHONES, not from the offers: only children ticked on a phone can get a reminder. Reading "the
 * first N open offers" could fill every run with offers for children without phones and starve the ones with phones.
 * So: families with phones (cursor, a page of DEED_REMINDER_FAMILIES_PER_PAGE at a time) → their phone children's
 * approved open offers (index {kidIds, status, expiresAt}) → claim and send, family by family, until the time budget;
 * then `incomplete: true` and tomorrow's run carries on (nothing unsent was claimed).
 */
export async function runDeedReminders(now = new Date(), opts: { familiesPerPage?: number; budgetMs?: number; timeoutMs?: number } = {}): Promise<ReminderRunResult> {
  const cfg = vapidFromEnv();
  if (!cfg.ok) {
    if (cfg.reason === "invalid") throw new Error("VAPID keys are set but invalid");
    return { status: "off" };
  }
  if (!isReminderDaytime(now)) return { status: "night" };
  await connectDb();
  const started = Date.now();
  const budget = opts.budgetMs ?? DEED_REMINDER_BUDGET_MS;
  const outOfTime = () => Date.now() - started > budget;
  const pageSize = Math.max(1, opts.familiesPerPage ?? DEED_REMINDER_FAMILIES_PER_PAGE);
  const out = { status: "ran" as const, families: 0, checked: 0, due: 0, claimed: 0, sent: 0, removed: 0, failed: 0, config: 0, incomplete: false };

  /** One page of families. false = the time budget ran out before this page was finished. */
  async function runPage(page: FamilyPhones[]): Promise<boolean> {
    if (outOfTime()) return false;
    const phoneKids = new Map(page.map((f) => [f.familyId, f.kids]));
    const kidIds = page.flatMap((f) => [...f.kids]);
    // Only the reminder fields: never the deed, the place or the requester. The familyId filter is a second lock: a
    // child's offers always carry the child's family, so it changes nothing unless data were ever inconsistent.
    const offers = await DeedOffer.find({
      kidIds: trusted({ $in: kidIds }),
      status: "approved",
      expiresAt: trusted({ $gt: now }),
      familyId: trusted({ $in: [...phoneKids.keys()] }),
    })
      .sort({ expiresAt: 1, _id: 1 }) // soonest to expire first: a "last day" reminder is the one that can't wait
      .select("familyId kidIds decidedAt expiresAt remindersSent lastReminderAt expiryReminderAt")
      .lean<OfferDoc[]>();
    out.checked += offers.length;

    const byFamily = new Map<string, Due[]>();
    for (const offer of offers) {
      if (!(offer.decidedAt instanceof Date)) continue; // approved rows always have it; never guess a start day
      const kind = dueReminder({ decidedAt: offer.decidedAt, expiresAt: offer.expiresAt, remindersSent: offer.remindersSent, lastReminderAt: offer.lastReminderAt, expiryReminderAt: offer.expiryReminderAt }, now);
      if (!kind) continue;
      const fid = String(offer.familyId);
      // Only the offer's children that ARE on a phone. (An offer is only found here if at least one is.)
      const kids = offer.kidIds.map(String).filter((k) => phoneKids.get(fid)?.has(k));
      if (kids.length === 0) continue;
      out.due += 1;
      byFamily.set(fid, [...(byFamily.get(fid) ?? []), { offer, kind, kidIds: kids }]);
    }

    // Family by family: claim its due offers, then send ONE notification per child (a child with three offers due
    // today gets one reminder, not three; "last day" wins over a regular one). A family is always whole inside one
    // page (the cursor is sorted by family), so a child is never reminded twice in one run.
    for (const [fid, list] of byFamily) {
      if (outOfTime()) return false; // nothing claimed for this family yet: tomorrow's run picks it up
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
          out.config += c.config;
        }
      }
    }
    return true;
  }

  // A random family to start from ($sample reads one random phone row), so the order rotates from run to run.
  const [pick] = await PushDevice.aggregate<{ familyId: unknown }>([{ $sample: { size: 1 } }, { $project: { _id: 0, familyId: 1 } }]);
  if (!pick) return out; // no phones at all: nothing to remind

  let page: FamilyPhones[] = [];
  for await (const fam of familiesWithPhones(String(pick.familyId))) {
    out.families += 1;
    page.push(fam);
    if (page.length < pageSize) continue;
    if (!(await runPage(page))) {
      out.incomplete = true;
      break; // leaves the loop, which closes the cursor
    }
    page = [];
  }
  if (!out.incomplete && page.length > 0 && !(await runPage(page))) out.incomplete = true;
  // Loud on purpose: a count here means the push service refused OUR request (VAPID keys, code), for every phone.
  if (out.config > 0) console.error("[push] reminder run: some sends refused for a configuration reason; check the VAPID keys", out.config);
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
