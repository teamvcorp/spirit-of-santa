"use server";
/**
 * Snap a Gift S6 admin Elf Shop actions (/shop). Each: requireRole admin (a Server Action is a public POST endpoint, so
 * the page's own check is NOT enough) → Zod / shape checks → @repo/families/elf-shop (which re-checks everything:
 * schema again, season, compare-and-set, audit) → refresh().
 *
 * Money: the admin types DOLLARS; parseDollarsToCents turns them into whole cents without float maths. The SERVER
 * computes the price ((retail + tax/shipping) + 10%). The AI's page price is only ever a hint.
 */
import { randomUUID } from "node:crypto";
import { refresh } from "next/cache";
import { z } from "zod";
import { requireRole } from "@repo/auth";
import { addToShop, findForShop, repriceFavorite, setFavoriteShared } from "@repo/families/elf-shop";
import { parseDollarsToCents } from "@repo/lib/format";
import { copyElfShopCatalog } from "@repo/stores/catalog-rollover";
import { formString } from "@repo/lib/form";
import { OBJECT_ID_RE } from "@repo/lib/ids";
import type { FindCandidate } from "@repo/lib/photo-gifts";
import { authOptions } from "@/auth";

const idSchema = z.string().regex(OBJECT_ID_RE);
const IMAGE_DETAIL = /^[a-z_]{1,30}$/;

export type ShopFindState = { status: "idle" | "done" | "error"; candidates?: FindCandidate[]; error?: "invalid" | "limit" | "busy" | "refused"; query?: string; nonce?: string };

export async function shopFindAction(_prev: ShopFindState, fd: FormData): Promise<ShopFindState> {
  const admin = await requireRole(authOptions, "admin");
  const query = formString(fd, "query").trim().slice(0, 80);
  const r = await findForShop(admin.id, query);
  return r.ok ? { status: "done", candidates: r.candidates, query, nonce: randomUUID() } : { status: "error", error: r.error, query, nonce: randomUUID() };
}

/** What the admin typed, echoed back on an error (React 19 resets a form after its action). */
export type AddShopValues = {
  retailer: string;
  productUrl: string;
  title: string;
  titleEs: string;
  listPrice: string;
  taxShip: string;
  imageUrl: string;
  ageGrade: string;
  notBlocked: boolean;
  inStock: boolean;
  recallCheckedOn: string;
};
export type AddShopState = {
  status: "idle" | "done" | "error";
  error?: "invalid" | "recallCheck" | "noHouseStore" | "image" | "exists";
  detail?: string;
  values?: AddShopValues;
  priceCents?: number;
  nonce?: string;
};

export async function addToShopAction(_prev: AddShopState, fd: FormData): Promise<AddShopState> {
  const admin = await requireRole(authOptions, "admin");
  const values: AddShopValues = {
    retailer: formString(fd, "retailer").slice(0, 40),
    productUrl: formString(fd, "productUrl").trim().slice(0, 600),
    title: formString(fd, "title").trim().slice(0, 200),
    titleEs: formString(fd, "titleEs").trim().slice(0, 200),
    listPrice: formString(fd, "listPrice").trim().slice(0, 20),
    taxShip: formString(fd, "taxShip").trim().slice(0, 20),
    imageUrl: formString(fd, "imageUrl").trim().slice(0, 1200),
    ageGrade: formString(fd, "ageGrade").slice(0, 20),
    notBlocked: formString(fd, "notBlocked") === "yes",
    inStock: formString(fd, "inStock") === "yes",
    recallCheckedOn: formString(fd, "recallCheckedOn").trim().slice(0, 10),
  };
  const err = (error: NonNullable<AddShopState["error"]>, detail?: string): AddShopState => ({ status: "error", error, values, nonce: randomUUID(), ...(detail ? { detail } : {}) });
  const list = parseDollarsToCents(values.listPrice);
  const taxShip = values.taxShip === "" ? 0 : parseDollarsToCents(values.taxShip);
  if (list === null || taxShip === null) return err("invalid");
  // The service runs the Zod schema (addToShopSchema): retailer enum, link + picture on that retailer, age enum,
  // the ticks (an unticked box arrives as false → refused), whole cents, typo guard.
  const r = await addToShop(admin.id, {
    retailer: values.retailer,
    productUrl: values.productUrl,
    title: values.title,
    titleEs: values.titleEs,
    listPriceCents: list,
    taxShipCents: taxShip,
    imageUrl: values.imageUrl,
    ageGrade: values.ageGrade,
    notBlocked: values.notBlocked,
    inStock: values.inStock,
    recallCheckedOn: values.recallCheckedOn,
  });
  if (!r.ok) return err(r.error, r.detail && IMAGE_DETAIL.test(r.detail) ? r.detail : undefined);
  refresh();
  return { status: "done", priceCents: r.priceCents, nonce: randomUUID() };
}

export type CarryOverState = { status: "idle" | "done" | "partly" | "error"; copied?: number; skipped?: number; nonce?: string };

/**
 * "Copy last season's Elf Shop items now" (review 2026-12-22): the automatic copy only runs Jan 1 – Mar 31, so a missed
 * window would leave the shop empty for the year. Admin only. The form sends NO values (nothing to validate, so the
 * usual (previous state, form data) arguments are not even declared): the
 * service decides everything, is idempotent (same function as the daily job: pressing twice copies nothing twice) and
 * writes the audit row with this admin as the actor. A thrown error (bad data) is shown as "error": nothing is marked
 * done then, and what was copied stays copied.
 */
export async function carryOverAction(): Promise<CarryOverState> {
  const admin = await requireRole(authOptions, "admin");
  try {
    const r = await copyElfShopCatalog(new Date(), { manual: { adminId: admin.id } });
    refresh();
    if (r.status !== "done") return { status: r.status === "alreadyDone" ? "done" : "error", copied: 0, skipped: 0, nonce: randomUUID() };
    return { status: r.finished ? "done" : "partly", copied: r.copied, skipped: r.skipped, nonce: randomUUID() };
  } catch (e) {
    console.error("[shop] carry-over failed:", e instanceof Error ? e.name : "unknown");
    return { status: "error", nonce: randomUUID() };
  }
}

export type ShopRowState = { status: "idle" | "done" | "error"; error?: "notFound" | "changed" | "needsReprice" | "invalid" | "recallCheck"; nonce?: string };

const shareSchema = z.object({ id: idSchema, on: z.enum(["yes", "no"]), seen: z.enum(["active", "hidden", "archived"]) });

export async function shareAction(_prev: ShopRowState, fd: FormData): Promise<ShopRowState> {
  const admin = await requireRole(authOptions, "admin");
  const p = shareSchema.safeParse({ id: formString(fd, "id"), on: formString(fd, "on"), seen: formString(fd, "seen") });
  if (!p.success) return { status: "error", error: "invalid", nonce: randomUUID() };
  const r = await setFavoriteShared(admin.id, p.data.id, p.data.on === "yes", p.data.seen);
  if (!r.ok) return { status: "error", error: r.error, nonce: randomUUID() };
  refresh();
  return { status: "done", nonce: randomUUID() };
}

export async function repriceAction(_prev: ShopRowState, fd: FormData): Promise<ShopRowState> {
  const admin = await requireRole(authOptions, "admin");
  const id = idSchema.safeParse(formString(fd, "id"));
  const seen = z.coerce.number().int().min(1).safeParse(formString(fd, "seenPriceCents"));
  const list = parseDollarsToCents(formString(fd, "listPrice").trim().slice(0, 20));
  const taxShipRaw = formString(fd, "taxShip").trim().slice(0, 20);
  const taxShip = taxShipRaw === "" ? 0 : parseDollarsToCents(taxShipRaw);
  if (!id.success || !seen.success || list === null || taxShip === null) return { status: "error", error: "invalid", nonce: randomUUID() };
  const r = await repriceFavorite(admin.id, id.data, {
    listPriceCents: list,
    taxShipCents: taxShip,
    seenPriceCents: seen.data,
    inStock: formString(fd, "inStock") === "yes",
    recallCheckedOn: formString(fd, "recallCheckedOn").trim().slice(0, 10),
  });
  if (!r.ok) return { status: "error", error: r.error, nonce: randomUUID() };
  refresh();
  return { status: "done", nonce: randomUUID() };
}
