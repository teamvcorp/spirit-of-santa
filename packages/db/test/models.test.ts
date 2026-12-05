// Schema-level tests. No database needed: validateSync() runs validators in memory, and
// query middleware runs before Mongoose tries to reach the server.
import { test } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { Deed, Item, Kid, Store, Transaction, User, WishListItem } from "../src/index.ts";

const id = () => new mongoose.Types.ObjectId();
/** Paths that fail validation, e.g. ["priceCents"]. */
const errorPaths = (doc: mongoose.Document) => Object.keys(doc.validateSync()?.errors ?? {});

test("User: email normalised, role enforced, hash hidden from JSON", () => {
  const u = new User({ email: "  Parent@Example.COM ", passwordHash: "x", role: "parent" });
  assert.equal(u.email, "parent@example.com");
  assert.deepEqual(errorPaths(u), []);
  assert.equal("passwordHash" in u.toJSON(), false);
  assert.ok(errorPaths(new User({ email: "a@b.co", passwordHash: "x", role: "community" })).includes("role"));
});

test("Item: price must be a positive integer of cents, payout <= price", () => {
  const base = { storeId: id(), seasonYear: 2027, name: "Sled" };
  assert.deepEqual(errorPaths(new Item({ ...base, priceCents: 2999, payoutCents: 2000 })), []);
  assert.ok(errorPaths(new Item({ ...base, priceCents: 29.99 })).includes("priceCents"));
  assert.ok(errorPaths(new Item({ ...base, priceCents: 0 })).includes("priceCents"));
  assert.ok(errorPaths(new Item({ ...base, priceCents: 1000, payoutCents: 1500 })).includes("payoutCents"));
});

test("Deed: needs a deed type or a description", () => {
  const base = { kidId: id(), familyId: id(), seasonYear: 2027, qrTokenHash: "a".repeat(64) };
  assert.ok(errorPaths(new Deed(base)).includes("customDescription"));
  assert.deepEqual(errorPaths(new Deed({ ...base, customDescription: "Raked leaves" })), []);
});

test("WishListItem: cannot be funded beyond its cost", () => {
  const base = { kidId: id(), familyId: id(), itemId: id(), storeId: id(), seasonYear: 2027, costCentipoints: 1000 };
  assert.deepEqual(errorPaths(new WishListItem({ ...base, fundedCentipoints: 1000 })), []);
  assert.ok(errorPaths(new WishListItem({ ...base, fundedCentipoints: 1001 })).includes("fundedCentipoints"));
});

test("Transaction: positive integer amounts; adjustments need a note", () => {
  const base = { kidId: id(), familyId: id(), seasonYear: 2027 };
  assert.deepEqual(errorPaths(new Transaction({ ...base, type: "earn_tip", amountCentipoints: 333 })), []);
  assert.ok(errorPaths(new Transaction({ ...base, type: "earn_tip", amountCentipoints: 0 })).includes("amountCentipoints"));
  assert.ok(errorPaths(new Transaction({ ...base, type: "earn_tip", amountCentipoints: 1.5 })).includes("amountCentipoints"));
  assert.ok(errorPaths(new Transaction({ ...base, type: "adjustment_credit", amountCentipoints: 100 })).includes("note"));
});

test("Transaction: ledger is append-only through Mongoose", async () => {
  const blocked = /append-only/;
  await assert.rejects(Transaction.updateOne({ kidId: id() }, { amountCentipoints: 1 }).exec(), blocked);
  await assert.rejects(Transaction.deleteMany({ kidId: id() }).exec(), blocked);
  await assert.rejects(Transaction.findOneAndUpdate({ kidId: id() }, { note: "x" }, {}).exec(), blocked);
  await assert.rejects(Transaction.bulkWrite([]), blocked);
});

test("Item photo: only our Blob URL for the same pathname is accepted (review hardening)", () => {
  const base = { storeId: id(), seasonYear: 2027, name: "Sled", priceCents: 2999, payoutCents: 2000 };
  const pathname = `items/${"a".repeat(24)}/123e4567-e89b-42d3-a456-426614174000.webp`;
  const host = "https://abc123.public.blob.vercel-storage.com";
  const photoErrors = (photo: object) => errorPaths(new Item({ ...base, photo })).filter((p) => p.startsWith("photo"));
  assert.deepEqual(photoErrors({ url: `${host}/${pathname}`, pathname }), []);
  for (const url of [
    `https://evil.example/${pathname}`,
    `https://abc123.private.blob.vercel-storage.com/${pathname}`,
    `http://abc123.public.blob.vercel-storage.com/${pathname}`,
    `${host}/items/${"b".repeat(24)}/other.webp`, // URL doesn't match pathname
    `${host}/${pathname}?track=1`,
    `https://user@abc123.public.blob.vercel-storage.com/${pathname}`,
    "not a url",
  ]) {
    assert.ok(photoErrors({ url, pathname }).includes("photo.url"), url);
  }
  assert.ok(photoErrors({ url: `${host}/../x.svg`, pathname: "../x.svg" }).includes("photo.pathname"));
});

// ── Snap a Gift S1: Store.kind + the house store, private items ──────────────────────────────────────────────
test("Store: kind defaults to partner; a partner still needs an owner + contact email once not invited", () => {
  const base = { name: "Kite Shop", slug: "kite-shop", category: "toys", status: "approved" };
  const partner = new Store(base);
  assert.equal(partner.kind, "partner");
  assert.ok(errorPaths(partner).includes("ownerUserId"));
  assert.ok(errorPaths(partner).includes("contact.email"));
  assert.deepEqual(errorPaths(new Store({ ...base, ownerUserId: id(), contact: { email: "a@b.co" } })), []);
  assert.ok(errorPaths(new Store({ ...base, kind: "warehouse", ownerUserId: id(), contact: { email: "a@b.co" } })).includes("kind"));
});

test("Store: the house store (kind platform) is valid with NO owner and NO contact email", () => {
  const house = new Store({ kind: "platform", name: "Spirit of Santa Elf Shop", slug: "spirit-of-santa-elf-shop", category: "other", status: "approved" });
  assert.deepEqual(errorPaths(house), []);
});

test("Store: kind is immutable and at most ONE platform store (unique partial index)", () => {
  assert.equal(Store.schema.path("kind").options.immutable, true);
  const idx = Store.schema.indexes().find(([fields]) => Object.keys(fields).join() === "kind");
  assert.ok(idx, "kind index declared");
  assert.equal(idx[1].unique, true);
  assert.deepEqual(idx[1].partialFilterExpression, { kind: "platform" });
});

test("Item: optional private photo-gift fields (privateForKidId, photoRequestId, nameEs)", () => {
  const base = { storeId: id(), seasonYear: 2027, name: "Robot", priceCents: 2999 };
  const kid = id();
  const item = new Item({ ...base, privateForKidId: kid, photoRequestId: id(), nameEs: "Robot de juguete" });
  assert.deepEqual(errorPaths(item), []);
  assert.equal(String(item.privateForKidId), String(kid));
  assert.equal(new Item(base).privateForKidId, undefined); // ordinary items are public
  assert.ok(errorPaths(new Item({ ...base, nameEs: "x".repeat(121) })).includes("nameEs"));
});

test("Kid: optional parent max for photo gifts (Snap a Gift S2): unset = no cap, else whole cents >= 1", () => {
  const base = { familyId: id(), firstName: "Mia", birthYear: 2018, displayName: "M." };
  const kid = new Kid(base);
  assert.deepEqual(errorPaths(kid), []);
  assert.equal(kid.photoGiftMaxCents, undefined); // no platform maximum (owner 2026-12-05)
  assert.deepEqual(errorPaths(new Kid({ ...base, photoGiftMaxCents: 5000 })), []);
  for (const bad of [0, -1, 12.5]) assert.ok(errorPaths(new Kid({ ...base, photoGiftMaxCents: bad })).includes("photoGiftMaxCents"), String(bad));
});

test("Item: retailer enum + product link only https on that retailer's own host (Snap a Gift S3)", () => {
  const base = { storeId: id(), seasonYear: 2027, name: "Castle", priceCents: 4999 };
  assert.deepEqual(errorPaths(new Item({ ...base, retailer: "lego", productUrl: "https://www.lego.com/en-us/product/castle-1" })), []);
  assert.deepEqual(errorPaths(new Item(base)), []); // both optional (partner items never have them)
  assert.ok(errorPaths(new Item({ ...base, retailer: "ebay" })).includes("retailer"));
  for (const bad of ["http://www.lego.com/x", "javascript:alert(1)", "https://www.lego.com.evil.io/x", "https://www.target.com/p/1"]) {
    assert.ok(errorPaths(new Item({ ...base, retailer: "lego", productUrl: bad })).includes("productUrl"), bad);
  }
});

test("WishListItem: orderedOnline is unset by default; when set, every field is checked", () => {
  const base = { kidId: id(), familyId: id(), itemId: id(), storeId: id(), seasonYear: 2027, costCentipoints: 1000 };
  assert.equal(new WishListItem(base).orderedOnline, undefined);
  const good = { at: new Date(), byUserId: id(), vendor: "target", vendorOrderRef: "TGT-123", actualCostCents: 1099 };
  assert.deepEqual(errorPaths(new WishListItem({ ...base, orderedOnline: good })), []);
  const bad = (o: Record<string, unknown>) => errorPaths(new WishListItem({ ...base, orderedOnline: { ...good, ...o } }));
  assert.ok(bad({ vendor: "ebay" }).includes("orderedOnline.vendor"));
  assert.ok(bad({ vendorOrderRef: "has space" }).includes("orderedOnline.vendorOrderRef"));
  assert.ok(bad({ vendorOrderRef: "x".repeat(41) }).includes("orderedOnline.vendorOrderRef"));
  assert.ok(bad({ actualCostCents: 0 }).includes("orderedOnline.actualCostCents"));
  assert.ok(bad({ actualCostCents: 10.5 }).includes("orderedOnline.actualCostCents"));
});
