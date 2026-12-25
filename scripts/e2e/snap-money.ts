/**
 * E2E for Snap a Gift S2 (money rules + engine photo mode), against the dev database. No dev server needed: the
 * engine is called directly, and money is seeded as ledger + Payment rows with chosen ages (the hold rule is about
 * how OLD a payment is, which a real webhook can't fake).
 *
 *   node --conditions=react-server --env-file=apps/family/.env.local scripts/e2e/snap-money.ts
 *
 * Part 1 PINS the ordinary kid add + parent surprise add (written before photo mode existed, must keep passing).
 * Part 2 proves photo mode: a child's own private item is added only through addPhotoGift with a passing gate (the
 * S5 request-status / opt-in / kill-switch check, faked here as a set of "ready" request ids), only when 7-day-old,
 * clean money covers it, and is then fully funded at once. The plain no-PIN kid tap (addToList = addGiftAction)
 * refuses every private item, even the child's own with plenty of backed Magic (S2 review regression).
 *
 * The season is frozen in December, so the script OPENS it in the *_dev database only (Season doc for this year)
 * and restores the saved document in `finally`. Refuses any database whose name doesn't end in _dev. Removes all
 * the data it creates.
 *
 * Part 3 (S6 review): one product, one slot BOTH ways (a Kids' favorite vs the child's own photo request for the same
 * toy; tryAddReady closes the request as already_listed), and the partner grid's "Most wished" order ignores parent
 * surprises and totals below the public minimum. Turns Snap a Gift ON (PlatformSettings), restored in finally.
 */
import { randomBytes } from "node:crypto";
import mongooseLib from "mongoose";
import { AuditLog, connectDb, Family, Item, Kid, Payment, PhotoGiftRequest, PlatformSettings, Season, Store, Transaction, trusted, User, WishListItem, withTransaction } from "@repo/db";
import { tryAddReady } from "@repo/families/photo-gift-admin";
import { PHOTO_GIFTS_CONSENT_VERSION } from "@repo/lib/photo-gifts";
import { calendarDateIn, getSeasonYear, isoDay } from "@repo/lib/season";
import { DAY_MS } from "@repo/lib/time";
import { ensureHouseStore, getHouseStoreId } from "@repo/stores/house-store";
import { getSeasonState } from "@repo/stores/season";
import { backedAvailableCentipoints } from "@repo/wishlists/backing";
import { browseGifts, parseGiftQuery } from "@repo/wishlists/catalog";
import { addPhotoGift, addSurprise, addToList, type FavoriteGate, type PhotoGiftGate } from "@repo/wishlists/engine";
import { ledgerProblems } from "@repo/wishlists/ledger-check";
import { makeChecks, noGiftWrap } from "./lib.ts";

const { check, report } = makeChecks();
const tag = randomBytes(4).toString("hex");
const year = getSeasonYear(new Date());
const oid = () => new mongooseLib.Types.ObjectId();
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
// Gift wrapping fee off for this run (its amounts are plain prices); put back last in `finally`. See lib.ts.
const restoreGiftWrap = await noGiftWrap();
await Store.init(); // the "one house store" unique index must exist before seeding

// ── Open the season (dev DB only; restored in finally) ───────────────────────────────────────────────────────────
const savedSeason = await Season.collection.findOne({ year });
const restoreSeason = async () => {
  await Season.collection.deleteOne({ year });
  if (savedSeason) await Season.collection.insertOne(savedSeason);
};
const inDays = (d: number) => isoDay(calendarDateIn(new Date(Date.now() + d * DAY_MS)));
await Season.collection.updateOne({ year }, { $set: { year, freezeDate: inDays(5), forceFrozen: false }, $unset: { closeDate: "" } }, { upsert: true });
if ((await getSeasonState()).phase !== "open") {
  await restoreSeason();
  throw new Error("could not open the season in the dev DB today (try again on another day)");
}

// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────────────────────────
const houseBefore = await getHouseStoreId();
const house = await ensureHouseStore();
const houseId = new mongooseLib.Types.ObjectId(house.storeId);
const users: mongooseLib.Types.ObjectId[] = [];
const fams: mongooseLib.Types.ObjectId[] = [];
const kids: mongooseLib.Types.ObjectId[] = [];
const itemIds: mongooseLib.Types.ObjectId[] = [];
const piIds: string[] = [];
const splitIds: mongooseLib.Types.ObjectId[] = [];
const reqIds: mongooseLib.Types.ObjectId[] = [];
const storeIds: mongooseLib.Types.ObjectId[] = [];
// Part 3 turns Snap a Gift ON (tryAddReady checks the switch): the settings document is saved and restored in finally.
const savedSettings = await PlatformSettings.collection.findOne({ key: "platform" });
const switchOn = () => PlatformSettings.collection.updateOne({ key: "platform" }, { $set: { key: "platform", photoGiftsEnabled: true } }, { upsert: true });
const restoreSettings = async () => {
  await PlatformSettings.collection.deleteOne({ key: "platform" });
  if (savedSettings) await PlatformSettings.collection.insertOne(savedSettings);
};

const mkFamily = async (name: string) => {
  const user = await User.create({ email: `e2e-snapm-${name}-${tag}@spiritofsanta.test`, passwordHash: "x".repeat(60), role: "parent", status: "active" });
  const family = await Family.create({ ownerUserId: user._id, familyName: `SnapM${name}${tag}`, consent: { version: "test", acceptedAt: new Date() } });
  await User.updateOne({ _id: user._id }, { $set: { familyId: family._id } });
  users.push(user._id);
  fams.push(family._id);
  return { family, parent: { id: String(user._id), familyId: String(family._id) } };
};
const registered = { status: "registered", registeredAt: new Date(), method: "card" } as const;
const mkKid = async (familyId: mongooseLib.Types.ObjectId, name: string, itemCap = 5) => {
  const k = await Kid.create({ familyId, firstName: name, birthYear: 2017, displayName: `${name[0]}.`, itemCap, registration: registered });
  kids.push(k._id);
  return String(k._id);
};
const partnerId = oid();
await Store.collection.insertOne({ _id: partnerId, name: `Snap Toys ${tag}`, slug: `e2e-snapm-${tag}`, category: "toys", status: "approved", contact: { email: `e2e-snapm-${tag}@spiritofsanta.test` }, createdAt: new Date(), updatedAt: new Date() });
const mkItem = async (storeId: mongooseLib.Types.ObjectId, name: string, priceCents: number, extra: Record<string, unknown> = {}) => {
  const _id = oid();
  await Item.collection.insertOne({ _id, storeId, seasonYear: year, name: `${name} ${tag}`, priceCents, payoutCents: Math.floor(priceCents * 0.8), inventory: 3, status: "active", createdAt: new Date(), updatedAt: new Date(),
    // Soft prices (2026-12-25): the real code stamps a price check on every house item it makes (adminSoft); an Elf
    // Shop gift only becomes fully funded on a FRESH validated price, so the raw fixtures carry the same stamp.
    soft: { confirmedCents: priceCents, confirmedAt: new Date(), checkedAt: new Date(), failCount: 0 },
    ...extra });
  itemIds.push(_id);
  return String(_id);
};

/**
 * Credit `cp` centipoints to a kid as a real webhook/split would (ledger row + balance), with the Payment behind it
 * `ageDays` old. `split` = a pooled /donate share (no PaymentIntent on the row; the payments carry splitId).
 */
type Money = { ageDays: number; refunded?: boolean; dispute?: string; type?: "earn_tip" | "earn_bonus" | "earn_payup"; split?: mongooseLib.Types.ObjectId };
const credit = async (kidId: string, familyId: unknown, cp: number, m: Money) => {
  const at = new Date(Date.now() - m.ageDays * DAY_MS);
  const pi = `pi_e2esnapm${randomBytes(6).toString("hex")}`;
  piIds.push(pi);
  const cents = Math.ceil((cp * 150) / 100);
  await Payment.collection.insertOne({
    stripePaymentIntentId: pi,
    livemode: false,
    purpose: m.split ? "donation" : m.type === "earn_bonus" ? "bonus" : m.type === "earn_payup" ? "payup" : "tip",
    status: "succeeded",
    seasonYear: year,
    ...(m.split ? { splitId: m.split, fulfilment: "credited" } : { kidId: new mongooseLib.Types.ObjectId(kidId), familyId, fulfilment: "credited", pointsCreditedCentipoints: cp }),
    amountCents: cents,
    currency: "usd",
    refundedCents: m.refunded ? cents : 0,
    ...(m.dispute ? { dispute: { stripeDisputeId: `dp_e2e${randomBytes(4).toString("hex")}`, status: m.dispute, amountCents: cents } } : {}),
    succeededAt: at,
    createdAt: at,
    updatedAt: at,
  });
  await Transaction.collection.insertOne({
    kidId: new mongooseLib.Types.ObjectId(kidId),
    familyId,
    seasonYear: year,
    type: m.split ? "earn_donation" : (m.type ?? "earn_tip"),
    amountCentipoints: cp,
    ...(m.split ? { idempotencyKey: `donation-split:${String(m.split)}:all:${kidId}` } : { cents, stripePaymentIntentId: pi, idempotencyKey: `stripe:pi:${pi}` }),
    createdAt: at,
  });
  await Kid.updateOne({ _id: kidId }, { $inc: { availableCentipoints: cp } });
};
const kidOf = async (id: string) => (await Kid.findById(id).lean())!;
const rowOf = (kidId: string, itemId: string) => WishListItem.findOne({ kidId, itemId, status: trusted({ $ne: "removed" }) }).lean();
const ledgerOk = async (kidId: string) => {
  const k = await kidOf(kidId);
  const rows = await Transaction.find({ kidId }).lean();
  const gifts = await WishListItem.find({ kidId }).select("status fundedCentipoints").lean();
  return ledgerProblems(k, rows, gifts);
};

const A = await mkFamily("a");
const B = await mkFamily("b");

try {
  // ── Part 1: PIN the ordinary kid add + parent surprise add ─────────────────────────────────────────────────────
  const P = await mkKid(A.family._id, "Pinny", 2);
  const ball = await mkItem(partnerId, "Ball", 1000);
  const kite = await mkItem(partnerId, "Kite", 2000);
  const robot = await mkItem(partnerId, "Robot", 3000);
  const soldOut = await mkItem(partnerId, "Gone", 500, { inventory: 0 });
  const housePublic = await mkItem(houseId, "Elf Robot", 1500);
  const pinPrivate = await mkItem(houseId, "Pin Secret", 1500, { privateForKidId: new mongooseLib.Types.ObjectId(P) });

  check("pin: kid add with 0 Christmas Magic → noPoints", same(await addToList(A.parent, P, ball), { ok: false, error: "noPoints" }));
  const s1 = await addSurprise(A.parent, P, ball);
  check("pin: surprise add with 0 Christmas Magic is allowed (funded 0)", s1.ok && s1.fundedCentipoints === 0 && s1.costCentipoints === 1000 && (await rowOf(P, ball))?.surprise === true);
  check("pin: surprise of an item already listed (any form) → alreadyListed", same(await addSurprise(A.parent, P, ball), { ok: false, error: "alreadyListed" }));
  await credit(P, A.family._id, 600, { ageDays: 1 }); // fresh money is fine for an ORDINARY add
  // A kid's duplicate check ignores surprise rows (it would give the surprise away), so the kid may list it too.
  const k1 = await addToList(A.parent, P, ball);
  const surpriseRow = await WishListItem.findOne({ kidId: P, itemId: ball, surprise: true }).lean();
  check("pin: kid may list an item that is on the list as a surprise; Magic fills the OLDEST (the surprise) first",
    k1.ok && k1.fundedCentipoints === 0 && surpriseRow?.fundedCentipoints === 600 && (await kidOf(P)).availableCentipoints === 0, JSON.stringify(k1));
  check("pin: kid add of the same item twice → alreadyListed", same(await addToList(A.parent, P, ball), { ok: false, error: "alreadyListed" }));
  check("pin: cap (2) full → kid add refused", same(await addToList(A.parent, P, kite), { ok: false, error: "cap" }));
  check("pin: cap full → surprise add refused too", same(await addSurprise(A.parent, P, kite), { ok: false, error: "cap" }));
  await Kid.updateOne({ _id: P }, { $set: { itemCap: 5 } });
  check("pin: sold-out item → soldOut", same(await addSurprise(A.parent, P, soldOut), { ok: false, error: "soldOut" }));
  await credit(P, A.family._id, 900, { ageDays: 0 });
  const k2 = await addToList(A.parent, P, kite);
  // 900 spare: the surprise Ball (oldest, needs 400) completes, the kid's own Ball (next) takes 500, the Kite 0.
  const kidBall = await WishListItem.findOne({ kidId: P, itemId: ball, surprise: false }).lean();
  check("pin: kid add with spare Magic: oldest gifts fill first (the new gift waits its turn)",
    k2.ok && k2.fundedCentipoints === 0 && (await WishListItem.findOne({ kidId: P, itemId: ball, surprise: true }).lean())?.status === "fully_funded" && kidBall?.fundedCentipoints === 500,
    JSON.stringify(k2));
  check("pin: house PUBLIC item refused by the kid add (S6 opens Kids' favorites)", same(await addToList(A.parent, P, housePublic), { ok: false, error: "itemUnavailable" }));
  check("pin: house public item refused by the surprise add", same(await addSurprise(A.parent, P, housePublic), { ok: false, error: "itemUnavailable" }));
  check("pin: a child's own PRIVATE item is never a surprise", same(await addSurprise(A.parent, P, pinPrivate), { ok: false, error: "itemUnavailable" }));
  const Q = await mkKid(B.family._id, "Other");
  await credit(Q, B.family._id, 5000, { ageDays: 30 });
  check("pin: ANOTHER child can't add someone's private item, even with plenty of clean Magic", same(await addToList(B.parent, Q, pinPrivate), { ok: false, error: "itemUnavailable" }));
  check("pin: a parent can't add to another family's child", same(await addToList(B.parent, P, robot), { ok: false, error: "notFound" }) && same(await addSurprise(B.parent, P, robot), { ok: false, error: "notFound" }));
  check("pin: ledger adds up for the pinned child", (await ledgerOk(P)).length === 0, (await ledgerOk(P)).join("; "));

  // ── Part 2: photo mode ─────────────────────────────────────────────────────────────────────────────────────────
  const S = await mkKid(A.family._id, "Snappy", 4);
  const clean = oid();
  const dirty = oid();
  splitIds.push(clean, dirty);
  await credit(S, A.family._id, 3000, { ageDays: 8 }); // clean, past the hold → counts
  await credit(S, A.family._id, 2000, { ageDays: 2, type: "earn_bonus" }); // too young
  await credit(S, A.family._id, 1000, { ageDays: 30, refunded: true }); // refunded
  await credit(S, A.family._id, 1000, { ageDays: 30, dispute: "needs_response" }); // disputed
  await credit(S, A.family._id, 600, { ageDays: 10, split: clean }); // pooled share, clean run → counts
  await credit(S, A.family._id, 400, { ageDays: 10, split: dirty, refunded: true }); // pooled share, a refunded source
  await Transaction.collection.insertOne({ kidId: new mongooseLib.Types.ObjectId(S), familyId: A.family._id, seasonYear: year, type: "adjustment_credit", amountCentipoints: 1000, note: "e2e: no money behind it", createdAt: new Date() });
  await Kid.updateOne({ _id: S }, { $inc: { availableCentipoints: 1000 } });
  const backedNow = () => withTransaction((session) => backedAvailableCentipoints(S, session));
  check("backed = only clean, 7-day-old money (3000 tip + 600 clean pooled share) out of 9000 available",
    (await kidOf(S)).availableCentipoints === 9000 && (await backedNow()) === 3600, String(await backedNow()));

  // Stand-in for S5's PhotoGiftGate: a request id in `ready` = request in an addable status (ready_needs_magic, or
  // pending_parent + the parent's Yes), opted in, switch on. Records what the engine hands it.
  const ready = new Set<string>();
  const gateSaw: { kidId: string; itemId: string; photoRequestId: string | null; session: boolean }[] = [];
  const gate: PhotoGiftGate = async ({ session, kidId, itemId, photoRequestId }) => {
    gateSaw.push({ kidId, itemId, photoRequestId, session: session.inTransaction() });
    return photoRequestId != null && ready.has(photoRequestId);
  };
  const reqBig = oid();
  const reqY = oid();
  const reqZ = oid();
  const priv = { privateForKidId: new mongooseLib.Types.ObjectId(S), inventory: 1 };
  const big = await mkItem(houseId, "Snap Castle", 5000, { ...priv, photoRequestId: reqBig });
  const py = await mkItem(houseId, "Snap Train", 3000, { ...priv, photoRequestId: reqY });
  const pz = await mkItem(houseId, "Snap Plane", 3000, { ...priv, photoRequestId: reqZ });
  ready.add(String(reqBig));

  check("photo: available (9000) covers the price but BACKED (3600) doesn't → notEnoughMagic, nothing written",
    same(await addPhotoGift(A.parent, S, big, gate), { ok: false, error: "notEnoughMagic" }) && !(await rowOf(S, big)) && (await kidOf(S)).escrowedCentipoints === 0);
  check("photo-only add refuses an ordinary partner item", same(await addPhotoGift(A.parent, S, ball, gate), { ok: false, error: "itemUnavailable" }));
  check("photo-only add refuses a SIBLING's private item (same family, other child)", same(await addPhotoGift(A.parent, S, pinPrivate, gate), { ok: false, error: "itemUnavailable" }));
  check("photo-only add refuses another family's child adding this child's private item", same(await addPhotoGift(B.parent, Q, py, gate), { ok: false, error: "itemUnavailable" }));

  await Kid.updateOne({ _id: S }, { $set: { photoGiftMaxCents: 2500 } });
  ready.add(String(reqY));
  check("parent max ($25) below the price ($30) → overParentMax", same(await addPhotoGift(A.parent, S, py, gate), { ok: false, error: "overParentMax" }));
  await Kid.updateOne({ _id: S }, { $set: { photoGiftMaxCents: 3000 } }); // equal to the price = allowed
  ready.delete(String(reqY));

  // ── S2 review regression: backed Magic (3600) now COVERS py (3000) and the max allows it; still refused unless
  // the gated photo path says yes (e.g. the request is still pending_parent).
  gateSaw.length = 0;
  check("review: plain kid tap (addToList = addGiftAction, no PIN) on the child's OWN covered private item → itemUnavailable, nothing written, gate never asked",
    same(await addToList(A.parent, S, py), { ok: false, error: "itemUnavailable" }) && !(await rowOf(S, py)) && (await kidOf(S)).escrowedCentipoints === 0 && gateSaw.length === 0);
  check("review: request not addable (pending_parent / opted out / switch off: the gate says no) → itemUnavailable, nothing written",
    same(await addPhotoGift(A.parent, S, py, gate), { ok: false, error: "itemUnavailable" }) && !(await rowOf(S, py)) && (await kidOf(S)).escrowedCentipoints === 0);
  check("review: the gate ran INSIDE the add transaction with this kid, this item and the item's own request id",
    gateSaw.length === 1 && same(gateSaw[0], { kidId: S, itemId: py, photoRequestId: String(reqY), session: true }), JSON.stringify(gateSaw));
  gateSaw.length = 0;
  await addPhotoGift(A.parent, S, ball, gate);
  await addPhotoGift(B.parent, Q, py, gate);
  check("review: the gate is never asked about an ordinary item or another child's private item", gateSaw.length === 0, JSON.stringify(gateSaw));
  ready.add(String(reqY));
  ready.add(String(reqZ));

  // An OLDER gift still collecting (raw: eager allocation normally leaves no spare Magic beside it). The photo gift
  // must still be filled FIRST; the rest then flows to the old gift.
  const oldGift = oid();
  await WishListItem.collection.insertOne({ _id: oldGift, kidId: new mongooseLib.Types.ObjectId(S), familyId: A.family._id, itemId: new mongooseLib.Types.ObjectId(robot), storeId: partnerId, seasonYear: year, costCentipoints: 100_000, fundedCentipoints: 0, status: "active", surprise: false, createdAt: new Date(Date.now() - 10 * DAY_MS), updatedAt: new Date() });

  // Two photo gifts at once, backed Magic for ONE: exactly one wins (the kid write makes them conflict + retry).
  const [ry, rz] = await Promise.all([addPhotoGift(A.parent, S, py, gate), addPhotoGift(A.parent, S, pz, gate)]);
  const winner = ry.ok ? py : pz;
  const loser = ry.ok ? pz : py;
  check("two photo adds at once, backing for one: exactly one succeeds, the other → notEnoughMagic",
    [ry, rz].filter((r) => r.ok).length === 1 && [ry, rz].some((r) => !r.ok && r.error === "notEnoughMagic"), JSON.stringify([ry, rz]));
  const w = await rowOf(S, winner);
  check("photo gift is FULLY FUNDED at once (secured) with its unit set aside",
    w?.status === "fully_funded" && w.fundedCentipoints === 3000 && w.costCentipoints === 3000 && w.inventoryReserved === true && (await Item.findById(winner).lean())?.inventory === 0);
  check("filled FIRST, then the rest flowed to the older gift (9000 − 3000 = 6000)", (await WishListItem.findById(oldGift).lean())?.fundedCentipoints === 6000);
  check("the losing add left nothing behind", !(await rowOf(S, loser)) && (await Item.findById(loser).lean())?.inventory === 1);
  const ks = await kidOf(S);
  check("balances: all Magic now on gifts (available 0, escrowed 9000); backed is 0", ks.availableCentipoints === 0 && ks.escrowedCentipoints === 9000 && (await backedNow()) === 0);
  // Its ONE unit is now set aside, so the engine's stock check (before the duplicate check, unchanged order) answers.
  check("photo gift twice → refused (soldOut: its single unit is reserved)", same(await addPhotoGift(A.parent, S, winner, gate), { ok: false, error: "soldOut" }));
  await Item.updateOne({ _id: winner }, { $set: { inventory: 1 } });
  check("...and with stock back, the duplicate rule still refuses it (alreadyListed)", same(await addPhotoGift(A.parent, S, winner, gate), { ok: false, error: "alreadyListed" }));
  await Item.updateOne({ _id: winner }, { $set: { inventory: 0 } });
  await Kid.updateOne({ _id: S }, { $set: { itemCap: 2 } }); // old gift + photo gift = full
  check("cap full → photo add refused with cap (cap is checked before money)", same(await addPhotoGift(A.parent, S, loser, gate), { ok: false, error: "cap" }));
  check("ledger adds up for the photo child", (await ledgerOk(S)).length === 0, (await ledgerOk(S)).join("; "));

  // ── Part 3 (S6 review): one product, one slot, BOTH ways + the "Most wished" order keeps surprises / small totals private
  await switchOn();
  const consent = { enabledAt: new Date(), consentVersion: PHOTO_GIFTS_CONSENT_VERSION };
  const key = `lego:/product/e2e-${tag}`;
  const favGate: FavoriteGate = async () => true; // stands in for the switch + fresh-price check (tested in S6 E2E)
  const fav = await mkItem(houseId, "Fav Toy", 2000, { productKey: key, retailer: "lego", favorite: { source: "shop", checkedAt: new Date() } });
  const mkRequest = async (kidId: string, itemId: string, status: string) => {
    const _id = oid();
    reqIds.push(_id);
    await PhotoGiftRequest.collection.insertOne({
      _id,
      familyId: A.family._id,
      kidId: new mongooseLib.Types.ObjectId(kidId),
      seasonYear: year,
      status,
      itemId: new mongooseLib.Types.ObjectId(itemId),
      listing: { capturedAt: new Date() },
      ai: { category: "toy", screenPhoto: false, productName: "Fav", visibleIdentifiers: [], ageGrade: "6_8", confidence: "high" },
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    return String(_id);
  };

  // Order 1: the child adds the public Kids' favorite FIRST; then their own approved request for the same toy is added.
  const F = await mkKid(A.family._id, "Favvy", 6);
  await Kid.updateOne({ _id: F }, { $set: { photoGifts: consent } });
  await credit(F, A.family._id, 10_000, { ageDays: 30 });
  const reqFId = oid();
  const privF = await mkItem(houseId, "Fav Toy (F)", 2000, { productKey: key, retailer: "lego", privateForKidId: new mongooseLib.Types.ObjectId(F), photoRequestId: reqFId, inventory: 1 });
  const fa = await addToList(A.parent, F, fav, new Date(), { favoriteGate: favGate });
  check("one product: the child adds the Kids' favorite (filled at once)", fa.ok && (await rowOf(F, fav))?.status === "fully_funded", JSON.stringify(fa));
  check("one product: the engine's photo add of the SAME toy (another item id) → alreadyListed, nothing written",
    same(await addPhotoGift(A.parent, F, privF, async () => true), { ok: false, error: "alreadyListed" }) && !(await rowOf(F, privF)));
  reqIds.push(reqFId);
  await PhotoGiftRequest.collection.insertOne({ _id: reqFId, familyId: A.family._id, kidId: new mongooseLib.Types.ObjectId(F), seasonYear: year, status: "ready_needs_magic", itemId: new mongooseLib.Types.ObjectId(privF), listing: { capturedAt: new Date() }, ai: { category: "toy", screenPhoto: false, productName: "Fav", visibleIdentifiers: [], ageGrade: "6_8", confidence: "high" }, createdAt: new Date(), updatedAt: new Date() });
  const outcome = await tryAddReady(String(reqFId));
  const reqF = await PhotoGiftRequest.findById(reqFId).lean<{ status: string; rejectReason?: string }>();
  check("one product: tryAddReady CLOSES the request (rejected, already_listed) instead of letting it wait",
    outcome === "rejected" && reqF?.status === "rejected" && reqF.rejectReason === "already_listed", `${outcome} ${JSON.stringify(reqF)}`);
  check("one product: its private copy is archived, audited, and the child holds ONE funded gift of that toy",
    (await Item.findById(privF).lean())?.status === "archived" &&
      !!(await AuditLog.findOne({ action: "photo_gift.reject", targetId: String(reqFId), "details.reason": "already_listed" }).lean()) &&
      (await WishListItem.countDocuments({ kidId: F, itemId: trusted({ $in: [fav, privF] }), status: trusted({ $ne: "removed" }) })) === 1);

  // Order 2: the child's approved request is on its way FIRST; the Kids' favorite of the same toy is refused meanwhile.
  const G = await mkKid(A.family._id, "Gemmy", 6);
  await credit(G, A.family._id, 10_000, { ageDays: 30 });
  const privG = await mkItem(houseId, "Fav Toy (G)", 2000, { productKey: key, retailer: "lego", privateForKidId: new mongooseLib.Types.ObjectId(G), inventory: 1 });
  const reqG = await mkRequest(G, privG, "pending_parent");
  check("one product: favorite refused while the child's own request waits for the parent (pending_parent)",
    same(await addToList(A.parent, G, fav, new Date(), { favoriteGate: favGate }), { ok: false, error: "alreadyListed" }) && !(await rowOf(G, fav)));
  await PhotoGiftRequest.collection.updateOne({ _id: new mongooseLib.Types.ObjectId(reqG) }, { $set: { status: "ready_needs_magic" } });
  check("one product: ...and while it waits for Magic (ready_needs_magic)", same(await addToList(A.parent, G, fav, new Date(), { favoriteGate: favGate }), { ok: false, error: "alreadyListed" }));
  await PhotoGiftRequest.collection.updateOne({ _id: new mongooseLib.Types.ObjectId(reqG) }, { $set: { status: "rejected" } });
  const ga = await addToList(A.parent, G, fav, new Date(), { favoriteGate: favGate });
  check("one product: once that request is closed, the favorite may be added", ga.ok, JSON.stringify(ga));

  // Most wished: a parent's surprise never moves the order; totals below the public minimum sort as 0.
  const mwStore = oid();
  const mwSlug = `e2e-snapmw-${tag}`;
  await Store.collection.insertOne({ _id: mwStore, name: `MW Toys ${tag}`, slug: mwSlug, category: "toys", status: "approved", contact: { email: `e2e-snapmw-${tag}@spiritofsanta.test` }, createdAt: new Date(), updatedAt: new Date() });
  storeIds.push(mwStore);
  const cheap = await mkItem(mwStore, "MW Cheap", 1000);
  const mid = await mkItem(mwStore, "MW Mid", 2000);
  const dear = await mkItem(mwStore, "MW Dear", 3000);
  const order = async () => (await browseGifts(parseGiftQuery({ store: mwSlug, sort: "most_wished" }))).items.map((i) => i.id);
  const priceOrder = [cheap, mid, dear];
  check("most wished: nobody wants anything yet → price order", same(await order(), priceOrder), JSON.stringify(await order()));
  const H = await mkKid(B.family._id, "Hopsy");
  const sh = await addSurprise(B.parent, H, dear);
  check("most wished: a parent's SURPRISE doesn't move the order (the kid's browser has no PIN)", sh.ok && same(await order(), priceOrder), JSON.stringify(await order()));
  const fakeWish = (n: number) =>
    WishListItem.collection.insertMany(
      Array.from({ length: n }, () => ({ kidId: oid(), familyId: oid(), itemId: new mongooseLib.Types.ObjectId(dear), storeId: mwStore, seasonYear: year, costCentipoints: 3000, fundedCentipoints: 0, status: "active", surprise: false, createdAt: new Date(), updatedAt: new Date() })),
    );
  await fakeWish(4);
  check("most wished: 4 children (below the public minimum of 5) sort as 0 → order unchanged", same(await order(), priceOrder), JSON.stringify(await order()));
  await fakeWish(1);
  check("most wished: from 5 children the item moves up", (await order())[0] === dear, JSON.stringify(await order()));
} catch (err) {
  report();
  console.error("CRASHED:", err);
  throw err;
} finally {
  await restoreSeason();
  await restoreSettings();
  await AuditLog.collection.deleteMany({ targetId: { $in: reqIds.flatMap((x) => [x, String(x)]) } });
  await PhotoGiftRequest.collection.deleteMany({ _id: { $in: reqIds } });
  await WishListItem.collection.deleteMany({ itemId: { $in: itemIds } }); // incl. the "Most wished" stand-in rows
  if (storeIds.length) await Store.collection.deleteMany({ _id: { $in: storeIds } });
  await WishListItem.collection.deleteMany({ kidId: { $in: kids } });
  await Transaction.collection.deleteMany({ kidId: { $in: kids } });
  await Payment.collection.deleteMany({ stripePaymentIntentId: { $in: piIds } });
  if (splitIds.length) await Payment.collection.deleteMany({ splitId: { $in: splitIds } });
  await Item.collection.deleteMany({ _id: { $in: itemIds } });
  await Store.collection.deleteOne({ _id: partnerId });
  if (!houseBefore) await Store.collection.deleteOne({ _id: houseId }); // we seeded it: leave the DB as we found it
  await Kid.collection.deleteMany({ _id: { $in: kids } });
  await Family.collection.deleteMany({ _id: { $in: fams } });
  await User.collection.deleteMany({ _id: { $in: users } });
  await restoreGiftWrap();
  await mongoose.disconnect();
}
process.exit(report());
