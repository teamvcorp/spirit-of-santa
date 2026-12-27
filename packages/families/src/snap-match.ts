/**
 * Snap a Gift: the BARCODE MATCH (docs/plans/upc-match.md Part B). SERVER-ONLY.
 *
 * Owner's rule (2026-12-25): "when a toy is added to the gift shop it stays there, snap gift follow same rules as
 * others: if points are available it goes on their wish list, when paid it gets ordered and sent to Santa's
 * warehouse." So: a child snaps a BARCODE, and that number is already saved on a toy in the Elf Shop → the snap is
 * treated as that child tapping "Add" on that Kids' favorite. No admin step, no confirm tap, no new private item, no
 * request row. Everything else about the toy (price, safety checks, recall check) was decided by a person when the toy
 * was put in the shop and the number was saved on it (Part A: admin-only binding).
 *
 * HOW it stays safe, in three layers:
 *  1. `mayMatchBarcode` (@repo/lib/photo-gifts, pure): barcode button + season open + snap window open + NOT an early
 *     snap + a number with a right check digit. Anything else → no shortcut.
 *  2. `findShopItemByBarcode` (./elf-shop.ts): EXACTLY ONE public Elf Shop item of this season holds the number, and
 *     it is on sale and in stock. Two holders, none, hidden, un-shared, sold out → no shortcut.
 *  3. The add is the wish-list engine's ORDINARY Kids' favorite path, `addToList` (not a copy of it): backed Christmas
 *     Magic covers price + wrapping, the parent's maximum, the gift limit (slots), one product one slot, the season,
 *     the price check before a gift is secured. The only difference is a STRICTER gate (`snapMatchGate`), read inside
 *     the engine's transaction.
 *
 * FAIL CLOSED: "no shortcut" (null) is never an error for the child. The caller (submitSnap) then saves today's
 * `pending_admin` request exactly as before, so a bug or an outage here can never lose a snap.
 *
 * What is stored for a match: the wish row (an ordinary Kids' favorite row) and ONE audit row. No request, no barcode
 * number, no AI text about the child's picture. The public item never points back at a child.
 */
import "server-only";
import { ownFamilyId, type Parent } from "@repo/auth/family-owner";
import { AuditLog, connectDb, type DbSession, Item, Kid, PhotoGiftRequest, trusted, WishListItem } from "@repo/db";
import { barcodeMatchOutcome, hasCurrentSnapConsent, mayMatchBarcode, PHOTO_GIFT_OPEN_STATUSES, snapSeason, type SnapConsentRecord } from "@repo/lib/photo-gifts";
import { getHouseStoreId } from "@repo/stores/house-store";
import { getSeasonState } from "@repo/stores/season";
import { addToList, type AddResult, type FavoriteGate } from "@repo/wishlists/engine";
import { CAP_STATUSES } from "@repo/wishlists/rules";
import { favoriteGate, findShopItemByBarcode } from "./elf-shop.ts";
import { emailParentGift } from "./photo-gift-admin.ts";

/**
 * What the child's snap screen is told about a match. FIXED kinds only, plus the Elf Shop item's own public name
 * (admin-typed; the gift browser already shows it to every family). Never the AI's words, never the barcode number.
 *  - added:  the toy is on the wish list now. `waitingForPrice` = it holds all its Christmas Magic but waits for a
 *            price check before it is secured (soft prices rule 7), so the page says "checking the price";
 *  - listed: it was already on the list, or a request for the same barcode is already on its way. Nothing stored;
 *  - inShop: the toy is known, but it cannot go on the list right now for an ORDINARY reason (not enough backed
 *            Christmas Magic, over the parent's maximum, list full). Nothing stored; the page links to the toy's
 *            existing gift page, which explains why and has the Add button.
 */
export type SnapMatch =
  | { kind: "added"; itemId: string; name: string; nameEs: string | null; waitingForPrice: boolean }
  | { kind: "listed" }
  | { kind: "inShop"; itemId: string; name: string; nameEs: string | null; /** the list was full (server-side only: gives the daily try back) */ listFull?: boolean };

/**
 * The gate for a matched add, run INSIDE the engine's add transaction (after the kid write, so a parent's opt-out or
 * another add at the same moment conflicts and retries). READ-ONLY, like every gate: the engine may still refuse
 * after it (list full, not enough Christmas Magic), and a refusal commits the transaction.
 *
 * It is the ordinary Kids' favorite gate PLUS two things an ordinary tap does not need:
 *  1. `favoriteGate`: the Snap a Gift kill switch is on, and the item is still an active public listing;
 *  2. the item STILL carries this barcode (an admin may have removed a wrong number during the AI call);
 *  3. the parent's Snap a Gift opt-in for THIS child is to the CURRENT wording (`hasCurrentSnapConsent`). The add
 *     came from a snap, so it needs the snap consent; a plain tap in the gift browser does not.
 * false → the engine answers "itemUnavailable", nothing is added, and the snap takes the normal path, whose own
 * transaction then gives the child the right answer ("Snap a Gift isn't turned on").
 */
export function snapMatchGate(upc: string): FavoriteGate {
  return async (ctx) => {
    if (!(await favoriteGate(ctx))) return false;
    if (!(await Item.exists({ _id: ctx.itemId, upc }).session(ctx.session))) return false;
    const kid = await Kid.findOne({ _id: ctx.kidId }).select("photoGifts").session(ctx.session).lean<{ photoGifts?: SnapConsentRecord }>();
    return hasCurrentSnapConsent(kid?.photoGifts);
  };
}

/**
 * Has this child ALREADY asked for this barcode this season? True when a request with the same checked number is
 * still on its way (waiting for the elves, for the parent, or for Christmas Magic), or became a gift that is still on
 * the list. Then the snap answers "already on your list or on its way" and nothing is added or stored.
 *
 * Teaching note: why this is needed although the engine has its own duplicate check. The engine matches a child's
 * private copy to the public toy by `productKey` (the retailer link). A request the elves have NOT priced yet has no
 * item and no key, and a copy bought from another retailer has another key. The barcode is the one thing both sides
 * share, and Spirit of Santa buys these gifts with real money, so the same toy twice must be stopped here.
 * (A gift the parent removed again does not count: its wish row is no longer in a list status.)
 * Rides the existing `{ kidId, seasonYear, status }` index: no new index.
 */
export async function alreadyAsked(kidId: string, seasonYear: number, upc: string, { url, key, session = null }: { /** or: this very page */ url?: string; /** or: the same product at one of our stores (one toy has many links) */ key?: string | null; session?: DbSession | null } = {}): Promise<boolean> {
  const same = [...(upc ? [{ "ai.upc": upc }] : []), ...(url ? [{ "page.url": url }] : []), ...(key ? [{ "page.productKey": key }] : [])];
  if (same.length === 0) return false;
  const rows = await PhotoGiftRequest.find({ kidId, seasonYear, $or: same, status: trusted({ $in: [...PHOTO_GIFT_OPEN_STATUSES, "added"] }) })
    .limit(20)
    .select("status wishListItemId")
    .session(session)
    .lean<{ status: string; wishListItemId?: unknown }[]>();
  if (rows.some((r) => r.status !== "added")) return true;
  const wishIds = rows.flatMap((r) => (r.wishListItemId ? [String(r.wishListItemId)] : []));
  if (wishIds.length === 0) return false;
  return !!(await WishListItem.exists({ _id: trusted({ $in: wishIds }), kidId, status: trusted({ $in: [...CAP_STATUSES] }) }).session(session));
}

/**
 * Called by submitSnap BEFORE a request is saved. `upc` was checked once already; `mayMatchBarcode` checks it again.
 * → a SnapMatch (the snap is finished: the caller must NOT save a request), or null (save the request as before).
 *
 * TWO halves with different failure rules, and the order matters:
 *  A. BEFORE the add: one try/catch that turns ANY error into null. The snap then goes to the admin queue.
 *  B. AFTER a successful add: the audit row and the parent's email each have their OWN try/catch and can NEVER turn
 *     the answer into null. The gift is already on the list; a null here would save a request for the same toy too.
 *
 * Teaching note: the audit row is written right AFTER the add, not inside its transaction, because the engine has no
 * success hook for a public item and this slice does not edit the engine (its money and slot logic stays in one
 * place). The wish row itself is the record; if the audit write fails it is logged, and the gift stays.
 */
export async function tryBarcodeMatch(parent: Parent, v: { kidId: string; upc: unknown; now: Date }): Promise<SnapMatch | null> {
  let found: { id: string; name: string; nameEs: string | null };
  let res: AddResult;
  let seasonYear: number;
  try {
    await connectDb();
    const season = await getSeasonState(v.now);
    const win = snapSeason(season, v.now);
    const upc = mayMatchBarcode({ phase: season.phase, open: win.open, early: win.early, upc: v.upc });
    if (!upc) return null;
    seasonYear = season.year;
    const houseId = await getHouseStoreId();
    if (!houseId) return null;
    const item = await findShopItemByBarcode(houseId, seasonYear, upc);
    if (!item) return null;
    found = item;
    if (await alreadyAsked(v.kidId, seasonYear, upc)) return { kind: "listed" };
    // THE ordinary Kids' favorite add. It re-checks the family, the child, the season, the item and every money and
    // slot rule in ONE transaction; the gate adds the switch, the barcode and the consent.
    res = await addToList(parent, v.kidId, found.id, v.now, { favoriteGate: snapMatchGate(upc) });
  } catch (e) {
    // Name only: never the number, the child or the item in a log line.
    console.error("[snap-match] no shortcut, the snap goes to the elves:", e instanceof Error ? e.name : "unknown");
    return null;
  }

  // The pure table (@repo/lib/photo-gifts): which engine answers are a match outcome, and which mean "normal path".
  const outcome = barcodeMatchOutcome(res);
  if (outcome === null) return null;
  if (outcome === "listed") return { kind: "listed" };
  if (outcome === "inShop" || !res.ok) return { kind: "inShop", itemId: found.id, name: found.name, nameEs: found.nameEs, ...(!res.ok && res.error === "cap" ? { listFull: true } : {}) };

  // ── B. The gift IS on the list. Nothing below may throw or return null. ──────────────────────────────────────────
  const waitingForPrice = res.waitingForPrice === true;
  try {
    // Ids, enums and booleans only (owner rule): never the barcode number, never the AI's words.
    await AuditLog.create({
      actorUserId: parent.id,
      action: "photo_gift.match",
      targetType: "kid",
      targetId: v.kidId,
      details: { outcome: "added", itemId: found.id, wishListItemId: res.wishListItemId, seasonYear, barcode: true, waitingForPrice },
    });
  } catch (e) {
    console.error("[snap-match] audit row failed (the gift stays on the list):", e instanceof Error ? e.name : "unknown");
  }
  try {
    // The SAME "gift added" email an approved snap sends. Its own key (the wish row), so it is sent once.
    const familyId = await ownFamilyId(parent);
    if (familyId) await emailParentGift({ familyId, kidId: v.kidId, itemId: found.id, template: "photoGiftAdded", idempotencyKey: `photoGiftAdded/match/${res.wishListItemId}` });
  } catch (e) {
    console.error("[snap-match] photoGiftAdded email failed:", e instanceof Error ? e.name : "unknown");
  }
  return { kind: "added", itemId: found.id, name: found.name, nameEs: found.nameEs, waitingForPrice };
}
