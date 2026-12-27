/**
 * The admin's private "Toys to check" list (docs/plans/toy-list.md). SERVER-ONLY; callers check the admin role first.
 *  - importToyList:    the uploaded .csv → one row per product. Safe to repeat: facts are refreshed, choices are kept.
 *  - listToys:         one filtered page of the list.
 *  - publishToy:       one checked toy → the Elf Shop, through addToShop (its schema, price formula and audit).
 *  - publishReady:     a whole ticked group at once, at the list's own prices (docs/plans/toy-bulk-add.md).
 *  - setToyAside:      hide a toy / bring it back.
 */
import "server-only";
import { z } from "zod";
import { AuditLog, connectDb, Item, SHOP_CANDIDATE_STATUSES, ShopCandidate, trusted, type ShopCandidateStatus } from "@repo/db";
import { normalizeObjectId } from "@repo/lib/ids";
import { isRetailerId, MAX_ONLINE_COST_CENTS, PHOTO_AI_AGE_GRADES, PHOTO_GIFT_TITLE_MAX, PRODUCT_URL_MAX, type PhotoAiAgeGrade, type RetailerId } from "@repo/lib/photo-gifts";
import { escapeRegex } from "@repo/lib/regex";
import { calendarDateIn, isoDay } from "@repo/lib/season";
import { parseToyList, shortToyName, TOY_KEY_MAX, TOY_LIST_MAX_BYTES, TOY_NOT_ORDERABLE, TOY_WORDS_TO_LOOK_AT, toyNameKey, type ToyListResult } from "@repo/lib/toy-list";
import { shopAddSeason } from "@repo/stores/elf-shop-carry";
import { getHouseStoreId } from "@repo/stores/house-store";
import { getSeasonState } from "@repo/stores/season";
import { addToShop, type AddToShopResult, type PictureDeps } from "./elf-shop.ts";

export const TOYS_PER_PAGE = 25;
/** Toys on one "Ready to add" page, and so the most one click adds (each is its own small transaction). */
export const READY_PER_PAGE = 50;
const SEARCH_MAX = 60;

export type ImportResult =
  | { ok: true; added: number; updated: number; skipped: Extract<ToyListResult, { ok: true }>["skipped"] }
  | { ok: false; error: "tooBig" | "columns" | "tooMany" | "empty" | "noHouseStore" };

export async function importToyList(adminId: string, csv: string): Promise<ImportResult> {
  const admin = normalizeObjectId(adminId);
  if (!admin) throw new Error("importToyList: admin id expected");
  if (Buffer.byteLength(csv) > TOY_LIST_MAX_BYTES) return { ok: false, error: "tooBig" };
  const list = parseToyList(csv);
  if (!list.ok) return list;
  await connectDb();
  const houseId = await getHouseStoreId();
  if (!houseId) return { ok: false, error: "noHouseStore" };
  let added = 0;
  if (list.rows.length > 0) {
    // A toy that had no link last time and has one now gets a new id: its old row's decision moves along with it.
    const oldKeys = list.rows.filter((r) => r.productUrl).map((r) => toyNameKey(r.retailer, r.name));
    const old = new Map((await ShopCandidate.find({ _id: trusted({ $in: oldKeys }) }).select("status itemId decidedBy decidedAt").lean()).map((o) => [o._id, o]));
    // $set = the facts from the file (refreshed every time). $setOnInsert = written only for a NEW row: the status, so a
    // second upload never brings back a toy an admin added or set aside, and the facts this file has no column for.
    const r = await ShopCandidate.bulkWrite(
      list.rows.map(({ key, ...facts }, position) => {
        // bulkWrite does not run the model's checks by itself, so we do (parseToyList should never let this throw).
        const bad = new ShopCandidate({ _id: key, status: "new", ...facts, position }).validateSync();
        if (bad) throw bad;
        const set: Record<string, unknown> = { ...facts, position };
        const onInsert: Record<string, unknown> = { status: "new" };
        for (const k of list.absent) {
          onInsert[k] = set[k];
          delete set[k];
        }
        const before = facts.productUrl ? old.get(toyNameKey(facts.retailer, facts.name)) : undefined;
        if (before) for (const k of ["status", "itemId", "decidedBy", "decidedAt"] as const) if (before[k] != null) onInsert[k] = before[k];
        return { updateOne: { filter: { _id: key }, update: { $set: set, $setOnInsert: onInsert }, upsert: true } };
      }),
      { ordered: false },
    );
    added = r.upsertedCount;
    if (old.size > 0) await ShopCandidate.deleteMany({ _id: trusted({ $in: [...old.keys()] }) }); // replaced above
  }
  const updated = list.rows.length - added;
  await AuditLog.create({ actorUserId: admin, action: "shop.list_import", targetType: "store", targetId: houseId, details: { added, updated, skipped: list.skipped.length } });
  return { ok: true, added, updated, skipped: list.skipped };
}

export type ToyFilters = { status: ShopCandidateStatus; /** only toys that can be added as a group */ ready: boolean; retailer: RetailerId | ""; q: string; strong: boolean; /** show the toys AFTER this one (null = from the start) */ after: { position: number; id: string } | null };

/** Page address → filters. Anything unexpected falls back to the default (never an error, never a raw value in a query). */
export function toyFilters(sp: Record<string, string | string[] | undefined>): ToyFilters {
  const one = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string) : "");
  const retailer = one("store");
  const after = /^(\d{1,6}):(.+)$/.exec(one("after").slice(0, TOY_KEY_MAX + 7));
  return {
    status: SHOP_CANDIDATE_STATUSES.find((s) => s === one("status")) ?? "new",
    ready: one("status") === "ready",
    retailer: isRetailerId(retailer) ? retailer : "",
    q: one("q").trim().slice(0, SEARCH_MAX),
    strong: one("strong") === "yes",
    after: after ? { position: Number(after[1]), id: after[2]! } : null,
  };
}

export type ToyView = {
  id: string;
  status: ShopCandidateStatus;
  retailer: RetailerId;
  name: string;
  brand: string;
  ageText: string;
  ageGrade: PhotoAiAgeGrade;
  priceCents: number | null;
  regularCents: number | null;
  availability: string;
  soldBy: string;
  thirdParty: boolean;
  productUrl: string | null;
  hasPicture: boolean;
  outlook: string;
  trend: string;
  notes: string;
  checkedOn: string;
  /** This season's public Elf Shop item for this product: there and shared or hidden, there but un-shared, or none. */
  inShop: "yes" | "unshared" | "no";
};

/** "Ready": to check, has the store's link and a price, sold by the store itself, orderable, no word a person should judge. */
const readyFilter = () => ({
  status: "new" as const,
  thirdParty: trusted({ $ne: true }),
  productUrl: trusted({ $exists: true, $ne: null }),
  priceCents: trusted({ $gte: 1 }),
  name: trusted({ $not: TOY_WORDS_TO_LOOK_AT }),
  availability: trusted({ $not: TOY_NOT_ORDERABLE }),
});

/**
 * One page. "Next" = the toys AFTER the last one shown, not "skip 25": every toy the admin adds or sets aside leaves the
 * list, so counting from the start would jump over toys nobody has looked at (review 2026-12-26).
 */
export async function listToys(f: ToyFilters, now = new Date()): Promise<{ rows: ToyView[]; total: number; next: string | null; counts: Record<ShopCandidateStatus | "ready", number> }> {
  await connectDb();
  const words = f.q ? { $regex: escapeRegex(f.q), $options: "i" } : null;
  const filter = {
    ...(f.ready ? readyFilter() : { status: f.status }),
    ...(f.retailer ? { retailer: f.retailer } : {}),
    ...(f.strong ? { outlook: trusted({ $regex: "^strong", $options: "i" }) } : {}),
    ...(words ? { $or: [{ name: trusted(words) }, { brand: trusted(words) }, { trend: trusted(words) }] } : {}),
  };
  const from = f.after ? { $and: [{ $or: [{ position: trusted({ $gt: f.after.position }) }, { position: f.after.position, _id: trusted({ $gt: f.after.id }) }] }] } : {};
  const perPage = f.ready ? READY_PER_PAGE : TOYS_PER_PAGE;
  const [total, found, houseId, season, ready, ...n] = await Promise.all([
    ShopCandidate.countDocuments(filter),
    ShopCandidate.find({ ...filter, ...from })
      .sort({ position: 1, _id: 1 })
      .limit(perPage + 1) // one extra = "is there more?"
      .lean(),
    getHouseStoreId(),
    getSeasonState(now),
    ShopCandidate.countDocuments(readyFilter()),
    ...SHOP_CANDIDATE_STATUSES.map((status) => ShopCandidate.countDocuments({ status })),
  ]);
  const docs = found.slice(0, perPage);
  const last = docs.at(-1);
  // The same question addToShop asks (house store, this season, any status), so the page never offers a refused add.
  const held = !houseId || docs.length === 0 ? [] : await Item.find({ storeId: houseId, seasonYear: shopAddSeason(season).seasonYear, productKey: trusted({ $in: docs.map((d) => d._id) }), privateForKidId: null, "favorite.source": trusted({ $exists: true }) }).select("productKey status").lean<{ productKey?: string; status: string }[]>();
  const inShop = new Map(held.map((h) => [h.productKey, h.status === "archived" ? ("unshared" as const) : ("yes" as const)]));
  return {
    total,
    next: last && found.length > docs.length ? `${last.position}:${last._id}` : null,
    counts: { ...(Object.fromEntries(SHOP_CANDIDATE_STATUSES.map((s, i) => [s, n[i] ?? 0])) as Record<ShopCandidateStatus, number>), ready },
    rows: docs.map((d) => ({
      id: d._id,
      status: d.status,
      retailer: d.retailer,
      name: d.name,
      brand: d.brand,
      ageText: d.ageText,
      ageGrade: d.ageGrade,
      priceCents: d.priceCents ?? null,
      regularCents: d.regularCents ?? null,
      availability: d.availability,
      soldBy: d.soldBy,
      thirdParty: d.thirdParty,
      productUrl: d.productUrl ?? null,
      hasPicture: !!d.imageUrl,
      outlook: d.outlook,
      trend: d.trend,
      notes: d.notes,
      checkedOn: d.checkedOn,
      inShop: inShop.get(d._id) ?? "no",
    })),
  };
}

const toyId = z.string().min(3).max(TOY_KEY_MAX);

/**
 * What the admin confirms for one toy. The STORE and the PICTURE come from the saved row, never from the browser; the
 * link too, unless the file had none (then the admin pastes it and addToShop checks it is on that store's website).
 * `checked` = one tick whose text says it all: right toy, in stock at the store itself, allowed.
 * No recall check (owner 2026-12-26: "we can edit later"); the audit row says recallCheckedOn: null.
 */
export const publishToySchema = z.strictObject({
  id: toyId,
  title: z.string().trim().min(2).max(PHOTO_GIFT_TITLE_MAX),
  productUrl: z.string().trim().max(PRODUCT_URL_MAX).optional(),
  listPriceCents: z.number().int().min(1).max(MAX_ONLINE_COST_CENTS),
  taxShipCents: z.number().int().min(0).max(MAX_ONLINE_COST_CENTS),
  // Owner 2026-12-26: "age is a parental choice". "unknown" = no age shown; it never blocks a toy.
  ageGrade: z.enum(PHOTO_AI_AGE_GRADES),
  usePicture: z.boolean(),
  checked: z.literal(true),
});

export type PublishToyResult =
  | { ok: true; itemId: string; priceCents: number; /** the picture was asked for but could not be used */ pictureFailed: boolean }
  | { ok: false; error: "changed" | Extract<AddToShopResult, { ok: false }>["error"] };

export async function publishToy(adminId: string, raw: unknown, deps: PictureDeps & { now?: Date } = {}): Promise<PublishToyResult> {
  const now = deps.now ?? new Date();
  const admin = normalizeObjectId(adminId);
  const parsed = publishToySchema.safeParse(raw);
  if (!admin || !parsed.success) return { ok: false, error: "invalid" };
  const v = parsed.data;
  await connectDb();
  const toy = await ShopCandidate.findOne({ _id: v.id, status: "new" }).lean();
  if (!toy) return { ok: false, error: "changed" }; // another admin was faster
  const input = {
    retailer: toy.retailer,
    productUrl: toy.productUrl ?? v.productUrl ?? "",
    title: v.title,
    listPriceCents: v.listPriceCents,
    taxShipCents: v.taxShipCents,
    ageGrade: v.ageGrade,
    notBlocked: true,
    inStock: true,
    recallCheckedOn: isoDay(calendarDateIn(now)), // the form's shape needs a day; `recallNotChecked` below keeps it out of the record
  };
  const picture = v.usePicture && toy.imageUrl ? { imageUrl: toy.imageUrl } : {};
  let pictureFailed = false;
  const how = { ...deps, recallNotChecked: true };
  let r = await addToShop(admin, { ...input, ...picture }, how);
  if (!r.ok && r.error === "image") {
    // A picture we can't fetch never blocks the toy (same rule as "Buy from this store").
    pictureFailed = true;
    r = await addToShop(admin, input, how);
  }
  if (!r.ok) return { ok: false, error: r.error };
  // Two admins at once: addToShop's own unique index lets only one through, so this can only run for the winner. If we
  // stopped right here, the row would say "already in the Elf Shop" (listToys looks at the shop itself).
  await ShopCandidate.updateOne({ _id: v.id }, { $set: { status: "added", itemId: r.itemId, decidedBy: admin, decidedAt: now } });
  return { ok: true, itemId: r.itemId, priceCents: r.priceCents, pictureFailed };
}

export const publishReadySchema = z.strictObject({
  ids: z.array(toyId).min(1).max(READY_PER_PAGE),
  usePicture: z.boolean(),
  /** One tick for the group. */
  checked: z.literal(true),
});
export type PublishReadyResult = { ok: true; added: number; /** names that could not be added */ failed: string[]; noPicture: number } | { ok: false; error: "invalid" };

/** Add the ticked toys. The browser sends ONLY ids: price, name and "is it ready?" are read from our own rows again. */
export async function publishReady(adminId: string, raw: unknown, deps: PictureDeps & { now?: Date } = {}): Promise<PublishReadyResult> {
  const parsed = publishReadySchema.safeParse(raw);
  if (!normalizeObjectId(adminId) || !parsed.success) return { ok: false, error: "invalid" };
  const v = parsed.data;
  await connectDb();
  const rows = await ShopCandidate.find({ ...readyFilter(), _id: trusted({ $in: v.ids }) }).sort({ position: 1 }).select("name priceCents ageGrade").lean();
  let added = 0;
  let noPicture = 0;
  const failed: string[] = [];
  // One after another: each add is its own transaction, so a toy that fails never undoes the others.
  for (const t of rows) {
    const r = await publishToy(adminId, { id: t._id, title: shortToyName(t.name), listPriceCents: t.priceCents, taxShipCents: 0, ageGrade: t.ageGrade, usePicture: v.usePicture, checked: true }, deps);
    if (!r.ok) failed.push(t.name);
    else {
      added++;
      if (r.pictureFailed) noPicture++;
    }
  }
  return { ok: true, added, failed, noPicture };
}

/**
 * Hide a toy (`aside` true) or put it back on the list to check: one that was set aside, or one that was added in an
 * earlier season and is no longer in the shop. Compare-and-set: only from a state the button is shown for.
 */
export async function setToyAside(adminId: string, rawId: unknown, aside: boolean, now = new Date()): Promise<boolean> {
  const admin = normalizeObjectId(adminId);
  const id = toyId.safeParse(rawId);
  if (!admin || !id.success) return false;
  await connectDb();
  const r = await ShopCandidate.updateOne({ _id: id.data, status: aside ? "new" : trusted({ $in: ["skipped", "added"] }) }, { $set: { status: aside ? "skipped" : "new", decidedBy: admin, decidedAt: now } });
  return r.modifiedCount === 1;
}
