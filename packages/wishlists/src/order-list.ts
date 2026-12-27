/**
 * The monthly order (docs/plans/monthly-order.md). SERVER-ONLY.
 *  - orderList:         what Spirit of Santa must buy now, grouped by store and product (admin Fulfilment + the email).
 *  - sendOrderReminder: the daily money job emails that list to every admin when a period closes.
 * Products and amounts only: never a child, a family or an address.
 */
import "server-only";
import { connectDb, Item, PlatformSettings, trusted, User, WishListItem } from "@repo/db";
import { sendEmail } from "@repo/email";
import { localizePath } from "@repo/i18n/paths";
import { formatCents, formatLongDate } from "@repo/lib/format";
import { pricePartCents } from "@repo/lib/gift-cost";
import { DEFAULT_LOCALE, isLocale } from "@repo/lib/locales";
import { ORDER_PRICE_FRESH_DAYS, orderPeriod } from "@repo/lib/order-reminder";
import { retailerName, UNREADABLE_RETAILERS } from "@repo/lib/photo-gifts";
import { startOfDayInZone } from "@repo/lib/season";
import { DAY_MS } from "@repo/lib/time";
import { platformStoreIds } from "@repo/stores/house-store";
import { getSeasonState } from "@repo/stores/season";
import { adminAppOrigin } from "@repo/stores/urls";

/**
 * Gifts we must buy: Elf Shop gifts whose Christmas Magic is spent (locked) and that nobody bought yet. ONE filter for the
 * admin's "To buy online" list, the order list and the "bought late" count. A deleted family's gift is never bought.
 */
export const toBuyFilter = (house: Awaited<ReturnType<typeof platformStoreIds>>) => ({ storeId: trusted({ $in: house }), status: "locked" as const, needsSubstitute: trusted({ $ne: true }), familyDeletedAt: null });

export type OrderProduct = { name: string; quantity: number; /** what the families funded for these (no wrapping fee) */ cents: number; /** we don't know this week's price: a person looks before buying */ look: boolean };
export type OrderList = { gifts: number; cents: number; /** products marked `look` */ looks: number; stores: { store: string; gifts: number; cents: number; products: OrderProduct[] }[] };

type OrderItem = { _id: unknown; name: string; retailer?: string; productKey?: string; offers?: { retailer: string }[]; soft?: { checkedAt?: Date | null; flagReason?: string | null } | null };

/**
 * Did the weekly check read this gift's price? No for: a store that blocks our reader (always), a gift waiting for the
 * admin on /shop, and a price older than a week (the check has not reached it, e.g. a very long list).
 */
function priceKnown(i: OrderItem | undefined, now: Date): boolean {
  if (!i || i.soft?.flagReason || !i.soft?.checkedAt) return false;
  if ([i.retailer, ...(i.offers ?? []).map((o) => o.retailer)].some((r) => (UNREADABLE_RETAILERS as readonly (string | undefined)[]).includes(r))) return false;
  return now.getTime() - new Date(i.soft.checkedAt).getTime() <= ORDER_PRICE_FRESH_DAYS * DAY_MS;
}

export async function orderList(now = new Date()): Promise<OrderList> {
  await connectDb();
  const house = await platformStoreIds();
  const wishes = await WishListItem.find(toBuyFilter(house)).select("itemId priceCents costCentipoints wrapCents").lean<{ itemId: unknown; priceCents?: number; costCentipoints?: number; wrapCents?: number }[]>();
  const items = await Item.find({ _id: trusted({ $in: [...new Set(wishes.map((w) => String(w.itemId)))] }) }).select("name retailer productKey offers.retailer soft.checkedAt soft.flagReason").lean<OrderItem[]>();
  const itemBy = new Map(items.map((i) => [String(i._id), i]));
  const stores = new Map<string, Map<string, OrderProduct>>();
  for (const w of wishes) {
    const item = itemBy.get(String(w.itemId));
    const store = retailerName(item?.retailer);
    // By PRODUCT, not by item: ten children who snapped the same toy have ten private items, but it is one line to buy.
    const key = item?.productKey ?? String(w.itemId);
    const products = stores.get(store) ?? new Map<string, OrderProduct>();
    const p = products.get(key) ?? { name: item?.name ?? "?", quantity: 0, cents: 0, look: false };
    // Several children's own copies of one toy: one unknown price is enough to say "look".
    p.look ||= !priceKnown(item, now);
    p.quantity += 1;
    p.cents += pricePartCents({ priceCents: w.priceCents, costCentipoints: w.costCentipoints ?? 0, wrapCents: w.wrapCents });
    products.set(key, p);
    stores.set(store, products);
  }
  const rows = [...stores].map(([store, map]) => {
    const products = [...map.values()].sort((a, b) => b.quantity - a.quantity || a.name.localeCompare(b.name));
    return { store, products, gifts: products.reduce((n, p) => n + p.quantity, 0), cents: products.reduce((n, p) => n + p.cents, 0) };
  });
  rows.sort((a, b) => b.gifts - a.gifts || a.store.localeCompare(b.store));
  return { gifts: wishes.length, cents: rows.reduce((n, s) => n + s.cents, 0), looks: rows.reduce((n, s) => n + s.products.filter((p) => p.look).length, 0), stores: rows };
}

/** Longest list in one email; the rest is on the admin page the button opens. */
const EMAIL_PRODUCTS_MAX = 100;

function emailLines(list: OrderList): string {
  let left = EMAIL_PRODUCTS_MAX;
  const blocks: string[] = [];
  for (const s of list.stores) {
    if (left <= 0) break;
    const shown = s.products.slice(0, left);
    left -= shown.length;
    blocks.push([`${s.store || "?"}: ${s.gifts} (${formatCents(s.cents)})`, ...shown.map((p) => `${p.look ? "⚠ " : ""}${p.quantity} × ${p.name} (${formatCents(p.cents)})`), ...(shown.length < s.products.length ? ["…"] : [])].join("\n"));
  }
  return [...blocks, ...(blocks.length < list.stores.length ? ["…"] : [])].join("\n\n");
}

export type OrderReminderResult = "notDue" | "alreadySent" | "waitingForPayUp" | { period: string; gifts: number; sent: number; failed: number };

/**
 * Email the order list once per period. Run it AFTER the job that locks funded gifts, so the list is complete.
 * `payUpSettled` false = the December drop-off has not finished (e.g. waiting for the share-out): the final list waits a day.
 * Marked as sent when at least one admin got it; if nobody did, nothing is marked and the next day tries again.
 */
export async function sendOrderReminder(now = new Date(), { payUpSettled = true }: { payUpSettled?: boolean } = {}): Promise<OrderReminderResult> {
  await connectDb();
  const season = await getSeasonState(now);
  const period = orderPeriod(now, season.dates);
  if (!period) return "notDue";
  if (period.kind === "final" && !payUpSettled) return "waitingForPayUp";
  const done = await PlatformSettings.findOne({ key: "platform" }).select("orderReminder").lean<{ orderReminder?: { period?: string } }>();
  if (done?.orderReminder?.period === period.key) return "alreadySent";
  const list = await orderList(now);
  const result = { period: period.key, gifts: list.gifts, sent: 0, failed: 0 };
  if (list.gifts > 0) {
    const admins = await User.find({ role: "admin", status: "active" }).select("email locale").lean<{ _id: unknown; email: string; locale?: string }[]>();
    if (admins.length === 0) result.failed = 1; // gifts to buy and nobody to tell: loud
    for (const a of admins) {
      const locale = isLocale(a.locale) ? a.locale : DEFAULT_LOCALE;
      const month = period.kind === "month" ? new Intl.DateTimeFormat(locale, { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(period.year, period.month - 1, 1))) : "";
      try {
        await sendEmail({
          to: a.email,
          locale,
          template: "ordersDue",
          values: { link: `${adminAppOrigin()}${localizePath("/fulfilment", locale)}`, kind: period.kind, month, shipBy: formatLongDate(startOfDayInZone(season.shipping.by), locale), count: String(list.gifts), total: formatCents(list.cents), looks: String(list.looks), lines: emailLines(list) },
          idempotencyKey: `orders-due/${period.key}/${String(a._id)}`, // two overlapping runs still send one email
        });
        result.sent += 1;
      } catch (err) {
        result.failed += 1;
        console.error("[orders] order list email failed:", err instanceof Error ? err.name : "unknown");
      }
    }
    if (result.sent === 0) return result;
  }
  await PlatformSettings.updateOne({ key: "platform" }, { $set: { orderReminder: { period: period.key, at: now } }, $setOnInsert: { key: "platform" } }, { upsert: true });
  return result;
}
