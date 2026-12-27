/**
 * Snap a Gift, step 3: a LINK to the present's page (docs/plans/snap-simple.md). SERVER-ONLY. Two senders, one service:
 * "Paste a link" on the child's page and the browser add-on.
 *
 *  - submitPageRequest:   the child asks → PageRequest "waiting" (no list slot, no Christmas Magic, admins can't see it).
 *  - parentPageRequests:  what waits for the parent (parent area, behind the PIN).
 *  - decidePageRequest:   the parent's yes → an ordinary Snap a Gift request for the elves. From there nothing is new.
 *
 * Same switch, parent permission, season window and list limit as a scanned barcode (snapStatus / snapBlock).
 * SECURITY: everything about the page comes from a browser we don't control, so only `cleanPageProduct` values are used,
 * and our server NEVER opens a child's link.
 */
import "server-only";
import { z } from "zod";
import { ownFamilyId, type Parent } from "@repo/auth/family-owner";
import { ipKey, takeRateLimit } from "@repo/auth/rate-limit";
import { AuditLog, connectDb, type DbSession, ensureLock, ExtensionDevice, Item, Kid, PageRequest, PhotoGiftRequest, ShopCandidate, takeLock, trusted, WishListItem, withTransaction } from "@repo/db";
import { normalizeObjectId } from "@repo/lib/ids";
import { PAGE_REQUEST_MAX_WAITING, PAGE_REQUEST_PER_FAMILY_DAY, PAGE_REQUEST_PER_IP_DAY, PAGE_REQUEST_PER_KID_DAY, PAGE_REQUEST_RETENTION_DAYS } from "@repo/lib/limits";
import { cleanPageProduct, cleanPageText, pageRequestInputSchema, linkNamesProduct, pageRequestsLock, titleFromUrl, type PageProduct, type PageRequestSource } from "@repo/lib/page-requests";
import { hasCurrentSnapConsent, PHOTO_AI_NAME_MAX, PHOTO_GIFT_TITLE_MAX, productUrlRetailer, snapSeason, type PhotoAiAgeGrade } from "@repo/lib/photo-gifts";
import { DAY_MS } from "@repo/lib/time";
import { getHouseStoreId } from "@repo/stores/house-store";
import { getSeasonState } from "@repo/stores/season";
import { CAP_STATUSES } from "@repo/wishlists/rules";
import { slotUse } from "@repo/wishlists/slots";
import { ownKid, snapBlock, snapStatus, type SnapBlock } from "./photo-gifts.ts";
import { alreadyAsked } from "./snap-match.ts";

const DAY_SECONDS = 24 * 3600;

export type PageRequestError = "notFound" | "badLink" | "limit" | "tooManyWaiting" | SnapBlock;
export type PageRequestResult =
  | { ok: true; kind: "sent" | /** already on its way */ "listed" }
  /** The toy is in our Elf Shop: nothing is saved, the child adds it there. Public, admin-typed names. */
  | { ok: true; kind: "inShop"; itemId: string; name: string; nameEs: string | null }
  | { ok: false; error: PageRequestError };

/** The Elf Shop toy with this store link or barcode, on sale now. Two different answers = no answer (a person decides). */
async function shopItemFor(page: PageProduct, seasonYear: number): Promise<{ id: string; name: string; nameEs: string | null } | null> {
  const same = [...(page.productKey ? [{ productKey: page.productKey }] : []), ...(page.upc ? [{ upc: page.upc }] : [])];
  const storeId = same.length > 0 ? await getHouseStoreId() : null;
  if (!storeId) return null;
  const rows = await Item.find({ storeId, seasonYear, status: "active", inventory: trusted({ $gt: 0 }), privateForKidId: null, $or: same })
    .limit(2)
    .select("name nameEs")
    .lean<{ _id: unknown; name: string; nameEs?: string | null }[]>();
  return rows.length === 1 ? { id: String(rows[0]!._id), name: rows[0]!.name, nameEs: rows[0]!.nameEs ?? null } : null;
}

/**
 * Is this present already on its way for this child, by barcode or by link? `url` = null when the cleaned link no
 * longer says which product it is (linkNamesProduct): then only the barcode can answer.
 */
async function alreadyOnItsWay(kidId: string, seasonYear: number, { url, key, upc }: { url: string | null; key: string | null; upc: string | null }): Promise<boolean> {
  const same = [...(url ? [{ "page.url": url }] : []), ...(key ? [{ "page.productKey": key }] : []), ...(upc ? [{ "page.upc": upc }] : [])];
  if (same.length > 0 && (await PageRequest.exists({ kidId, seasonYear, status: "waiting", $or: same }))) return true;
  return alreadyAsked(kidId, seasonYear, upc ?? "", { ...(url ? { url } : {}), key });
}

/** Is the shop's own toy (same store link or barcode) on this child's list already? For the parent's yes. */
async function toyOnList(kidId: string, seasonYear: number, page: { productKey?: string | null; upc?: string | null }, session: DbSession): Promise<boolean> {
  const same = [...(page.productKey ? [{ productKey: page.productKey }] : []), ...(page.upc ? [{ upc: page.upc }] : [])];
  const storeId = same.length > 0 ? await getHouseStoreId() : null;
  if (!storeId) return false;
  const items = await Item.find({ storeId, seasonYear, $or: same }).select("_id").session(session).lean<{ _id: unknown }[]>();
  return items.length > 0 && !!(await WishListItem.exists({ kidId, seasonYear, itemId: trusted({ $in: items.map((i) => String(i._id)) }), status: trusted({ $in: [...CAP_STATUSES] }) }).session(session));
}

/**
 * The child sends a link. `raw` = the message as it arrived (checked here with the strict schema). `kidIds` = the add-on
 * may only ask for the children its browser was linked for.
 */
export async function submitPageRequest(
  parent: Parent,
  raw: unknown,
  { ip, source, deviceId, kidIds, now = new Date() }: { ip: string; source: PageRequestSource; deviceId?: string; kidIds?: string[]; now?: Date },
): Promise<PageRequestResult> {
  const parsed = pageRequestInputSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "badLink" };
  if (kidIds && !kidIds.includes(parsed.data.kidId)) return { ok: false, error: "notFound" };
  const own = await ownKid(parent, parsed.data.kidId);
  if (!own) return { ok: false, error: "notFound" };
  const { kidId, fid } = own;
  const status = await snapStatus(parent, kidId, now);
  if (!status) return { ok: false, error: "notFound" };
  // "tooMany" (the elves are busy with 2) doesn't stop a link: it waits for the parent first.
  if (status.block && status.block !== "tooMany") return { ok: false, error: status.block };
  const page = cleanPageProduct(parsed.data);
  if (!page) return { ok: false, error: "badLink" };

  // A retry of the same tap: the first answer again, without using up a try.
  if (await PageRequest.exists({ kidId, clientRequestId: parsed.data.clientRequestId })) return { ok: true, kind: "sent" };
  const taken: { undo: () => Promise<void> }[] = [];
  for (const [key, limit] of [
    [`page:kid:${kidId}`, PAGE_REQUEST_PER_KID_DAY],
    [`page:family:${fid}`, PAGE_REQUEST_PER_FAMILY_DAY],
    [`page:ip:${ipKey(ip)}`, PAGE_REQUEST_PER_IP_DAY],
  ] as const) {
    const t = await takeRateLimit(key, limit, DAY_SECONDS);
    taken.push(t);
    if (!t.ok) {
      for (const u of taken) await u.undo();
      return { ok: false, error: "limit" };
    }
  }

  const season = await getSeasonState(now);
  const win = snapSeason(season, now);
  // The gift pages are closed in the early window, so a link to one would lead nowhere: then it is a normal request.
  const item = season.phase === "open" ? await shopItemFor(page, season.year) : null;
  if (item) return { ok: true, kind: "inShop", itemId: item.id, name: item.name, nameEs: item.nameEs };

  // Our private "Toys to check" list may know this very product already: fill in what the page didn't say.
  const known = page.productKey ? await ShopCandidate.findById(page.productKey).select("name imageUrl").lean<{ name: string; imageUrl?: string }>() : null;
  const title = page.title || cleanPageText(known?.name, PHOTO_GIFT_TITLE_MAX) || titleFromUrl(page.url);
  const priceCents = page.priceCents; // only what the PAGE said: the parent reads it as such (our list's price may be old)
  const imageUrl = page.imageUrl ?? known?.imageUrl ?? null;

  const named = linkNamesProduct(parsed.data.url, page.url, parsed.data.linkCut);
  const lock = pageRequestsLock(fid);
  await ensureLock(lock);
  return withTransaction(async (session): Promise<PageRequestResult> => {
    // The lock makes "is it there already?" + "save it" one step for this family, and a child being deleted waits.
    await takeLock(lock, session);
    // Again, now that nobody else can change them: the child, the parent's permission and the linked browser.
    const again = await ownKid(parent, kidId, session);
    if (!again) return { ok: false, error: "notFound" };
    if (!hasCurrentSnapConsent(again.kid.photoGifts)) return { ok: false, error: "off" };
    if (deviceId && !(await ExtensionDevice.exists({ _id: deviceId, familyId: fid, kidIds: kidId }).session(session))) return { ok: false, error: "notFound" };
    if (await PageRequest.exists({ kidId, clientRequestId: parsed.data.clientRequestId }).session(session)) return { ok: true, kind: "sent" };
    if (await alreadyOnItsWay(kidId, win.seasonYear, named ? { url: page.url, key: page.productKey, upc: page.upc } : { url: null, key: null, upc: page.upc })) return { ok: true, kind: "listed" };
    if ((await PageRequest.countDocuments({ kidId, status: "waiting" }).session(session)) >= PAGE_REQUEST_MAX_WAITING) return { ok: false, error: "tooManyWaiting" };
    const [r] = await PageRequest.create(
      [
        {
          familyId: fid,
          kidId,
          seasonYear: win.seasonYear,
          source,
          ...(deviceId ? { deviceId } : {}),
          clientRequestId: parsed.data.clientRequestId,
          page: { url: page.url, host: page.host, title, ...(page.productKey ? { productKey: page.productKey } : {}), ...(priceCents ? { priceCents } : {}), ...(page.upc ? { upc: page.upc } : {}), ...(imageUrl ? { imageUrl } : {}) },
        },
      ],
      { session },
    );
    // Ids and enums only: never the link or the title.
    await AuditLog.create([{ actorUserId: parent.id, action: "page_request.submit", targetType: "page_request", targetId: String(r!._id), details: { kidId, source, seasonYear: win.seasonYear } }], { session });
    return { ok: true, kind: "sent" };
  });
}

export type ParentPageRequest = { id: string; kidName: string; title: string; url: string; host: string; priceCents: number | null; upc: string | null };

/** Links waiting for this parent's yes or no, oldest first. */
export async function parentPageRequests(parent: Parent): Promise<ParentPageRequest[]> {
  const fid = await ownFamilyId(parent);
  if (!fid) return [];
  await connectDb();
  const rows = await PageRequest.find({ familyId: fid, status: "waiting" }).sort({ createdAt: 1 }).limit(50).select("kidId page").lean<{ _id: unknown; kidId: unknown; page: { url: string; host: string; title?: string; priceCents?: number; upc?: string } }[]>();
  if (rows.length === 0) return [];
  const kids = await Kid.find({ familyId: fid, archivedAt: null }).select("firstName").lean<{ _id: unknown; firstName: string }[]>();
  const names = new Map(kids.map((k) => [String(k._id), k.firstName]));
  return rows
    .filter((r) => names.has(String(r.kidId)))
    .map((r) => ({ id: String(r._id), kidName: names.get(String(r.kidId))!, title: r.page.title ?? "", url: r.page.url, host: r.page.host, priceCents: r.page.priceCents ?? null, upc: r.page.upc ?? null }));
}

export const pageDecisionSchema = z.object({ yes: z.boolean(), title: z.string().max(500) });
export type PageDecisionResult = { ok: true } | { ok: false; error: "notFound" | "changed" | "title" | /** asked for or listed another way meanwhile */ "already" | SnapBlock };

/**
 * The parent's answer (CALLER checks the PIN). Yes needs a name for the present (the parent can correct it) and makes
 * the Snap a Gift request in the SAME transaction, re-checking permission, season and list room. For one of our own
 * stores the link itself becomes the ready-made "Buy from this store" choice, so the elves don't have to search.
 */
export async function decidePageRequest(parent: Parent, rawId: string, raw: unknown, now = new Date()): Promise<PageDecisionResult> {
  const id = normalizeObjectId(rawId);
  const parsed = pageDecisionSchema.safeParse(raw);
  const fid = await ownFamilyId(parent);
  if (!id || !fid || !parsed.success) return { ok: false, error: "notFound" };
  const { yes } = parsed.data;
  const title = cleanPageText(parsed.data.title, PHOTO_GIFT_TITLE_MAX);
  if (yes && !title) return { ok: false, error: "title" };
  await connectDb();
  const season = await getSeasonState(now);
  const win = snapSeason(season, now);
  const lock = pageRequestsLock(fid);
  await ensureLock(lock);
  return withTransaction(async (session): Promise<PageDecisionResult> => {
    await takeLock(lock, session);
    const row = await PageRequest.findOne({ _id: id, familyId: fid }).session(session).lean();
    if (!row) return { ok: false, error: "notFound" };
    if (row.status !== "waiting") return { ok: false, error: "changed" };
    const kidId = String(row.kidId);
    let photoGiftRequestId: string | undefined;
    if (yes) {
      const own = await ownKid(parent, kidId, session);
      if (!own) return { ok: false, error: "notFound" };
      // Writing the kid makes a wish-list add at the same moment conflict and retry, so the list limit can't be passed.
      await Kid.updateOne({ _id: kidId }, { $set: { wishListChangedAt: now } }, { session });
      const block = await snapBlock(own.kid, { ...win, open: win.open && row.seasonYear === win.seasonYear }, await slotUse(kidId, win.seasonYear, { session }), session);
      if (block) return { ok: false, error: block };
      const p = row.page;
      // While the link waited, the child may have scanned the same toy or added it from the shop. We buy with real
      // money, so never twice. (The link itself was checked when it was sent.)
      if ((await alreadyAsked(kidId, row.seasonYear, p.upc ?? "", { key: p.productKey, session })) || (await toyOnList(kidId, row.seasonYear, p, session))) return { ok: false, error: "already" };
      const known = p.productKey ? await ShopCandidate.findById(p.productKey).select("ageGrade priceCents").session(session).lean<{ ageGrade?: PhotoAiAgeGrade; priceCents?: number }>() : null;
      const retailer = productUrlRetailer(p.url);
      const [made] = await PhotoGiftRequest.create(
        [
          {
            familyId: fid,
            kidId,
            seasonYear: row.seasonYear,
            status: "pending_admin",
            ai: { category: "other", screenPhoto: false, brand: "", productName: cleanPageText(title, PHOTO_AI_NAME_MAX), visibleIdentifiers: [], ...(p.upc ? { upc: p.upc } : {}), ageGrade: known?.ageGrade ?? "unknown", confidence: "high" },
            page: { url: p.url, host: p.host, ...(p.productKey ? { productKey: p.productKey } : {}), ...(p.priceCents ? { priceCents: p.priceCents } : {}) },
            ...(retailer ? { search: { at: now, outcome: "ok", candidates: [{ retailer, url: p.url, title, priceCents: p.priceCents ?? known?.priceCents ?? null, imageUrl: p.imageUrl ?? null, inStock: null }] } } : {}),
          },
        ],
        { session },
      );
      photoGiftRequestId = String(made!._id);
    }
    await PageRequest.updateOne(
      { _id: id, status: "waiting" },
      { $set: { status: yes ? "approved" : "declined", decidedByUserId: parent.id, closedAt: now, purgeAt: new Date(now.getTime() + PAGE_REQUEST_RETENTION_DAYS * DAY_MS), ...(photoGiftRequestId ? { photoGiftRequestId } : {}) } },
      { session, runValidators: true },
    );
    await AuditLog.create([{ actorUserId: parent.id, action: yes ? "page_request.approve" : "page_request.decline", targetType: "page_request", targetId: id, details: { kidId, ...(photoGiftRequestId ? { photoGiftRequestId } : {}) } }], { session });
    return { ok: true };
  });
}
