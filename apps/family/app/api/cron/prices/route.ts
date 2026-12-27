/**
 * GET /api/cron/prices: the NIGHTLY ORDER-PRICE JOB (owner 2026-12-26, docs/plans/shop-pages.md). Vercel Cron calls it at 01:00,
 * 03:00 and 05:00 UTC (apps/family/vercel.json), always before the money job at 08:00 that emails the order list on the 1st.
 * It reads the store page of gifts we are about to buy, each about once a week. Its own job, so a long list of toys can
 * never take time from the money steps. Paid AI page reads: at most SOFT_PRICE_LOOKUPS_PER_RUN per run.
 *  - only Vercel Cron's `Authorization: Bearer <CRON_SECRET>` gets in (lib/cron-auth.ts, constant-time), else 401;
 *  - two overlapping runs never pay twice for one gift (a short claim on the item).
 * The response holds counts only: never a gift, a child or a family.
 */
import { runPriceChecks } from "@repo/families/soft-price";
import { ORDER_CHECK_BUDGET_MS, ORDER_CHECK_PARALLEL } from "@repo/lib/limits";
import { cronAuthorized } from "@/lib/cron-auth";

export const maxDuration = 300;

export async function GET(request: Request): Promise<Response> {
  if (!cronAuthorized(request)) return new Response("Unauthorized", { status: 401 });
  try {
    const result = await runPriceChecks(new Date(), { only: "order", parallel: ORDER_CHECK_PARALLEL, timeBudgetMs: ORDER_CHECK_BUDGET_MS });
    // The AI account refusing (no credit, a bad key, too busy) or an error on our side would otherwise go unnoticed: fail loudly.
    const refused = result.errors > 0 || (result.aiBusy > 0 && result.checked === 0);
    console[refused ? "error" : "info"]("[cron] prices", JSON.stringify(result));
    return Response.json(result, { status: refused ? 500 : 200, headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    // Error TYPE only in production (messages can hold connection details); the stack in development.
    const dev = process.env.NODE_ENV !== "production";
    console.error("[cron] prices failed:", e instanceof Error ? (dev ? e.stack : e.name) : "unknown");
    return Response.json({ status: "failed" }, { status: 500, headers: { "Cache-Control": "no-store" } });
  }
}
