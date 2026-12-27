/** When is the "gifts to order" list due? PURE (docs/plans/monthly-order.md; owner 2026-12-26: shop at the close of every month). */
import { calendarDateIn, payUpPeriod } from "./season.ts";
import { DAY_MS } from "./time.ts";

/** A run that failed is caught up on the next days, this many days at most. */
export const ORDER_REMINDER_DAYS = 7;

/** The price of every gift on the order list is read again about once a week (owner 2026-12-26). */
export const ORDER_CHECK_EVERY_DAYS = 7;
/** On the order list a price checked longer ago than this is marked "check price" (a week, plus a day for a missed run). */
export const ORDER_PRICE_FRESH_DAYS = ORDER_CHECK_EVERY_DAYS + 1;

/**
 * The weekly price check of the gifts we are about to buy: a price last read BEFORE the returned moment is due. Half a
 * day of slack, so a nightly run doesn't slip to every eighth day. null = no checks: after the final December order
 * everything is bought, and nothing new can be funded until January 1.
 */
export function orderCheckSince(now: Date, dates: { freeze: string }): Date | null {
  if (calendarDateIn(now).month === 12 && now >= payUpPeriod(dates).closesAt) return null;
  return new Date(now.getTime() - (ORDER_CHECK_EVERY_DAYS - 0.5) * DAY_MS);
}

/** `key` is stored once the list was sent, so each period is sent once. */
export type OrderPeriod = { kind: "month"; key: string; year: number; /** 1–12 */ month: number } | { kind: "final"; key: string };

/**
 * - "final": pay-up just ended. FIRST, because these gifts must ship within days.
 * - "month": the first days of a month, for the month before (Central time).
 */
export function orderPeriod(now: Date, dates: { freeze: string }): OrderPeriod | null {
  const { closesAt } = payUpPeriod(dates);
  const since = now.getTime() - closesAt.getTime();
  if (since >= 0 && since < ORDER_REMINDER_DAYS * DAY_MS) return { kind: "final", key: `${dates.freeze.slice(0, 4)}-final` };
  const today = calendarDateIn(now);
  if (today.day > ORDER_REMINDER_DAYS) return null;
  const [year, month] = today.month === 1 ? [today.year - 1, 12] : [today.year, today.month - 1];
  return { kind: "month", key: `${year}-${String(month).padStart(2, "0")}`, year, month };
}
