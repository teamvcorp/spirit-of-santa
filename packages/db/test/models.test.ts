// Schema-level tests. No database needed: validateSync() runs validators in memory, and
// query middleware runs before Mongoose tries to reach the server.
import { test } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { ActionToken, Deed, DeedOffer, ExtensionDevice, ExtensionLinkCode, FamilyHelper, Item, Kid, PageRequest, PushDevice, Store, Transaction, User, WishListItem } from "../src/index.ts";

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

test("WishListItem: numbered gift ref (2026-12-15) is unset by default; only YY-NNNN is stored", () => {
  const base = { kidId: id(), familyId: id(), itemId: id(), storeId: id(), seasonYear: 2026, costCentipoints: 1000 };
  assert.equal(new WishListItem(base).ref, undefined); // older gifts: giftRef() falls back to the old code
  for (const ok of ["26-0001", "26-0042", "26-12345"]) assert.deepEqual(errorPaths(new WishListItem({ ...base, ref: ok })), [], ok);
  for (const bad of ["A1B2C3", "26-001", "2026-0001", "26-0001x", "<b>"]) assert.ok(errorPaths(new WishListItem({ ...base, ref: bad })).includes("ref"), bad);
  // The unique safety-net index covers only gifts that HAVE a ref (partial), so older gifts never collide.
  const idx = WishListItem.schema.indexes().find(([fields]) => "ref" in fields);
  assert.deepEqual(idx?.[1], { unique: true, partialFilterExpression: { ref: { $type: "string" } } });
});

// ── Snap a Gift S4 ───────────────────────────────────────────────────────────────────────────────────────────────
test("Kid: Snap a Gift opt-in is unset by default; when set it records when, who and which wording", async () => {
  const base = { familyId: id(), firstName: "Mia", birthYear: 2018, displayName: "M." };
  assert.equal(new Kid(base).photoGifts, undefined); // OFF by default (owner)
  assert.deepEqual(errorPaths(new Kid({ ...base, photoGifts: { enabledAt: new Date(), consentVersion: "snap-2026-12-05", byUserId: id() } })), []);
  const missing = errorPaths(new Kid({ ...base, photoGifts: { enabledAt: new Date() } }));
  assert.ok(missing.some((p) => p.includes("consentVersion")) && missing.some((p) => p.includes("byUserId")), missing.join());
});

test("PlatformSettings: the Snap a Gift kill switch defaults to OFF", async () => {
  const { PlatformSettings } = await import("../src/index.ts");
  assert.equal(new PlatformSettings({ key: "platform" }).photoGiftsEnabled, false);
});

test("PhotoGiftRequest: only checked AI fields, enums enforced, lengths capped, NO photo field at all", async () => {
  const { PhotoGiftRequest } = await import("../src/index.ts");
  const ai = { category: "toy", screenPhoto: false, brand: "LEGO", productName: "Fire Station", visibleIdentifiers: ["60320"], ageGrade: "6_8", confidence: "high", model: "claude-opus-5-5" };
  const base = { familyId: id(), kidId: id(), seasonYear: 2027, ai };
  const ok = new PhotoGiftRequest(base);
  assert.deepEqual(errorPaths(ok), []);
  assert.equal(ok.status, "pending_admin");
  assert.equal(ok.purgeAt, undefined); // only closed requests get a purge date
  assert.equal(ok.listing, undefined); // S5 fills it
  // There is nowhere to put a photo: unknown fields are dropped by the strict schema.
  const sneaky = new PhotoGiftRequest({ ...base, photo: "data:image/jpeg;base64,xxx", image: Buffer.from("x") } as never);
  assert.equal((sneaky.toObject() as Record<string, unknown>).photo, undefined);
  assert.equal((sneaky.toObject() as Record<string, unknown>).image, undefined);
  const bad = (patch: Record<string, unknown>) => errorPaths(new PhotoGiftRequest({ ...base, ai: { ...ai, ...patch } }));
  assert.ok(bad({ category: "weapon" }).includes("ai.category"));
  assert.ok(bad({ ageGrade: "adult" }).includes("ai.ageGrade"));
  assert.ok(bad({ confidence: "certain" }).includes("ai.confidence"));
  assert.ok(bad({ brand: "x".repeat(61) }).includes("ai.brand"));
  assert.ok(bad({ productName: "x".repeat(81) }).includes("ai.productName"));
  assert.ok(bad({ visibleIdentifiers: ["<script>"] }).some((p) => p.startsWith("ai.visibleIdentifiers")));
  assert.ok(bad({ visibleIdentifiers: ["1", "2", "3", "4", "5", "6"] }).some((p) => p.startsWith("ai.visibleIdentifiers")));
  assert.ok(bad({ model: "Claude Opus!" }).includes("ai.model"));
  assert.ok(errorPaths(new PhotoGiftRequest({ ...base, status: "approved" })).includes("status"));
  // S5 listing: a product link must be on an allowed retailer's own host.
  assert.ok(errorPaths(new PhotoGiftRequest({ ...base, listing: { retailer: "lego", url: "https://evil.example/x" } })).includes("listing.url"));
  assert.deepEqual(errorPaths(new PhotoGiftRequest({ ...base, listing: { retailer: "lego", url: "https://www.lego.com/en-us/product/x" } })), []);
  // TTL index on purgeAt (closed requests are deleted on time).
  const ttl = PhotoGiftRequest.schema.indexes().find(([k]) => (k as Record<string, unknown>).purgeAt === 1);
  assert.equal(ttl?.[1]?.expireAfterSeconds, 0);
});

test("DeedOffer: helper vs public shapes, place + contacts never loaded by default, TTL purge, status enum", async () => {
  const base = { familyId: id(), kidIds: [id()], seasonYear: 2026, customText: "Rake leaves", when: { day: "2026-12-12", part: "morning" }, where: "Front porch", status: "pending_parent", expiresAt: new Date() };
  assert.deepEqual(errorPaths(new DeedOffer({ ...base, source: "helper", helperId: id() })), []);
  // A helper offer names the helper; a public request carries the requester's contact details.
  assert.ok(errorPaths(new DeedOffer({ ...base, source: "helper" })).includes("helperId"));
  assert.ok(errorPaths(new DeedOffer({ ...base, source: "public" })).includes("requester"));
  const pub = new DeedOffer({ ...base, source: "public", requester: { name: "Pat", email: " Pat@Example.COM ", phoneE164: "+15552345678" } });
  assert.deepEqual(errorPaths(pub), []);
  assert.equal(pub.requester?.email, "pat@example.com");
  assert.ok(errorPaths(new DeedOffer({ ...base, source: "public", requester: { name: "Pat", email: "p@x.co", phoneE164: "555" } })).includes("requester.phoneE164"));
  // Deed: a catalog type or the "Other" text; day must be a real day; tip only a preset; status only the planned ones.
  assert.ok(errorPaths(new DeedOffer({ ...base, source: "helper", helperId: id(), customText: undefined })).includes("customText"));
  assert.ok(errorPaths(new DeedOffer({ ...base, source: "helper", helperId: id(), when: { day: "2026-02-30", part: "morning" } })).includes("when.day"));
  assert.ok(errorPaths(new DeedOffer({ ...base, source: "helper", helperId: id(), suggestedTipCents: 777 })).includes("suggestedTipCents"));
  assert.ok(errorPaths(new DeedOffer({ ...base, source: "helper", helperId: id(), status: "pending" })).includes("status"));
  assert.ok(errorPaths(new DeedOffer({ ...base, source: "helper", helperId: id(), kidIds: [] })).includes("kidIds"));
  assert.ok(errorPaths(new DeedOffer({ ...base, source: "helper", helperId: id(), where: "x".repeat(121) })).includes("where"));
  // PRIVACY: the place and the requester are select:false, so no ordinary query loads them.
  assert.equal(DeedOffer.schema.path("where").options.select, false);
  assert.equal(DeedOffer.schema.path("requester").options.select, false);
  const ttl = DeedOffer.schema.indexes().find(([k]) => (k as Record<string, unknown>).purgeAt === 1);
  assert.equal(ttl?.[1]?.expireAfterSeconds, 0);
});

test("FamilyHelper: email lower-cased, statuses enforced, one person per family (unique index), link version >= 1", async () => {
  const h = new FamilyHelper({ familyId: id(), displayName: "Grandma Rose", email: " Rose@Example.COM " });
  assert.deepEqual(errorPaths(h), []);
  assert.equal(h.email, "rose@example.com");
  assert.equal(h.status, "invited");
  assert.equal(h.linkVersion, 1);
  assert.ok(errorPaths(new FamilyHelper({ familyId: id(), displayName: "X", email: "x@y.co", status: "admin" })).includes("status"));
  assert.ok(errorPaths(new FamilyHelper({ familyId: id(), displayName: "x".repeat(41), email: "x@y.co" })).includes("displayName"));
  assert.ok(errorPaths(new FamilyHelper({ familyId: id(), displayName: "X", email: "x@y.co", linkVersion: 0 })).includes("linkVersion"));
  const unique = FamilyHelper.schema.indexes().find(([k]) => JSON.stringify(k) === JSON.stringify({ familyId: 1, email: 1 }));
  assert.equal(unique?.[1]?.unique, true);
});

test("deed helpers H2: a text invite has no email yet (helper + invite token), and that can't collide on null", () => {
  assert.deepEqual(errorPaths(new FamilyHelper({ familyId: id(), displayName: "Coach Sam", invitedBy: "text" })), []);
  const unique = FamilyHelper.schema.indexes().find(([k]) => JSON.stringify(k) === JSON.stringify({ familyId: 1, email: 1 }));
  assert.deepEqual(unique?.[1]?.partialFilterExpression, { email: { $type: "string" } }, "only rows WITH an email are unique");
  assert.equal(FamilyHelper.schema.path("linkTokenHash").options.select, false, "the link hash never loads by default");
  assert.deepEqual(errorPaths(new ActionToken({ purpose: "invite_helper", tokenHash: "a".repeat(64), expiresAt: new Date(), familyId: id(), helperId: id() })), []);
  assert.ok(errorPaths(new ActionToken({ purpose: "reset_password", tokenHash: "a".repeat(64), expiresAt: new Date() })).includes("email"), "every other link still needs an address");
});

test("deed helpers H3: request confirm link (email + offerId), news source 'requester', the request's news tick record", () => {
  assert.deepEqual(errorPaths(new ActionToken({ purpose: "deed_request_confirm", tokenHash: "a".repeat(64), expiresAt: new Date(), email: "pat@example.com", offerId: id() })), []);
  assert.ok(errorPaths(new ActionToken({ purpose: "deed_request_confirm", tokenHash: "a".repeat(64), expiresAt: new Date(), offerId: id() })).includes("email"), "the confirm link always goes to an address");
  assert.deepEqual(errorPaths(new ActionToken({ purpose: "news_confirm", tokenHash: "a".repeat(64), expiresAt: new Date(), email: "pat@example.com", newsSource: "requester" })), []);
  assert.ok(errorPaths(new DeedOffer({ newsConsentVersion: "x".repeat(41) })).includes("newsConsentVersion"));
});

test("PageRequest: only a cleaned link and an allowed picture host can be saved; retries and deletion have indexes", () => {
  const page = { url: "https://shop.com/toy?id=7", host: "shop.com" };
  const base = { familyId: id(), kidId: id(), seasonYear: 2027, source: "extension", clientRequestId: "3f2b8c1e-5d47-4a90-8b6e-1c2d3e4f5a6b", page };
  assert.deepEqual(errorPaths(new PageRequest(base)), []);
  assert.equal(new PageRequest(base).status, "waiting");
  for (const url of ["https://shop.com/toy?q=mia", "http://shop.com/toy", "javascript:alert(1)", "https://127.0.0.1/"]) assert.ok(errorPaths(new PageRequest({ ...base, page: { ...page, url } })).includes("page.url"), url);
  assert.ok(errorPaths(new PageRequest({ ...base, page: { ...page, imageUrl: "https://evil.com/1.jpg" } })).includes("page.imageUrl"));
  assert.ok(errorPaths(new PageRequest({ ...base, status: "added" })).includes("status"));
  const indexes = PageRequest.schema.indexes();
  assert.equal(indexes.find(([k]) => JSON.stringify(k) === JSON.stringify({ kidId: 1, clientRequestId: 1 }))?.[1]?.unique, true);
  assert.equal(indexes.find(([k]) => "purgeAt" in k)?.[1]?.expireAfterSeconds, 0);
});

test("ExtensionDevice + ExtensionLinkCode: hashes never loaded by default, key shape and children enforced, auto-deleted", () => {
  const base = { familyId: id(), linkedByUserId: id(), kidIds: [id()], label: "family_computer", publicKey: { x: "a".repeat(43), y: "b".repeat(43) }, expiresAt: new Date() };
  assert.deepEqual(errorPaths(new ExtensionDevice(base)), []);
  for (const f of ["tokenHash", "challengeHash"]) assert.equal(ExtensionDevice.schema.path(f).options.select, false);
  assert.equal(ExtensionLinkCode.schema.path("codeHash").options.select, false);
  assert.ok(errorPaths(new ExtensionDevice({ ...base, kidIds: [] })).includes("kidIds"));
  assert.ok(errorPaths(new ExtensionDevice({ ...base, label: "Mia Smith's laptop" })).includes("label"));
  assert.ok(errorPaths(new ExtensionDevice({ ...base, publicKey: { x: "a", y: "b".repeat(43) } })).includes("publicKey.x"));
  for (const m of [ExtensionDevice, ExtensionLinkCode]) assert.equal(m.schema.indexes().find(([k]) => "expiresAt" in k)?.[1]?.expireAfterSeconds, 0);
});

test("PushDevice (deed reminders): keys never loaded by default, one row per endpoint, kinds + key sizes enforced", () => {
  const base = { familyId: id(), kidIds: [id()], endpoint: "https://web.push.apple.com/abc", keys: { p256dh: "B".repeat(87), auth: "a".repeat(22) }, kind: "iphone" };
  assert.deepEqual(errorPaths(new PushDevice(base)), []);
  assert.equal(new PushDevice(base).failCount, 0);
  assert.equal(PushDevice.schema.path("keys").options.select, false);
  assert.ok(errorPaths(new PushDevice({ ...base, kind: "toaster" })).includes("kind"));
  assert.ok(errorPaths(new PushDevice({ ...base, kidIds: [] })).includes("kidIds"));
  assert.ok(errorPaths(new PushDevice({ ...base, endpoint: "javascript:alert(1)" })).includes("endpoint"));
  assert.ok(errorPaths(new PushDevice({ ...base, keys: { p256dh: "B".repeat(86), auth: "a".repeat(22) } })).includes("keys.p256dh"));
  assert.ok(errorPaths(new PushDevice({ ...base, keys: { p256dh: "B".repeat(87), auth: "a+a".padEnd(22, "a") } })).includes("keys.auth"));
  const unique = PushDevice.schema.indexes().find(([k]) => JSON.stringify(k) === JSON.stringify({ endpoint: 1 }));
  assert.equal(unique?.[1]?.unique, true);
});
