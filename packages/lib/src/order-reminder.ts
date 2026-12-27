/** When is the "gifts to order" list due? PURE (docs/plans/monthly-order.md; owner 2026-12-26: shop at the close of every month). */
import { calendarDateIn, isoDay, payUpPeriod, startOfDayInZone } from "./season.ts";
import { DAY_MS } from "./time.ts";

/** A run that failed is caught up on the next days, this many days at most. */
export const ORDER_REMINDER_DAYS = 7;

/** From this day of the month the prices of the gifts on the order list are read again (owner 2026-12-26). */
export const ORDER_CHECK_FROM_DAY = 21;

/**
 * Is it time to check the prices of the gifts we are about to buy? Returns the moment the window opened (a gift checked
 * since then is done), or null. The last days of every month, plus the pay-up days before the final December order.
 * Not later in December: that final order bought everything, and nothing new can be funded until January 1.
 */
export function orderCheckSince(now: Date, dates: { freeze: string }): Date | null {
  const { opensAt, closesAt } = payUpPeriod(dates);
  if (now >= opensAt && now < closesAt) return opensAt;
  const today = calendarDateIn(now);
  return today.month !== 12 && today.day >= ORDER_CHECK_FROM_DAY ? startOfDayInZone(isoDay({ ...today, day: ORDER_CHECK_FROM_DAY })) : null;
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
