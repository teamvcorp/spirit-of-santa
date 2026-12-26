"use server";
/**
 * Snap a Gift S5 admin queue actions. Each: requireRole admin (a Server Action is a public POST endpoint, so the page's
 * own check is NOT enough) → Zod on every field → @repo/families/photo-gift-admin (which re-checks everything again:
 * kill switch, season, compare-and-set, audit) → refresh().
 *
 * Money: the admin types DOLLARS; parseDollarsToCents turns them into whole cents without float maths. The SERVER
 * computes the price from those cents. ("Buy from this store" fills the price box with the page's price; what counts is
 * the amount the admin saw there and confirmed.)
 */
import { randomUUID } from "node:crypto";
import { refresh } from "next/cache";
import { z } from "zod";
import { requireRole } from "@repo/auth";
import { approvePhotoGift, buyFromStore, findForRequest, rejectPhotoGift, retryPhotoGift, type AddOutcome, type ApproveOutcome, type BarcodeBound, type BarcodeSays } from "@repo/families/photo-gift-admin";
import { parseDollarsToCents } from "@repo/lib/format";
import { formString } from "@repo/lib/form";
import { OBJECT_ID_RE } from "@repo/lib/ids";
import { ADMIN_REJECT_REASONS, type FindCandidate } from "@repo/lib/photo-gifts";
import { authOptions } from "@/auth";

const idSchema = z.string().regex(OBJECT_ID_RE);

export type FindState = { status: "idle" | "done" | "error"; candidates?: FindCandidate[]; barcode?: BarcodeSays; error?: "notFound" | "limit" | "busy" | "refused" | "off"; nonce?: string };

export async function findAction(_prev: FindState, fd: FormData): Promise<FindState> {
  const admin = await requireRole(authOptions, "admin");
  const id = idSchema.safeParse(formString(fd, "id"));
  if (!id.success) return { status: "error", error: "notFound", nonce: randomUUID() };
  const r = await findForRequest(admin.id, id.data);
  refresh(); // the results are saved on the request: the page shows them from there
  return r.ok ? { status: "done", candidates: r.candidates, ...(r.barcode ? { barcode: r.barcode } : {}), nonce: randomUUID() } : { status: "error", error: r.error, ...(r.barcode ? { barcode: r.barcode } : {}), nonce: randomUUID() };
}

/** What the admin typed, echoed back on an error (React 19 resets a form after its action). */
export type ApproveValues = {
  retailer: string;
  productUrl: string;
  title: string;
  titleEs: string;
  listPrice: string;
  taxShip: string;
  imageUrl: string;
  exactMatch: boolean;
  shareFavorite: boolean;
  /** "Save this barcode on the Elf Shop item": only the tick travels; the server reads the number from the request. */
  bindBarcode: boolean;
  /** Plan §7 attestations (S5 review): echoed back on an error so a typo elsewhere doesn't untick them. */
  ageSuitable: boolean;
  notBlocked: boolean;
  recallCheckedOn: string;
};
export type ApproveState = {
  status: "idle" | "done" | "error";
  outcome?: ApproveOutcome;
  /** What happened to the barcode tick (an enum; shown as a note when the form is still on the page). */
  barcodeBound?: BarcodeBound;
  error?: "invalid" | "recallCheck" | "notFound" | "off" | "seasonClosed" | "noHouseStore" | "image" | "changed";
  /** image only: the short reason code (not_allowed, too_large, …), never a server message. */
  detail?: string;
  values?: ApproveValues;
  nonce?: string;
};

const IMAGE_DETAIL = /^[a-z_]{1,30}$/;

export async function approveAction(_prev: ApproveState, fd: FormData): Promise<ApproveState> {
  const admin = await requireRole(authOptions, "admin");
  const values: ApproveValues = {
    retailer: formString(fd, "retailer").slice(0, 40),
    productUrl: formString(fd, "productUrl").trim().slice(0, 600),
    title: formString(fd, "title").trim().slice(0, 200),
    titleEs: formString(fd, "titleEs").trim().slice(0, 200),
    listPrice: formString(fd, "listPrice").trim().slice(0, 20),
    taxShip: formString(fd, "taxShip").trim().slice(0, 20),
    imageUrl: formString(fd, "imageUrl").trim().slice(0, 1200),
    exactMatch: formString(fd, "exactMatch") === "yes",
    shareFavorite: formString(fd, "shareFavorite") === "yes",
    bindBarcode: formString(fd, "bindBarcode") === "yes",
    ageSuitable: formString(fd, "ageSuitable") === "yes",
    notBlocked: formString(fd, "notBlocked") === "yes",
    recallCheckedOn: formString(fd, "recallCheckedOn").trim().slice(0, 10),
  };
  const err = (error: NonNullable<ApproveState["error"]>, detail?: string): ApproveState => ({ status: "error", error, values, nonce: randomUUID(), ...(detail ? { detail } : {}) });
  const id = idSchema.safeParse(formString(fd, "id"));
  if (!id.success) return err("notFound");
  // What the form was rendered for (S5 review): the service refuses it ("changed") if the request moved on since.
  const mode = formString(fd, "mode");
  const seenItemId = formString(fd, "seenItemId");
  const list = parseDollarsToCents(values.listPrice);
  const taxShip = values.taxShip === "" ? 0 : parseDollarsToCents(values.taxShip);
  if (list === null || taxShip === null) return err("invalid");
  // The service runs the SAME Zod schema again (approvePhotoGiftSchema): retailer enum, link on that retailer,
  // picture link on that retailer's picture hosts, whole cents, typo guard on the total.
  const r = await approvePhotoGift(admin.id, id.data, {
    retailer: values.retailer,
    productUrl: values.productUrl,
    title: values.title,
    titleEs: values.titleEs,
    listPriceCents: list,
    taxShipCents: taxShip,
    imageUrl: values.imageUrl,
    exactMatch: values.exactMatch,
    shareFavorite: values.shareFavorite,
    // A boolean and nothing else: no barcode number is ever taken from the browser here.
    bindBarcode: values.bindBarcode,
    mode,
    ...(seenItemId ? { seenItemId } : {}),
    // An unticked box arrives as false → z.literal(true) refuses it ("invalid"): approval needs all three.
    ageSuitable: values.ageSuitable,
    notBlocked: values.notBlocked,
    recallCheckedOn: values.recallCheckedOn,
  });
  if (!r.ok) return err(r.error, r.detail && IMAGE_DETAIL.test(r.detail) ? r.detail : undefined);
  refresh();
  return { status: "done", outcome: r.outcome, barcodeBound: r.barcodeBound, nonce: randomUUID() };
}

/** "Buy from this store": which saved result, the confirmed money and the one tick. Echoed back on an error. */
export type BuyValues = { url: string; listPrice: string; taxShip: string; checked: boolean };
export type BuyState = Pick<ApproveState, "status" | "outcome" | "error" | "nonce"> & { values?: BuyValues };

export async function buyAction(_prev: BuyState, fd: FormData): Promise<BuyState> {
  const admin = await requireRole(authOptions, "admin");
  const values: BuyValues = {
    url: formString(fd, "url").slice(0, 600),
    listPrice: formString(fd, "listPrice").trim().slice(0, 20),
    taxShip: formString(fd, "taxShip").trim().slice(0, 20),
    checked: formString(fd, "checked") === "yes",
  };
  const err = (error: NonNullable<BuyState["error"]>): BuyState => ({ status: "error", error, values, nonce: randomUUID() });
  const id = idSchema.safeParse(formString(fd, "id"));
  if (!id.success) return err("notFound");
  const list = parseDollarsToCents(values.listPrice);
  const taxShip = values.taxShip === "" ? 0 : parseDollarsToCents(values.taxShip);
  if (list === null || taxShip === null) return err("invalid");
  const r = await buyFromStore(admin.id, id.data, { url: values.url, listPriceCents: list, taxShipCents: taxShip, checked: values.checked });
  if (!r.ok) return err(r.error);
  refresh();
  return { status: "done", outcome: r.outcome, nonce: randomUUID() };
}

export type RowState = { status: "idle" | "done" | "error"; outcome?: AddOutcome; error?: "invalid" | "notFound"; nonce?: string };

const rejectSchema = z.object({ id: idSchema, reason: z.enum(ADMIN_REJECT_REASONS) });

export async function rejectAction(_prev: RowState, fd: FormData): Promise<RowState> {
  const admin = await requireRole(authOptions, "admin");
  const parsed = rejectSchema.safeParse({ id: formString(fd, "id"), reason: formString(fd, "reason") });
  if (!parsed.success) return { status: "error", error: "invalid", nonce: randomUUID() };
  const r = await rejectPhotoGift(admin.id, parsed.data.id, parsed.data.reason);
  if (!r.ok) return { status: "error", error: r.error, nonce: randomUUID() };
  refresh();
  return { status: "done", nonce: randomUUID() };
}

export async function retryAction(_prev: RowState, fd: FormData): Promise<RowState> {
  const admin = await requireRole(authOptions, "admin");
  const id = idSchema.safeParse(formString(fd, "id"));
  if (!id.success) return { status: "error", error: "notFound", nonce: randomUUID() };
  const outcome = await retryPhotoGift(admin.id, id.data);
  refresh();
  return { status: "done", outcome, nonce: randomUUID() };
}
