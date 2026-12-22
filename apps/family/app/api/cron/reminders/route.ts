/**
 * GET /api/cron/reminders: the DAILY GOOD-DEED REMINDER JOB (docs/plans/deed-reminders.md, owner 2026-12-21).
 * Vercel Cron calls it at 22:00 UTC (apps/family/vercel.json) = 4 pm Central in winter, 5 pm in summer: after school,
 * before dinner. On the Hobby plan Vercel may run it any time "within the scheduled UTC hour", and anyone could try to
 * call it, so:
 *  - only Vercel Cron's `Authorization: Bearer <CRON_SECRET>` gets in (lib/cron-auth.ts, constant-time), else 401;
 *  - runDeedReminders itself refuses to send outside 9 am – 8 pm Central ("night"), whoever calls it;
 *  - without the VAPID keys it does nothing ("off"); keys that are set but broken fail the job (500) so it's noticed.
 * The response holds counts only: never a child, a family, a phone or a deed.
 */
import { runDeedReminders } from "@repo/deeds/reminders";
import { cronAuthorized } from "@/lib/cron-auth";

/** One minute of sending (DEED_REMINDER_BUDGET_MS) plus the reads; leftovers wait for tomorrow. */
export const maxDuration = 120;

export async function GET(request: Request): Promise<Response> {
  if (!cronAuthorized(request)) return new Response("Unauthorized", { status: 401 });
  try {
    const result = await runDeedReminders();
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    // Error TYPE only in production (messages can hold connection details); the stack in development.
    const dev = process.env.NODE_ENV !== "production";
    console.error("[cron] reminders failed:", e instanceof Error ? (dev ? e.stack : e.name) : "unknown");
    return Response.json({ status: "failed" }, { status: 500, headers: { "Cache-Control": "no-store" } });
  }
}
