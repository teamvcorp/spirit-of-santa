/**
 * Snap a Gift S6: the ELF SHOP = Kids' favorites + the admin's "Add to shop" + the daily price/stock re-check
 * (docs/plans/photo-gifts.md "Kids' favorites", owner decisions 2026-12-05). SERVER-ONLY.
 *
 * A Kids' favorite is ONE PUBLIC item of the house store (no privateForKidId, `Item.favorite` set) per product per
 * season (unique index favorite_product_1 on {seasonYear, productKey}). It comes from:
 *  - an approved photo request with "Share as a Kids' favorite" (shareApprovedInSession, inside approvePhotoGift's
 *    transaction): created, or REUSED when the same product already has one (matched by productKey);
 *  - the admin's "Add to shop" (addToShop), with no child involved. Allowed ANY time of year (owner 2026-12-22);
 *  - the Jan 1 copy of last season's shared/flagged ones (@repo/stores/catalog-rollover copyElfShopCatalog): the shop
 *    stays year to year until the admin stops sharing an item.
 * Other kids add it through their ordinary "Add" tap, which passes `favoriteGate` (kill switch + fresh price) and the
 * engine's photo money rules (backed Christmas Magic covers it all, parent's max, slots, season).
 *
 * The callers check the role: every admin function takes `adminId` and MUST only be reached after
 * requireRole("admin") (the page AND each Server Action). Every state change = compare-and-set + an audit row.
 *
 * Prices: ALWAYS photoGiftPriceCents(admin-typed retail, tax/shipping) on the server. The daily re-check can only HIDE
 * an item (flag it for the admin); it never changes a price, and it never touches wish-list rows already made.
 */
import "server-only";
import { z } from "zod";
import { hitRateLimit } from "@repo/auth/rate-limit";
import { AuditLog, connectDb, Item, Kid, trusted, withTransaction, type DbSession } from "@repo/db";
import type { ITEM_STATUSES } from "@repo/db";
import { normalizeObjectId } from "@repo/lib/ids";
import {
  FAVORITE_RECHECK_DAYS,
  FAVORITE_RECHECK_MAX_FAILS,
  FAVORITE_RECHECK_PER_RUN,
  FAVORITE_STOCK,
  PHOTO_GIFT_BUFFER_BPS,
  PHOTO_GIFT_FIND_PER_ADMIN_HOUR,
  PHOTO_GIFT_FIND_PER_DAY,
  PHOTO_GIFT_IMAGE_TIMEOUT_MS,
} from "@repo/lib/limits";
import {
  addToShopSchema,
  favoriteRepriceSchema,
  isListingStale,
  isRetailerId,
  isRetailerImageUrl,
  PHOTO_AI_AGE_GRADES,
  photoGiftPriceCents,
  productKey as productKeyOf,
  recallCheckIsRecent,
  recheckVerdict,
  type FavoriteFlagReason,
  type FindCandidate,
  type PhotoAiAgeGrade,
  type RetailerId,
} from "@repo/lib/photo-gifts";
import { itemPriceCentsToCentipoints } from "@repo/lib/points";
import { DAY_MS } from "@repo/lib/time";
import { photoGiftsSwitchOn } from "@repo/payments/settings";
import { deletePublicImage, ImageUploadError, uploadPublicImage, type StoredImage } from "@repo/storage/images";
import { MAX_IMAGE_BYTES } from "@repo/storage/image-rules";
import { fetchRemoteImage, RemoteImageError, type FetchLike } from "@repo/storage/remote-image";
import { getHouseStoreId } from "@repo/stores/house-store";
import { shopAddSeason } from "@repo/stores/elf-shop-carry";
import { getSeasonState } from "@repo/stores/season";
import { findProduct, recheckListing, type VisionMessagesClient } from "@repo/vision";
import { backedAvailableCentipoints } from "@repo/wishlists/backing";
import type { FavoriteGate } from "@repo/wishlists/engine";

const HOUR_SECONDS = 3600;
const DAY_SECONDS = 24 * HOUR_SECONDS;
const daysAgo = (now: Date, days: number) => new Date(now.getTime() - days * DAY_MS);
type ItemStatus = (typeof ITEM_STATUSES)[number];
const isDuplicateKey = (e: unknown) => (e as { code?: number })?.code === 11000;
/** A PUBLIC house item (the filter every write here starts from; operators wrapped for sanitizeFilter). */
const PUBLIC = () => ({ privateForKidId: null, "favorite.source": trusted({ $exists: true }) });

// ── The add gate (kid side) ──────────────────────────────────────────────────────────────────────────────────────

/**
 * THE check a Kids' favorite must pass inside the engine's add transaction (READ-ONLY, like PhotoGiftGate): the kill
 * switch is on, and the item is still a shared public listing whose price an admin or the daily re-check confirmed
 * within PHOTO_GIFT_LISTING_DAYS (isListingStale: the same freshness rule as a photo gift's listing).
 */
export const favoriteGate: FavoriteGate = async ({ session, itemId, now }) => {
  if (!(await photoGiftsSwitchOn(session))) return false;
  const it = await Item.findOne({ _id: itemId, status: "active", ...PUBLIC() }).select("favorite.checkedAt").session(session).lean<{ favorite?: { checkedAt?: Date } }>();
  return !!it?.favorite?.checkedAt && !isListingStale(it.favorite.checkedAt, now);
};

/**
 * The gift page's hint for a Kids' favorite (so the button explains itself before it is pressed; the engine re-checks
 * everything). Same order as the engine: the parent's max, then backed Christmas Magic. The CALLER checked the child
 * belongs to the signed-in parent. Read-only transaction (backing reads ledger + payments as one snapshot).
 */
export async function favoriteAddHint(kidId: string, priceCents: number, now = new Date()): Promise<"overParentMax" | "notEnoughMagic" | null> {
  const id = normalizeObjectId(kidId);
  if (!id) return null;
  await connectDb();
  const kid = await Kid.findById(id).select("photoGiftMaxCents").lean<{ photoGiftMaxCents?: number | null }>();
  if (kid?.photoGiftMaxCents != null && priceCents > kid.photoGiftMaxCents) return "overParentMax";
  const backed = await withTransaction((s) => backedAvailableCentipoints(id, s, now));
  return backed < itemPriceCentsToCentipoints(priceCents) ? "notEnoughMagic" : null;
}

// ── Seller picture (shared with approvePhotoGift) ────────────────────────────────────────────────────────────────

/** Injected in the E2E (no Blob token locally, no real retailer): the download and the upload of the seller picture. */
export type PictureDeps = {
  fetchImpl?: FetchLike;
  upload?: (file: Blob, owner: { folder: "items"; ownerId: string }) => Promise<StoredImage>;
};
export type PictureResult = { ok: true; photo?: StoredImage } | { ok: false; detail: string };

/**
 * Download a seller picture on the SERVER through the SSRF fence (exact hosts of THIS retailer, https, every redirect
 * re-checked, size + time limits), then re-encode + store it under items/<house id>. No link → no picture (ok).
 * Never inside a transaction (network). The caller removes it again if its write fails (dropPicture).
 */
export async function fetchSellerPicture(imageUrl: string | undefined, retailer: RetailerId, houseId: string, deps: PictureDeps = {}): Promise<PictureResult> {
  if (!imageUrl) return { ok: true };
  try {
    const blob = await fetchRemoteImage(imageUrl, { isAllowedUrl: (u) => isRetailerImageUrl(u, retailer), maxBytes: MAX_IMAGE_BYTES, timeoutMs: PHOTO_GIFT_IMAGE_TIMEOUT_MS, fetchImpl: deps.fetchImpl });
    return { ok: true, photo: await (deps.upload ?? uploadPublicImage)(blob, { folder: "items", ownerId: houseId }) };
  } catch (e) {
    if (e instanceof RemoteImageError || e instanceof ImageUploadError) return { ok: false, detail: e.code };
    console.error("[elf-shop] picture upload failed:", e instanceof Error ? e.name : "unknown");
    return { ok: false, detail: "upload" };
  }
}

/** Nothing points at an uploaded picture after a failed write: remove it (best effort; only for the real upload). */
export async function dropPicture(photo: StoredImage | undefined, houseId: string, deps: PictureDeps): Promise<void> {
  if (photo && !deps.upload) await deletePublicImage(photo.pathname, { folder: "items", ownerId: houseId }).catch(() => {});
}

// ── Sharing an approved photo gift (inside approvePhotoGift's transaction) ───────────────────────────────────────

export type ShareOutcome = "created" | "refreshed" | "kept_unshared";
/** Thrown inside the approval's transaction when the public listing changed under it (caller maps it to "changed"). */
export class FavoriteChanged extends Error {}

/**
 * "Share as a Kids' favorite" on approval: create the product's ONE public listing, or REUSE it (same productKey this
 * season). Runs in the approval's transaction, so the private gift, the request and the public listing commit together.
 *  - none yet → a new public item (same name / Spanish name / picture / retailer / link / price as the private copy);
 *  - shared or flagged → refreshed with THIS admin-checked price (a fresh human check), shown again;
 *  - un-shared by an admin → left alone (the admin's "don't share" decision wins; re-share from /shop).
 * Nothing here names the child: the public item has no privateForKidId and no photoRequestId.
 */
export async function shareApprovedInSession(
  session: DbSession,
  v: {
    adminId: string;
    houseId: string;
    seasonYear: number;
    requestId: string;
    key: string;
    retailer: RetailerId;
    productUrl: string;
    title: string;
    titleEs?: string;
    priceCents: number;
    listPriceCents: number;
    taxShipCents: number;
    ageGrade: PhotoAiAgeGrade | null;
    photo?: StoredImage;
    now: Date;
  },
): Promise<{ itemId: string; outcome: ShareOutcome }> {
  const listing = { checkedAt: v.now, listPriceCents: v.listPriceCents, taxShipCents: v.taxShipCents, bufferBps: PHOTO_GIFT_BUFFER_BPS, failCount: 0 };
  const existing = await Item.findOne({ storeId: v.houseId, seasonYear: v.seasonYear, productKey: v.key, ...PUBLIC() })
    .select("status priceCents photo.pathname")
    .session(session)
    .lean<{ _id: unknown; status: ItemStatus; priceCents: number; photo?: { pathname?: string } | null }>();
  if (!existing) {
    const [item] = await Item.create(
      [
        {
          storeId: v.houseId,
          seasonYear: v.seasonYear,
          name: v.title,
          ...(v.titleEs ? { nameEs: v.titleEs } : {}),
          priceCents: v.priceCents,
          inventory: FAVORITE_STOCK,
          status: "active",
          retailer: v.retailer,
          productUrl: v.productUrl,
          productKey: v.key,
          ...(v.ageGrade ? { ageGrade: v.ageGrade } : {}),
          ...(v.photo ? { photo: v.photo } : {}),
          favorite: { source: "request", ...listing, addedBy: v.adminId },
        },
      ],
      { session },
    );
    const itemId = String(item!._id);
    await AuditLog.create([{ actorUserId: v.adminId, action: "shop.add", targetType: "item", targetId: itemId, details: { source: "request", requestId: v.requestId, retailer: v.retailer, priceCents: v.priceCents } }], { session });
    return { itemId, outcome: "created" };
  }
  const itemId = String(existing._id);
  if (existing.status === "archived") return { itemId, outcome: "kept_unshared" };
  const r = await Item.updateOne(
    { _id: itemId, status: existing.status, priceCents: existing.priceCents },
    {
      $set: { priceCents: v.priceCents, inventory: FAVORITE_STOCK, status: "active", "favorite.checkedAt": v.now, "favorite.listPriceCents": v.listPriceCents, "favorite.taxShipCents": v.taxShipCents, "favorite.bufferBps": PHOTO_GIFT_BUFFER_BPS, "favorite.failCount": 0, ...(existing.photo?.pathname || !v.photo ? {} : { photo: v.photo }) },
      $unset: { "favorite.flagReason": "", "favorite.flaggedAt": "" },
    },
    { session, runValidators: true },
  );
  // The daily re-check or another admin moved it between our read and this write: roll the whole approval back and
  // let approvePhotoGift answer "changed" (the admin reloads and approves again; nothing half-written).
  if (r.modifiedCount !== 1) throw new FavoriteChanged();
  await AuditLog.create(
    [{ actorUserId: v.adminId, action: "shop.reprice", targetType: "item", targetId: itemId, details: { via: "approve", requestId: v.requestId, from: existing.priceCents, to: v.priceCents, fromStatus: existing.status, toStatus: "active" } }],
    { session },
  );
  return { itemId, outcome: "refreshed" };
}

// ── Admin: Find it for the shop, Add to shop ─────────────────────────────────────────────────────────────────────

export type ShopFindView = { ok: true; candidates: FindCandidate[] } | { ok: false; error: "invalid" | "limit" | "busy" | "refused" };
const shopQuerySchema = z.string().trim().min(2).max(80);

/**
 * "Find it" for "Add to shop": the admin's own product words (no child is involved) → Claude web search on OUR
 * retailers only. Same per-admin + whole-site limits as the queue's Find it (one shared budget), counted before the
 * call. Audited as shop.find (outcome + counts, never the links).
 */
export async function findForShop(adminId: string, rawQuery: unknown, { client }: { client?: VisionMessagesClient } = {}): Promise<ShopFindView> {
  const admin = normalizeObjectId(adminId);
  const q = shopQuerySchema.safeParse(rawQuery);
  if (!admin || !q.success) return { ok: false, error: "invalid" };
  await connectDb();
  if (!(await hitRateLimit(`snapfind:admin:${admin}`, PHOTO_GIFT_FIND_PER_ADMIN_HOUR, HOUR_SECONDS))) return { ok: false, error: "limit" };
  if (!(await hitRateLimit("snapfind:all", PHOTO_GIFT_FIND_PER_DAY, DAY_SECONDS))) return { ok: false, error: "limit" };
  let view: ShopFindView;
  try {
    const r = await findProduct({ brand: "", productName: q.data, visibleIdentifiers: [], ageGrade: "unknown" }, { client });
    view = r.kind === "ok" ? { ok: true, candidates: r.candidates } : { ok: false, error: r.kind };
  } catch {
    view = { ok: false, error: "busy" };
  }
  await AuditLog.create({ actorUserId: admin, action: "shop.find", targetType: "user", targetId: admin, details: view.ok ? { outcome: "ok", count: view.candidates.length } : { outcome: view.error } });
  return view;
}

export type AddToShopResult =
  | { ok: true; itemId: string; priceCents: number }
  | { ok: false; error: "invalid" | "recallCheck" | "noHouseStore" | "image" | "exists"; detail?: string };

/**
 * "Add to shop" (owner 2026-12-05): a PUBLIC house item with no child's request. Zod again (the action checked
 * already) incl. the attestations + a RECENT recall check, house store, the product not already listed this season,
 * the seller picture through the SSRF fence, then ONE transaction: the item + audit shop.add. A same-moment duplicate
 * loses on the unique index → "exists".
 *
 * ANY TIME OF YEAR (owner 2026-12-22, docs/plans/elf-shop-persist.md): it used to refuse unless the season was open.
 * Now it also works while frozen (Dec 1 – 25), closed (Dec 26 – 31) and on Jan 1 while the reset runs. The item goes
 * into the CURRENT season year (`shopAddSeason`, which explains why that is always right) and the Jan 1 copy
 * (copyElfShopCatalog) carries it on. Nothing changes for children: the wish-list engine still refuses every add
 * outside the open season, so the item is simply ready for when it opens. Every safety check above is unchanged.
 */
export async function addToShop(adminId: string, raw: unknown, deps: PictureDeps & { now?: Date } = {}): Promise<AddToShopResult> {
  const now = deps.now ?? new Date();
  const admin = normalizeObjectId(adminId);
  const parsed = addToShopSchema.safeParse(raw);
  if (!admin || !parsed.success) return { ok: false, error: "invalid" };
  const v = parsed.data;
  if (!recallCheckIsRecent(v.recallCheckedOn, now)) return { ok: false, error: "recallCheck" };
  const key = productKeyOf(v.productUrl);
  if (!key) return { ok: false, error: "invalid" };
  await connectDb();
  const { seasonYear } = shopAddSeason(await getSeasonState(now));
  const houseId = await getHouseStoreId();
  if (!houseId) return { ok: false, error: "noHouseStore" };
  if (await Item.exists({ storeId: houseId, seasonYear, productKey: key, ...PUBLIC() })) return { ok: false, error: "exists" };
  const pic = await fetchSellerPicture(v.imageUrl, v.retailer, houseId, deps);
  if (!pic.ok) return { ok: false, error: "image", detail: pic.detail };
  const priceCents = photoGiftPriceCents(v.listPriceCents, v.taxShipCents);
  try {
    const itemId = await withTransaction(async (session) => {
      const [item] = await Item.create(
        [
          {
            storeId: houseId,
            seasonYear,
            name: v.title,
            ...(v.titleEs ? { nameEs: v.titleEs } : {}),
            priceCents,
            inventory: FAVORITE_STOCK,
            status: "active",
            retailer: v.retailer,
            productUrl: v.productUrl,
            productKey: key,
            ...(v.ageGrade !== "unknown" ? { ageGrade: v.ageGrade } : {}),
            ...(pic.photo ? { photo: pic.photo } : {}),
            favorite: { source: "shop", checkedAt: now, listPriceCents: v.listPriceCents, taxShipCents: v.taxShipCents, bufferBps: PHOTO_GIFT_BUFFER_BPS, failCount: 0, addedBy: admin },
          },
        ],
        { session },
      );
      const id = String(item!._id);
      await AuditLog.create(
        [{ actorUserId: admin, action: "shop.add", targetType: "item", targetId: id, details: { source: "shop", retailer: v.retailer, listPriceCents: v.listPriceCents, taxShipCents: v.taxShipCents, bufferBps: PHOTO_GIFT_BUFFER_BPS, priceCents, ageGrade: v.ageGrade, notBlocked: v.notBlocked, inStock: v.inStock, recallCheckedOn: v.recallCheckedOn, picture: !!pic.photo } }],
        { session },
      );
      return id;
    });
    return { ok: true, itemId, priceCents };
  } catch (e) {
    await dropPicture(pic.photo, houseId, deps);
    if (isDuplicateKey(e)) return { ok: false, error: "exists" };
    throw e;
  }
}

// ── Admin: share on/off, re-price ────────────────────────────────────────────────────────────────────────────────

export type ShopChangeResult = { ok: true } | { ok: false; error: "notFound" | "changed" | "needsReprice" | "invalid" | "recallCheck" };

/**
 * Share on/off (owner: "Admin can untick 'Share as a Kids' favorite'"). Compare-and-set on the status the admin SAW.
 * Off: active/flagged → archived (gone from the gift browser at once; wish-list rows already made are untouched: they
 * are their own records with their own price). On: archived → active, only if no re-check flag and the price check is
 * still fresh (else "needsReprice": re-price instead, which re-checks it).
 */
export async function setFavoriteShared(adminId: string, rawItemId: string, on: unknown, seenStatus: unknown, now = new Date()): Promise<ShopChangeResult> {
  const admin = normalizeObjectId(adminId);
  const id = normalizeObjectId(rawItemId);
  const seen = z.enum(["active", "hidden", "archived"]).safeParse(seenStatus);
  if (!admin || !id || typeof on !== "boolean" || !seen.success) return { ok: false, error: "invalid" };
  await connectDb();
  const houseId = await getHouseStoreId();
  if (!houseId) return { ok: false, error: "notFound" };
  const it = await Item.findOne({ _id: id, storeId: houseId, ...PUBLIC() }).select("status favorite.checkedAt favorite.flagReason").lean<{ status: string; favorite: { checkedAt?: Date; flagReason?: string } }>();
  if (!it) return { ok: false, error: "notFound" };
  if (it.status !== seen.data || (on ? it.status !== "archived" : it.status === "archived")) return { ok: false, error: "changed" };
  if (on && (it.favorite.flagReason || isListingStale(it.favorite.checkedAt, now))) return { ok: false, error: "needsReprice" };
  const to = on ? "active" : "archived";
  return withTransaction(async (session) => {
    const r = await Item.updateOne({ _id: id, storeId: houseId, status: seen.data, ...PUBLIC() }, { $set: { status: to } }, { session });
    if (r.modifiedCount !== 1) return { ok: false, error: "changed" } as const;
    await AuditLog.create([{ actorUserId: admin, action: "shop.share", targetType: "item", targetId: id, details: { from: seen.data, to, on } }], { session });
    return { ok: true } as const;
  });
}

/**
 * Re-price a public item (after the daily re-check flagged it, or any time): the admin checked the retailer page
 * (in stock + a recent recall check). Compare-and-set on the price the admin's page showed. A flagged item is shown
 * again; an un-shared one stays un-shared (sharing is its own decision). The price may go up or down here: it is a
 * HUMAN check. Wish-list rows already made keep their own price.
 */
export async function repriceFavorite(adminId: string, rawItemId: string, raw: unknown, now = new Date()): Promise<ShopChangeResult & { priceCents?: number }> {
  const admin = normalizeObjectId(adminId);
  const id = normalizeObjectId(rawItemId);
  const parsed = favoriteRepriceSchema.safeParse(raw);
  if (!admin || !id || !parsed.success) return { ok: false, error: "invalid" };
  const v = parsed.data;
  if (!recallCheckIsRecent(v.recallCheckedOn, now)) return { ok: false, error: "recallCheck" };
  await connectDb();
  const houseId = await getHouseStoreId();
  if (!houseId) return { ok: false, error: "notFound" };
  const it = await Item.findOne({ _id: id, storeId: houseId, ...PUBLIC() }).select("status priceCents").lean<{ status: ItemStatus; priceCents: number }>();
  if (!it) return { ok: false, error: "notFound" };
  if (it.priceCents !== v.seenPriceCents) return { ok: false, error: "changed" };
  const priceCents = photoGiftPriceCents(v.listPriceCents, v.taxShipCents);
  const toStatus = it.status === "hidden" ? "active" : it.status;
  return withTransaction(async (session) => {
    const r = await Item.updateOne(
      { _id: id, storeId: houseId, status: it.status, priceCents: v.seenPriceCents, ...PUBLIC() },
      {
        $set: { priceCents, inventory: FAVORITE_STOCK, status: toStatus, "favorite.checkedAt": now, "favorite.listPriceCents": v.listPriceCents, "favorite.taxShipCents": v.taxShipCents, "favorite.bufferBps": PHOTO_GIFT_BUFFER_BPS, "favorite.failCount": 0 },
        $unset: { "favorite.flagReason": "", "favorite.flaggedAt": "" },
      },
      { session, runValidators: true },
    );
    if (r.modifiedCount !== 1) return { ok: false, error: "changed" } as const;
    await AuditLog.create(
      [{ actorUserId: admin, action: "shop.reprice", targetType: "item", targetId: id, details: { via: "admin", from: v.seenPriceCents, to: priceCents, listPriceCents: v.listPriceCents, taxShipCents: v.taxShipCents, fromStatus: it.status, toStatus, inStock: v.inStock, recallCheckedOn: v.recallCheckedOn } }],
      { session },
    );
    return { ok: true, priceCents } as const;
  });
}

// ── The daily re-check (family app /api/cron/money) ──────────────────────────────────────────────────────────────

export type RecheckTotals = { skipped?: "seasonNotOpen" | "switchOff"; checked: number; fresh: number; retry: number; hidden: number; changed: number; left: number };

/** Total time the job may spend on re-checks per run (the whole cron has 300 s; money steps come first). */
const RECHECK_TIME_BUDGET_MS = 90_000;
/** Don't START a re-check with less time than this left in the budget (a normal page check takes ~10-30 s). */
const RECHECK_MIN_START_MS = 20_000;

/**
 * Daily, cost-capped (FAVORITE_RECHECK_PER_RUN pages, a time budget): every SHARED public item whose last check is
 * older than FAVORITE_RECHECK_DAYS gets its own product page fetched (web fetch only). recheckVerdict decides:
 * fresh → only the check date moves (NEVER the price); over the stored price / out of stock / FAVORITE_RECHECK_MAX_FAILS
 * failed fetches in a row → HIDDEN + flagged for the admin's re-price; one failure → tried again tomorrow. Wish-list
 * rows already made are never touched (they follow the S5 re-price / substitute rules at buying time). Each check is
 * audited (shop.recheck: verdict + cents, no links). Only while the season is open and the switch is on (no adds
 * otherwise, so no money is spent). `itemIds` limits it (E2E on a shared dev database).
 */
export async function recheckFavorites(now = new Date(), { client, itemIds, limit = FAVORITE_RECHECK_PER_RUN, timeBudgetMs = RECHECK_TIME_BUDGET_MS }: { client?: VisionMessagesClient; itemIds?: string[]; limit?: number; timeBudgetMs?: number } = {}): Promise<RecheckTotals> {
  const totals: RecheckTotals = { checked: 0, fresh: 0, retry: 0, hidden: 0, changed: 0, left: 0 };
  await connectDb();
  const season = await getSeasonState(now);
  if (season.phase !== "open") return { ...totals, skipped: "seasonNotOpen" };
  if (!(await photoGiftsSwitchOn())) return { ...totals, skipped: "switchOff" };
  const houseId = await getHouseStoreId();
  if (!houseId) return totals;
  const filter = {
    storeId: houseId,
    seasonYear: season.year,
    status: "active" as const,
    ...PUBLIC(),
    "favorite.checkedAt": trusted({ $lt: daysAgo(now, FAVORITE_RECHECK_DAYS) }),
    ...(itemIds ? { _id: trusted({ $in: itemIds }) } : {}),
  };
  const cap = Math.max(0, Math.min(Math.floor(limit) || 0, FAVORITE_RECHECK_PER_RUN));
  // Mongo reads .limit(0) as "no limit": a zero budget must mean NO pages fetched (each one costs an API call).
  if (cap === 0) return totals;
  const rows = await Item.find(filter)
    .sort({ "favorite.checkedAt": 1, _id: 1 })
    .limit(cap)
    .select("name retailer productUrl priceCents favorite.checkedAt favorite.taxShipCents favorite.failCount")
    .lean<{ _id: unknown; name: string; retailer?: string; productUrl?: string; priceCents: number; favorite: { checkedAt: Date; taxShipCents?: number; failCount?: number } }[]>();
  const started = Date.now();
  for (let i = 0; i < rows.length; i++) {
    const it = rows[i]!;
    // S6 review: the budget bounds the WHOLE step, not just when an item may start. Each fetch gets only the time
    // that is left (recheckListing totalTimeoutMs), and an item is not started with less than RECHECK_MIN_START_MS
    // left: a fetch cut that short would likely "fail" and count against a listing that is fine.
    const remaining = timeBudgetMs - (Date.now() - started);
    if (remaining <= 0 || remaining < Math.min(RECHECK_MIN_START_MS, timeBudgetMs / 2)) {
      totals.left = rows.length - i;
      break;
    }
    const id = String(it._id);
    const failsBefore = it.favorite.failCount ?? 0;
    // A row with a broken retailer/link can't be fetched: that is a failed check (never sent anywhere).
    const reading =
      isRetailerId(it.retailer) && it.productUrl
        ? await recheckListing({ retailer: it.retailer, url: it.productUrl, title: it.name }, { client, totalTimeoutMs: remaining })
        : ({ kind: "failed" } as const);
    const verdict = recheckVerdict({ priceCents: it.priceCents, taxShipCents: it.favorite.taxShipCents ?? 0 }, reading, failsBefore, FAVORITE_RECHECK_MAX_FAILS);
    const seenCents = reading.kind === "read" ? reading.priceCents : null;
    totals.checked += 1;
    const failed = verdict === "retry" || verdict === "fetch_failed";
    const update =
      verdict === "fresh"
        ? { $set: { "favorite.checkedAt": now, "favorite.failCount": 0, ...(seenCents !== null ? { "favorite.lastSeenCents": seenCents } : {}) } }
        : verdict === "retry"
          ? { $set: { "favorite.failCount": failsBefore + 1 } }
          : {
              $set: {
                status: "hidden",
                "favorite.flagReason": verdict as FavoriteFlagReason,
                "favorite.flaggedAt": now,
                "favorite.failCount": failed ? failsBefore + 1 : failsBefore,
                ...(seenCents !== null ? { "favorite.lastSeenCents": seenCents } : {}),
              },
            };
    // Compare-and-set on what we read: an admin re-pricing or un-sharing meanwhile wins (counted as "changed").
    const done = await withTransaction(async (session) => {
      const r = await Item.updateOne({ _id: id, status: "active", priceCents: it.priceCents, "favorite.checkedAt": it.favorite.checkedAt, ...PUBLIC() }, update, { session, runValidators: true });
      if (r.modifiedCount !== 1) return false;
      await AuditLog.create([{ action: "shop.recheck", targetType: "item", targetId: id, details: { verdict, seenCents, priceCents: it.priceCents, failCount: failed ? failsBefore + 1 : 0 } }], { session });
      return true;
    });
    if (!done) totals.changed += 1;
    else if (verdict === "fresh") totals.fresh += 1;
    else if (verdict === "retry") totals.retry += 1;
    else totals.hidden += 1;
  }
  return totals;
}

/** The age grade an approved photo request gives its public listing ("unknown" = none). */
export const listingAgeGrade = (g: string | undefined | null): PhotoAiAgeGrade | null =>
  g && g !== "unknown" && (PHOTO_AI_AGE_GRADES as readonly string[]).includes(g) ? (g as PhotoAiAgeGrade) : null;
