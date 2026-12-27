"use server";
/**
 * Snap a Gift S6 admin Elf Shop actions (/shop). Each: requireRole admin (a Server Action is a public POST endpoint, so
 * the page's own check is NOT enough) → Zod / shape checks → @repo/families/elf-shop (which re-checks everything:
 * schema again, season, compare-and-set, audit) → refresh().
 *
 * Money: the admin types DOLLARS; parseDollarsToCents turns them into whole cents without float maths. The SERVER
 * computes the price (highest validated retailer offer + the buffer from Settings: @repo/lib/soft-price). A page price
 * the AI read is only ever a READING the server's own rules judge; no price ever comes from the browser.
 */
import { randomUUID } from "node:crypto";
import { refresh } from "next/cache";
import { z } from "zod";
import { requireRole } from "@repo/auth";
import { addToShop, findForShop, repriceFavorite, setFavoriteShared, setShopBarcode, setShopDetails, setShopPicture } from "@repo/families/elf-shop";
import { addOffer, checkPriceNow, removeOffer, reviewFlaggedPrice } from "@repo/families/soft-price";
import { parseDollarsToCents } from "@repo/lib/format";
import { copyElfShopCatalog } from "@repo/stores/catalog-rollover";
import { formString } from "@repo/lib/form";
import { OBJECT_ID_RE } from "@repo/lib/ids";
import { BARCODE_INPUT_MAX, checkedBarcode, type FindCandidate } from "@repo/lib/photo-gifts";
import { authOptions } from "@/auth";

const idSchema = z.string().regex(OBJECT_ID_RE);
const IMAGE_DETAIL = /^[a-z_]{1,30}$/;
/** Longest item name echoed in a "this barcode is already on: {name}" message (item names are capped far below this). */
const HOLDER_NAME_MAX = 200;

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
  /** Optional barcode number from the box, as typed (the service stores the cleaned digits). */
  upc: string;
  notBlocked: boolean;
  inStock: boolean;
  recallCheckedOn: string;
};
export type AddShopState = {
  status: "idle" | "done" | "error";
  error?: "invalid" | "recallCheck" | "noHouseStore" | "image" | "exists" | "barcodeTaken" | "barcodeInvalid";
  detail?: string;
  /** barcodeTaken only: the name of the Elf Shop item that already has this barcode (admin-typed text, plain). */
  holder?: string;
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
    upc: formString(fd, "upc").trim().slice(0, BARCODE_INPUT_MAX),
    notBlocked: formString(fd, "notBlocked") === "yes",
    inStock: formString(fd, "inStock") === "yes",
    recallCheckedOn: formString(fd, "recallCheckedOn").trim().slice(0, 10),
  };
  const err = (error: NonNullable<AddShopState["error"]>, detail?: string): AddShopState => ({ status: "error", error, values, nonce: randomUUID(), ...(detail ? { detail } : {}) });
  const list = parseDollarsToCents(values.listPrice);
  const taxShip = values.taxShip === "" ? 0 : parseDollarsToCents(values.taxShip);
  if (list === null || taxShip === null) return err("invalid");
  // A mistyped barcode gets its own message (the service would only answer "invalid" for the whole form). This is a
  // convenience for the admin, not the check: addToShopSchema refuses the same number again inside the service.
  if (values.upc && !checkedBarcode(values.upc)) return err("barcodeInvalid");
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
    upc: values.upc,
    notBlocked: values.notBlocked,
    inStock: values.inStock,
    recallCheckedOn: values.recallCheckedOn,
  });
  if (!r.ok) return { ...err(r.error, r.detail && IMAGE_DETAIL.test(r.detail) ? r.detail : undefined), ...(r.holder ? { holder: r.holder.slice(0, HOLDER_NAME_MAX) } : {}) };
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

export type ShopRowState = { status: "idle" | "done" | "error"; error?: "notFound" | "changed" | "needsReprice" | "invalid" | "recallCheck" | "childrenWaiting"; nonce?: string };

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

// ── Barcode of one item (docs/plans/upc-match.md Part A) ─────────────────────────────────────────────────────────────

export type BarcodeState = {
  status: "idle" | "done" | "error";
  error?: "notFound" | "changed" | "barcodeTaken" | "barcodeInvalid";
  /** barcodeTaken only: the name of the OTHER Elf Shop item that has this barcode. */
  holder?: string;
  /**
   * What the admin typed, echoed back on a refusal (React 19 resets a form after its action, so without this a
   * one-digit typo would mean typing all 12 digits again). Only for a SAVE: the Remove button sends an empty value.
   */
  typed?: string;
  nonce?: string;
};

/**
 * Set, change or clear ONE Elf Shop item's barcode. Admin only (checked here: a Server Action is a public POST).
 * The form sends the item id, the typed number (blank = clear) and `seenUpc` = the number the page showed, so the
 * service can refuse a stale tab ("changed"). setShopBarcode runs the Zod schema (shopBarcodeSchema: id shape, length
 * caps, GS1 check digit) and does the compare-and-set + audit; the caps below only keep junk short before it gets there.
 */
export async function setShopBarcodeAction(_prev: BarcodeState, fd: FormData): Promise<BarcodeState> {
  const admin = await requireRole(authOptions, "admin");
  const typed = formString(fd, "upc").trim().slice(0, BARCODE_INPUT_MAX);
  const r = await setShopBarcode(admin.id, {
    itemId: formString(fd, "id").slice(0, 40),
    upc: typed,
    seenUpc: formString(fd, "seenUpc").trim().slice(0, BARCODE_INPUT_MAX),
  });
  // "invalid" here is almost always a mistyped number: say that, rather than a generic form error.
  if (!r.ok) {
    return {
      status: "error",
      error: r.error === "invalid" ? "barcodeInvalid" : r.error,
      ...(r.holder ? { holder: r.holder.slice(0, HOLDER_NAME_MAX) } : {}),
      ...(typed ? { typed } : {}),
      nonce: randomUUID(),
    };
  }
  refresh();
  return { status: "done", nonce: randomUUID() };
}

export type PictureState = { status: "idle" | "done" | "error"; error?: "invalid" | "notFound" | "changed" | "noListPicture" | "image"; /** group: how many got a picture / did not */ added?: number; failed?: number; nonce?: string };

/** One gift's picture: a pasted link, or (blank) the one in the uploaded toy list. */
export async function setPictureAction(_prev: PictureState, fd: FormData): Promise<PictureState> {
  const admin = await requireRole(authOptions, "admin");
  const r = await setShopPicture(admin.id, { itemId: formString(fd, "id").slice(0, 40), imageUrl: formString(fd, "imageUrl"), allowed: formString(fd, "allowed") === "yes" });
  if (!r.ok) return { status: "error", error: r.error, nonce: randomUUID() };
  refresh();
  return { status: "done", nonce: randomUUID() };
}

export type DetailsState = { status: "idle" | "done" | "error"; error?: "invalid" | "notFound" | "changed"; /** what was typed, kept after an error */ values?: { title: string; titleEs: string; ageGrade: string }; nonce?: string };

/** One gift's name (English, Spanish) and age. */
export async function setDetailsAction(_prev: DetailsState, fd: FormData): Promise<DetailsState> {
  const admin = await requireRole(authOptions, "admin");
  const values = { title: formString(fd, "title").slice(0, 200), titleEs: formString(fd, "titleEs").slice(0, 200), ageGrade: formString(fd, "ageGrade").slice(0, 20) };
  const r = await setShopDetails(admin.id, { itemId: formString(fd, "id").slice(0, 40), seenName: formString(fd, "seenName").slice(0, 500), ...values });
  if (!r.ok) return { status: "error", error: r.error, values, nonce: randomUUID() };
  refresh();
  return { status: "done", nonce: randomUUID() };
}

/** The list's pictures for every gift on this page that has none. */
export async function listPicturesAction(_prev: PictureState, fd: FormData): Promise<PictureState> {
  const admin = await requireRole(authOptions, "admin");
  const ids = z.array(idSchema).min(1).max(25).safeParse(fd.getAll("id"));
  const allowed = formString(fd, "allowed") === "yes";
  if (!ids.success || !allowed) return { status: "error", error: "invalid", nonce: randomUUID() };
  const queue = [...new Set(ids.data)];
  let added = 0;
  let failed = 0;
  // Three downloads at a time: quick, and gentle on the stores' sites.
  const worker = async () => {
    for (let id = queue.shift(); id; id = queue.shift()) {
      const r = await setShopPicture(admin.id, { itemId: id, imageUrl: "", allowed }).catch(() => null);
      if (r?.ok) added++;
      else failed++;
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  refresh();
  return { status: "done", added, failed, nonce: randomUUID() };
}

// ── Soft prices (owner 2026-12-25, docs/plans/soft-prices.md): offers, review, check now ─────────────────────────────

export type OfferState = { status: "idle" | "done" | "error"; error?: "invalid" | "notFound" | "changed" | "exists" | "tooMany" | "lastOffer" | "limit"; nonce?: string };
const centsSeen = z.coerce.number().int().min(1);

/** Add one more retailer offer to an item. The service re-checks everything (Zod, allowlisted link, max offers, compare-and-set). */
export async function addOfferAction(_prev: OfferState, fd: FormData): Promise<OfferState> {
  const admin = await requireRole(authOptions, "admin");
  const id = idSchema.safeParse(formString(fd, "id"));
  const seen = centsSeen.safeParse(formString(fd, "seenPriceCents"));
  const list = parseDollarsToCents(formString(fd, "listPrice").trim().slice(0, 20));
  const taxShipRaw = formString(fd, "taxShip").trim().slice(0, 20);
  const taxShip = taxShipRaw === "" ? 0 : parseDollarsToCents(taxShipRaw);
  if (!id.success || !seen.success || list === null || taxShip === null) return { status: "error", error: "invalid", nonce: randomUUID() };
  const r = await addOffer(admin.id, id.data, {
    retailer: formString(fd, "retailer").slice(0, 40),
    productUrl: formString(fd, "productUrl").trim().slice(0, 600),
    listPriceCents: list,
    taxShipCents: taxShip,
    seenPriceCents: seen.data,
    sameProduct: formString(fd, "sameProduct") === "yes",
    inStock: formString(fd, "inStock") === "yes",
  });
  if (!r.ok) return { status: "error", error: r.error, nonce: randomUUID() };
  refresh();
  return { status: "done", nonce: randomUUID() };
}

export async function removeOfferAction(_prev: OfferState, fd: FormData): Promise<OfferState> {
  const admin = await requireRole(authOptions, "admin");
  const id = idSchema.safeParse(formString(fd, "id"));
  const seen = centsSeen.safeParse(formString(fd, "seenPriceCents"));
  if (!id.success || !seen.success) return { status: "error", error: "invalid", nonce: randomUUID() };
  const r = await removeOffer(admin.id, id.data, { key: formString(fd, "key").slice(0, 600), seenPriceCents: seen.data });
  if (!r.ok) return { status: "error", error: r.error, nonce: randomUUID() };
  refresh();
  return { status: "done", nonce: randomUUID() };
}

export type ReviewState = { status: "idle" | "done" | "error"; error?: "invalid" | "notFound" | "changed" | "noPending"; nonce?: string };

/** Accept the price a check found (a "price_jump" flag), or keep the old one (any flag). Compare-and-set on both prices. */
export async function reviewPriceAction(_prev: ReviewState, fd: FormData): Promise<ReviewState> {
  const admin = await requireRole(authOptions, "admin");
  const id = idSchema.safeParse(formString(fd, "id"));
  const seen = centsSeen.safeParse(formString(fd, "seenPriceCents"));
  // 0 = the flag carries no found price (then only "keep" is possible; the service checks).
  const pending = z.coerce.number().int().min(0).safeParse(formString(fd, "seenPendingCents"));
  if (!id.success || !seen.success || !pending.success) return { status: "error", error: "invalid", nonce: randomUUID() };
  const r = await reviewFlaggedPrice(admin.id, id.data, { decision: formString(fd, "decision"), seenPriceCents: seen.data, seenPendingCents: pending.data });
  if (!r.ok) return { status: "error", error: r.error, nonce: randomUUID() };
  refresh();
  return { status: "done", nonce: randomUUID() };
}

export type CheckNowState = { status: "idle" | "done" | "error"; outcome?: "price" | "flag" | "retry" | "busy" | "changed" | "noOffers"; priceCents?: number; error?: "invalid" | "notFound" | "limit" | "off"; nonce?: string };

/**
 * "Check prices now" for one item: reads its offers' pages now (paid lookups, counted against the daily limit by the
 * service; nothing is read if the item was validated recently). The form sends only the item id.
 */
export async function checkNowAction(_prev: CheckNowState, fd: FormData): Promise<CheckNowState> {
  const admin = await requireRole(authOptions, "admin");
  const id = idSchema.safeParse(formString(fd, "id"));
  if (!id.success) return { status: "error", error: "invalid", nonce: randomUUID() };
  // freshMs 0: the admin asked for a new read on purpose (the daily limit still applies).
  const r = await checkPriceNow(id.data, { actorId: admin.id, freshMs: 0 });
  if (!r.ok) return { status: "error", error: r.error, nonce: randomUUID() };
  refresh();
  return { status: "done", outcome: r.outcome, ...(r.priceCents !== undefined ? { priceCents: r.priceCents } : {}), nonce: randomUUID() };
}
