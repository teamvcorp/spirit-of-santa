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
 * Prices are SOFT (owner 2026-12-25, docs/plans/soft-prices.md): an item holds retailer OFFERS and its price is the
 * highest validated offer + the admin-set buffer, computed ONLY by @repo/lib/soft-price on the server (adminPrice here,
 * the price check in ./soft-price.ts). The price check may move a price up or down by at most 20% from the last
 * admin-confirmed price; further away it hides the item for the admin. A fully funded gift never changes.
 */
import "server-only";
import { z } from "zod";
import { hitRateLimit } from "@repo/auth/rate-limit";
import { AuditLog, connectDb, Item, Kid, trusted, WishListItem, withTransaction, type DbSession } from "@repo/db";
import type { ITEM_STATUSES } from "@repo/db";
import { neededCentipoints } from "@repo/lib/gift-cost";
import { normalizeObjectId } from "@repo/lib/ids";
import {
  FAVORITE_STOCK,
  PHOTO_GIFT_FIND_PER_ADMIN_HOUR,
  PHOTO_GIFT_FIND_PER_DAY,
  PHOTO_GIFT_IMAGE_TIMEOUT_MS,
  SOFT_PRICE_MAX_OFFERS,
} from "@repo/lib/limits";
import {
  addToShopSchema,
  favoriteRepriceSchema,
  isRetailerImageUrl,
  PHOTO_AI_AGE_GRADES,
  productKey as productKeyOf,
  recallCheckIsRecent,
  type FindCandidate,
  type PhotoAiAgeGrade,
  type RetailerId,
} from "@repo/lib/photo-gifts";
import { getPriceBuffer, photoGiftsSwitchOn } from "@repo/payments/settings";
import { deletePublicImage, ImageUploadError, uploadPublicImage, type StoredImage } from "@repo/storage/images";
import { MAX_IMAGE_BYTES } from "@repo/storage/image-rules";
import { fetchRemoteImage, RemoteImageError, type FetchLike } from "@repo/storage/remote-image";
import { getHouseStoreId } from "@repo/stores/house-store";
import { shopAddSeason } from "@repo/stores/elf-shop-carry";
import { getSeasonState } from "@repo/stores/season";
import { findProduct, type VisionMessagesClient } from "@repo/vision";
import { backedAvailableCentipoints } from "@repo/wishlists/backing";
import type { FavoriteGate } from "@repo/wishlists/engine";
import type { PriceBuffer } from "@repo/lib/soft-price";
import { adminOffer, adminPrice, adminSoft, itemOffers, priceChanged, SOFT_FIELDS, type OfferRow, type SoftItem } from "./soft-price.ts";

const HOUR_SECONDS = 3600;
const DAY_SECONDS = 24 * HOUR_SECONDS;
type ItemStatus = (typeof ITEM_STATUSES)[number];
const isDuplicateKey = (e: unknown) => (e as { code?: number })?.code === 11000;
/** A PUBLIC house item (the filter every write here starts from; operators wrapped for sanitizeFilter). */
const PUBLIC = () => ({ privateForKidId: null, "favorite.source": trusted({ $exists: true }) });

// ── The add gate (kid side) ──────────────────────────────────────────────────────────────────────────────────────

/**
 * THE check a Kids' favorite must pass inside the engine's add transaction (READ-ONLY, like PhotoGiftGate): the kill
 * switch is on, and the item is still a shared public listing (a flagged one is "hidden", so it fails here).
 * Soft prices rule 8 (owner 2026-12-25): the old 14-day price-freshness part of this gate is GONE. Freshness is now
 * checked where the money is committed: a gift only LOCKS on a price validated within SOFT_PRICE_FUNDING_FRESH_HOURS
 * (engine allocateForKid: otherwise it waits for a priority price check). Safety attestations and the recall check
 * are separate rules and are unchanged.
 */
export const favoriteGate: FavoriteGate = async ({ session, itemId }) => {
  if (!(await photoGiftsSwitchOn(session))) return false;
  return !!(await Item.exists({ _id: itemId, status: "active", ...PUBLIC() }).session(session));
};

/**
 * The gift page's hint for a Kids' favorite (so the button explains itself before it is pressed; the engine re-checks
 * everything). Same order as the engine: the parent's max, then backed Christmas Magic. The CALLER checked the child
 * belongs to the signed-in parent. Read-only transaction (backing reads ledger + payments as one snapshot).
 */
export async function favoriteAddHint(kidId: string, priceCents: number, now = new Date(), wrapCents = 0): Promise<"overParentMax" | "notEnoughMagic" | null> {
  const id = normalizeObjectId(kidId);
  if (!id) return null;
  await connectDb();
  const kid = await Kid.findById(id).select("photoGiftMaxCents").lean<{ photoGiftMaxCents?: number | null }>();
  if (kid?.photoGiftMaxCents != null && priceCents > kid.photoGiftMaxCents) return "overParentMax";
  const backed = await withTransaction((s) => backedAvailableCentipoints(id, s, now));
  // The whole amount the gift needs: price part + the family's wrapping part (the engine's own sum, @repo/lib/gift-cost).
  return backed < neededCentipoints(priceCents, wrapCents) ? "notEnoughMagic" : null;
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
    /** The admin-set buffer the approval's price was computed with (read once, before the transaction). */
    buffer: PriceBuffer;
    ageGrade: PhotoAiAgeGrade | null;
    photo?: StoredImage;
    now: Date;
  },
): Promise<{ itemId: string; outcome: ShareOutcome }> {
  const listing = { checkedAt: v.now, listPriceCents: v.listPriceCents, taxShipCents: v.taxShipCents, bufferBps: v.buffer.bps, failCount: 0 };
  // Soft prices: the link the admin just checked is one OFFER of the public listing.
  const offer = adminOffer({ retailer: v.retailer, url: v.productUrl, listPriceCents: v.listPriceCents, taxShipCents: v.taxShipCents }, v.adminId, v.now);
  if (!offer) throw new FavoriteChanged();
  const existing = await Item.findOne({ storeId: v.houseId, seasonYear: v.seasonYear, productKey: v.key, ...PUBLIC() })
    .select(`${SOFT_FIELDS} photo.pathname`)
    .session(session)
    .lean<SoftItem & { status: ItemStatus; priceCents: number; photo?: { pathname?: string } | null }>();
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
          offers: [offer],
          soft: adminSoft(v.priceCents, v.now),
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
  // The listing may hold OTHER retailers' offers too: this approval refreshes the one for its own link (same product
  // key = same link) and the price is recomputed over all of them (highest validated + buffer), so a fresh human
  // check of the cheaper retailer never drops the price below a dearer validated offer.
  const before = await itemOffers(existing);
  const offers: OfferRow[] = before.some((o) => o.key === offer.key) ? before.map((o) => (o.key === offer.key ? offer : o)) : [offer, ...before].slice(0, SOFT_PRICE_MAX_OFFERS);
  const priced = adminPrice(offers, v.buffer, v.now);
  if (!priced) throw new FavoriteChanged();
  const r = await Item.updateOne(
    { _id: itemId, status: existing.status, priceCents: existing.priceCents },
    {
      $set: {
        priceCents: priced.priceCents,
        inventory: FAVORITE_STOCK,
        status: "active",
        offers,
        soft: adminSoft(priced.priceCents, v.now),
        "favorite.checkedAt": v.now,
        "favorite.listPriceCents": priced.listPriceCents,
        "favorite.taxShipCents": priced.taxShipCents,
        "favorite.bufferBps": v.buffer.bps,
        "favorite.failCount": 0,
        ...(existing.photo?.pathname || !v.photo ? {} : { photo: v.photo }),
      },
      $unset: { "favorite.flagReason": "", "favorite.flaggedAt": "" },
    },
    { session, runValidators: true },
  );
  // The daily re-check or another admin moved it between our read and this write: roll the whole approval back and
  // let approvePhotoGift answer "changed" (the admin reloads and approves again; nothing half-written).
  if (r.modifiedCount !== 1) throw new FavoriteChanged();
  await AuditLog.create(
    [{ actorUserId: v.adminId, action: "shop.reprice", targetType: "item", targetId: itemId, details: { via: "approve", requestId: v.requestId, from: existing.priceCents, to: priced.priceCents, fromStatus: existing.status, toStatus: "active" } }],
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
  // Soft prices: the admin's link is the item's first OFFER; the price = highest validated offer + the admin-set buffer.
  const buffer = await getPriceBuffer();
  const offer = adminOffer({ retailer: v.retailer, url: v.productUrl, listPriceCents: v.listPriceCents, taxShipCents: v.taxShipCents }, admin, now);
  const priced = offer ? adminPrice([offer], buffer, now) : null;
  if (!offer || !priced) return { ok: false, error: "invalid" };
  const priceCents = priced.priceCents;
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
            favorite: { source: "shop", checkedAt: now, listPriceCents: v.listPriceCents, taxShipCents: v.taxShipCents, bufferBps: buffer.bps, failCount: 0, addedBy: admin },
            offers: [offer],
            soft: adminSoft(priceCents, now),
          },
        ],
        { session },
      );
      const id = String(item!._id);
      await AuditLog.create(
        [{ actorUserId: admin, action: "shop.add", targetType: "item", targetId: id, details: { source: "shop", retailer: v.retailer, listPriceCents: v.listPriceCents, taxShipCents: v.taxShipCents, bufferBps: buffer.bps, bufferMinCents: buffer.minCents, priceCents, ageGrade: v.ageGrade, notBlocked: v.notBlocked, inStock: v.inStock, recallCheckedOn: v.recallCheckedOn, picture: !!pic.photo } }],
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

export type ShopChangeResult = { ok: true } | { ok: false; error: "notFound" | "changed" | "needsReprice" | "invalid" | "recallCheck" | "childrenWaiting" };

/**
 * Share on/off (owner: "Admin can untick 'Share as a Kids' favorite'"). Compare-and-set on the status the admin SAW.
 * Off: active/flagged → archived (gone from the gift browser at once; wish-list rows already made are untouched: they
 * are their own records with their own price). On: archived → active, only if no re-check flag and the price check is
 * still fresh (else "needsReprice": re-price instead, which re-checks it).
 */
export async function setFavoriteShared(adminId: string, rawItemId: string, on: unknown, seenStatus: unknown): Promise<ShopChangeResult> {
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
  // Rule 8: an old price check no longer blocks sharing (the price is checked when a gift is funded). A FLAGGED item
  // still needs the admin's price decision first.
  if (on && it.favorite.flagReason) return { ok: false, error: "needsReprice" };
  // A child whose gift of this item is still collecting or waiting for its price check would be stranded if the item
  // left the shop (a gift only locks while its item is shown). Settle the price first (accept / keep), then un-share.
  if (!on && (await WishListItem.exists({ itemId: id, soft: true, status: "active" }))) return { ok: false, error: "childrenWaiting" };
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
  const it = await Item.findOne({ _id: id, storeId: houseId, ...PUBLIC() }).select(SOFT_FIELDS).lean<SoftItem & { status: ItemStatus; priceCents: number }>();
  if (!it) return { ok: false, error: "notFound" };
  if (it.priceCents !== v.seenPriceCents) return { ok: false, error: "changed" };
  // Soft prices: the form re-prices the item's FIRST offer (the link the admin opens from this row). Offers of other
  // retailers stay as they are, and the price is the highest validated one of them all + the buffer. An offer the
  // last check could not validate (out of stock, third-party seller...) stays ignored until its own page is fine again.
  const before = await itemOffers(it);
  const first = before[0];
  const fresh = first ? adminOffer({ retailer: first.retailer, url: first.url, listPriceCents: v.listPriceCents, taxShipCents: v.taxShipCents }, admin, now) : null;
  const buffer = await getPriceBuffer();
  const offers = fresh ? [fresh, ...before.slice(1)] : [];
  const priced = adminPrice(offers, buffer, now);
  if (!fresh || !priced) return { ok: false, error: "invalid" };
  const priceCents = priced.priceCents;
  const toStatus = it.status === "hidden" ? "active" : it.status;
  const done = await withTransaction(async (session) => {
    const r = await Item.updateOne(
      { _id: id, storeId: houseId, status: it.status, priceCents: v.seenPriceCents, ...PUBLIC() },
      {
        $set: { priceCents, inventory: FAVORITE_STOCK, status: toStatus, offers, soft: adminSoft(priceCents, now), "favorite.checkedAt": now, "favorite.listPriceCents": priced.listPriceCents, "favorite.taxShipCents": priced.taxShipCents, "favorite.bufferBps": buffer.bps, "favorite.failCount": 0 },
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
  // P2: children saving for this item follow the new price (their gift may now fund, or need a little more).
  if (done.ok) await priceChanged(id, now);
  return done;
}

/** The age grade an approved photo request gives its public listing ("unknown" = none). */
export const listingAgeGrade = (g: string | undefined | null): PhotoAiAgeGrade | null =>
  g && g !== "unknown" && (PHOTO_AI_AGE_GRADES as readonly string[]).includes(g) ? (g as PhotoAiAgeGrade) : null;
