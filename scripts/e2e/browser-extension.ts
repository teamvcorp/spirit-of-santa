/**
 * E2E for the browser add-on "Request from Santa" (docs/plans/browser-extension.md): the API's rules with plain calls,
 * then the REAL add-on loaded in Chrome AND Edge: parent makes a code → link → open a shop page → send → parent sees it.
 *
 *   (cd apps/extension && node build.mjs)
 *   PW_CHROMIUM_ATTACH_TO_OTHER=1 node --conditions=react-server --env-file=apps/family/.env.local scripts/e2e/browser-extension.ts http://localhost:3010 [screenshot folder]
 *
 * (That setting lets Playwright reach an add-on's window; without it only the web pages are visible to the test.)
 * *_dev database only. Opens windows for a few seconds (add-ons need a visible browser). The shop pages are made up here
 * (page.route), no real shop is contacted. Puts the season, settings and counters back; removes what it created.
 */
import { generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type CDPSession, type Page } from "playwright-core";
import { hashSecret } from "@repo/auth/password";
import { AuditLog, connectDb, ExtensionDevice, ExtensionLinkCode, Family, Kid, Lock, PageRequest, PhotoGiftRequest, PlatformSettings, RateLimit, Season, User } from "@repo/db";
import { callerFromToken, linkBrowser, listBrowsers, makeLinkCode, newChallenge, newToken, unlinkBrowser } from "@repo/families/extension";
import { cleanUpPageRequests } from "@repo/families/page-request-cleanup";
import { parentPageRequests } from "@repo/families/page-requests";
import { setSnapOptIn } from "@repo/families/photo-gifts";
import { EXTENSION_IDS, extSignText, pageRequestsLock } from "@repo/lib/page-requests";
import { PHOTO_GIFTS_CONSENT_VERSION } from "@repo/lib/photo-gifts";
import { calendarDateIn, getSeasonYear, isoDay } from "@repo/lib/season";
import { DAY_MS } from "@repo/lib/time";
import { makeChecks, mkUpc } from "./lib.ts";

const [base, shots] = process.argv.slice(2);
if (!base) throw new Error("usage: browser-extension.ts <familyUrl> [screenshot folder]");
if (process.env.PW_CHROMIUM_ATTACH_TO_OTHER !== "1") throw new Error("start with PW_CHROMIUM_ATTACH_TO_OTHER=1 (see the top of this file)");
const { check, report } = makeChecks();
const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
const tag = `x${randomBytes(4).toString("hex")}`;
const PW = `addon pass ${tag}`;
const PIN = "6274";
const year = getSeasonYear(new Date());
const inDays = (d: number) => isoDay(calendarDateIn(new Date(Date.now() + d * DAY_MS)));
const LIMITS = { key: { $regex: "^(page:|snap:|ext:)" } };
const savedSeason = await Season.collection.findOne({ year });
const savedSettings = await PlatformSettings.collection.findOne({ key: "platform" });
const savedLimits = await RateLimit.collection.find(LIMITS).toArray();
const resetLimits = () => RateLimit.collection.deleteMany(LIMITS);
const users: unknown[] = [];
const fams: string[] = [];
const problems: string[] = [];
const ORIGIN = `chrome-extension://${EXTENSION_IDS[0]}`;
const ip = "203.0.113.91";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Json = Record<string, unknown> & { ok?: boolean; error?: string };

/** One API call like the add-on's. */
async function api(op: string, body: unknown, { token, origin = ORIGIN, headers = {} }: { token?: string; origin?: string; headers?: Record<string, string> } = {}) {
  const r = await fetch(`${base}/api/ext/v1/${op}`, { method: "POST", headers: { "content-type": "application/json", origin, ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, cors: r.headers.get("access-control-allow-origin"), cache: r.headers.get("cache-control"), body: (text.startsWith("{") ? JSON.parse(text) : {}) as Json };
}
const newKey = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { x, y } = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  return { publicKey: { x, y }, privateKey };
};
const signed = (deviceId: string, challenge: string, key: KeyObject) => sign("sha256", Buffer.from(extSignText(deviceId, challenge)), { key, dsaEncoding: "ieee-p1363" }).toString("base64url");
async function apiToken(deviceId: string, key: KeyObject): Promise<string> {
  const c = await api("challenge", { deviceId });
  const t = await api("token", { deviceId, challenge: c.body.challenge, signature: signed(deviceId, String(c.body.challenge), key) });
  return String(t.body.token);
}

try {
  await Season.collection.updateOne({ year }, { $set: { year, freezeDate: inDays(20), closeDate: inDays(30), forceFrozen: false } }, { upsert: true });
  await PlatformSettings.collection.updateOne({ key: "platform" }, { $set: { key: "platform", photoGiftsEnabled: true } }, { upsert: true });
  await resetLimits();
  const mkFamily = async (n: string) => {
    const u = await User.create({ email: `e2e-ext-${n}-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(PW), role: "parent", status: "active" });
    users.push(u._id);
    const f = await Family.create({ ownerUserId: u._id, familyName: `Ext${n}${tag}`, parentPinHash: await hashSecret(PIN), consent: { version: "test", acceptedAt: new Date() } });
    fams.push(String(f._id));
    await User.updateOne({ _id: u._id }, { $set: { familyId: f._id } });
    return { id: String(u._id), familyId: String(f._id), email: u.email };
  };
  const A = await mkFamily("A");
  const B = await mkFamily("B");
  const mkKid = async (p: typeof A, firstName: string, optIn = true) =>
    String((await Kid.create({ familyId: p.familyId, firstName, birthYear: 2017, displayName: `${firstName[0]}. Star`, itemCap: 5, registration: { status: "registered", registeredAt: new Date(), method: "card" }, ...(optIn ? { photoGifts: { enabledAt: new Date(), consentVersion: PHOTO_GIFTS_CONSENT_VERSION, byUserId: p.id } } : {}) }))._id);
  const mia = await mkKid(A, "Mia");
  const leo = await mkKid(A, "Leo");
  const off = await mkKid(A, "Offie", false);
  const zoe = await mkKid(B, "Zoe");
  const waiting = (kidId: string) => PageRequest.find({ kidId, status: "waiting" }).sort({ createdAt: 1 }).lean();
  const code = async (p: typeof A, kidIds: string[]) => ((r) => (r.ok ? r.code : r.error))(await makeLinkCode(p, { kidIds, label: "family_computer" }));

  // ── The API's rules ──
  check("a code can't name another family's child, one without Snap a Gift, or nobody", (await code(A, [mia, zoe])) === "kids" && (await code(A, [off])) === "kids" && (await code(A, [])) === "kids");
  const old = await code(A, [mia]);
  const c1 = await code(A, [mia]);
  const k = newKey();
  check("a new code replaces the old one", (await api("link", { code: old, publicKey: k.publicKey })).body.error === "badCode");
  const stored = JSON.stringify(await ExtensionLinkCode.collection.find({ familyId: new mongoose.Types.ObjectId(A.familyId) }).toArray());
  check("the code itself is not in the database", !stored.includes(c1) && c1.length === 8);
  const both = await Promise.all([api("link", { code: ` ${c1.slice(0, 4).toLowerCase()}-${c1.slice(4)}`, publicKey: k.publicKey }), api("link", { code: c1, publicKey: newKey().publicKey })]);
  check("one code links one browser, also when two try at once", both.filter((r) => r.body.ok).length === 1 && (await ExtensionDevice.countDocuments({ familyId: A.familyId })) === 1, JSON.stringify(both.map((r) => r.body)));
  await ExtensionDevice.deleteMany({ familyId: A.familyId });
  const link1 = await api("link", { code: await code(A, [mia]), publicKey: k.publicKey });
  const dev = String(link1.body.deviceId);
  check("answers are for our add-on only and never cached", link1.cors === ORIGIN && link1.cache === "no-store");
  const repeat = await api("link", { code: "ABCD2345", publicKey: k.publicKey });
  check("the answer got lost: the same key asks again and is still linked, once", repeat.body.deviceId === dev && (await ExtensionDevice.countDocuments({ familyId: A.familyId })) === 1);
  const otherOrigin = await api("challenge", { deviceId: dev }, { origin: "https://evil.example" });
  const pre = async (origin: string) => (await fetch(`${base}/api/ext/v1/requests`, { method: "OPTIONS", headers: { origin, "access-control-request-method": "POST" } })).status;
  check("a web page's origin is refused, also in the browser's own question first", otherOrigin.status === 403 && !otherOrigin.cors && (await pre("https://evil.example")) === 403 && (await pre(ORIGIN)) === 204);
  const ch = String((await api("challenge", { deviceId: dev })).body.challenge);
  const wrongKey = await api("token", { deviceId: dev, challenge: ch, signature: signed(dev, ch, newKey().privateKey) });
  const reuse = await api("token", { deviceId: dev, challenge: ch, signature: signed(dev, ch, k.privateKey) });
  check("another key can't sign in, and a challenge works for one try only", wrongKey.status === 401 && reuse.status === 401 && !reuse.body.token);
  const ch2 = String((await api("challenge", { deviceId: dev })).body.challenge);
  const good = await api("token", { deviceId: dev, challenge: ch2, signature: signed(dev, ch2, k.privateKey) });
  check("signing in gives a token and the linked child's PUBLIC name only", good.body.ok === true && JSON.stringify(good.body.kids) === JSON.stringify([{ id: mia, name: "M. Star" }]), JSON.stringify(good.body.kids));
  const token = String(good.body.token);
  const ask = (over: object = {}, opts = {}) => api("requests", { kidId: mia, clientRequestId: randomUUID(), url: "https://tinytoys.shop/p/red-kite", title: "Red kite", ...over }, { token, ...opts });
  const sent = await ask({ price: "$12.50" });
  const [w] = await waiting(mia);
  check("a request waits for the parent, marked as coming from this browser", sent.body.ok === true && sent.body.kind === "sent" && w?.source === "extension" && String(w.deviceId) === dev && w.page.priceCents === 1250 && (await PhotoGiftRequest.countDocuments({ kidId: mia })) === 0, JSON.stringify(sent.body));
  const raw = await ExtensionDevice.collection.findOne({ _id: new mongoose.Types.ObjectId(dev) });
  check("no exact time of use is kept beside the short sign-in", !raw?.updatedAt && (raw?.expiresAt as Date).getUTCMinutes() === 0 && (raw?.expiresAt as Date).getUTCSeconds() === 0, JSON.stringify([raw?.expiresAt, raw?.updatedAt]));
  const amazon = [await ask({ url: "https://www.amazon.com/Toy-Boat/dp/B0ABCD1234/ref=sr_1_1", title: "Boat" }), await ask({ url: "https://www.amazon.com/Toy-Boat/dp/B0ABCD1234/ref=sr_1_3", title: "Boat" })];
  check("one Amazon toy behind two links is asked for once", amazon[0]!.body.kind === "sent" && amazon[1]!.body.kind === "listed", JSON.stringify(amazon.map((r) => r.body)));
  check("search words inside a link's path are refused", (await ask({ url: "https://www.barnesandnoble.com/s/gift%20for%20mia" })).body.error === "badLink" && (await ask({ url: "https://shop.com/search/my+words" })).body.error === "badLink");
  await PageRequest.deleteMany({ kidId: mia });
  check("not for a brother this browser isn't linked for, or another family", (await ask({ kidId: leo })).status === 404 && (await ask({ kidId: zoe })).status === 404);
  const thing = [await ask({ url: "https://odd.shop/view.php", linkCut: true, title: "A" }), await ask({ url: "https://odd.shop/view.php", linkCut: true, title: "B" })];
  check("two pages whose links we had to cut the same are two requests", thing.every((r) => r.body.kind === "sent"), JSON.stringify(thing.map((r) => r.body)));
  check("no token, a wrong token, an extra field, a body that is too big or not JSON: refused", (await ask({}, { token: "" })).status === 401 && (await ask({}, { token: "a".repeat(43) })).status === 401 && (await ask({ approve: true })).status === 400 && (await ask({ title: "x".repeat(9000) })).status === 400 && (await api("requests", "{oops", { token })).status === 400 && (await api("nothing", {}, { token })).status === 400);
  const page = await fetch(`${base}/parent`, { headers: { authorization: `Bearer ${token}` }, redirect: "manual" });
  const pageText = await page.text();
  check("the add-on's token opens nothing on the site", page.status !== 500 && !pageText.includes(mia) && !pageText.includes("Red kite"));
  await ExtensionDevice.updateOne({ _id: dev }, { $set: { tokenExpiresAt: new Date(Date.now() - 1000) } });
  check("an old token stops working; signing in again helps", (await ask({ url: "https://tinytoys.shop/p/b" })).body.error === "token" && !!(await callerFromToken(await apiToken(dev, k.privateKey))));
  await ExtensionDevice.updateOne({ _id: dev }, { $set: { tokenExpiresAt: new Date(Date.now() - 1000) } });
  await cleanUpPageRequests(new Date(), { familyIds: [A.familyId] });
  check("the daily job forgets old sign-ins", !(await ExtensionDevice.collection.findOne({ _id: new mongoose.Types.ObjectId(dev) }))?.tokenExpiresAt);
  await User.updateOne({ _id: A.id }, { $set: { status: "suspended" } });
  const sus = await newChallenge(dev, ip);
  const susToken = sus.ok ? await newToken({ deviceId: dev, challenge: sus.challenge, signature: signed(dev, sus.challenge, k.privateKey) }, ip) : sus;
  await User.updateOne({ _id: A.id }, { $set: { status: "active" } });
  check("a parent account that is switched off: the browser can't sign in", !susToken.ok && susToken.error === "unlinked", JSON.stringify(susToken));
  check("another family can't see or unlink it", (await listBrowsers(B)).length === 0 && !(await unlinkBrowser(B, dev)) && (await listBrowsers(A)).length === 1);
  const t2 = await apiToken(dev, k.privateKey);
  check("the parent unlinks: the token in use stops at once", (await unlinkBrowser(A, dev)) && (await api("unlink", {}, { token: t2 })).status === 401 && (await api("challenge", { deviceId: dev })).body.error === "unlinked");
  const audit = JSON.stringify(await AuditLog.find({ targetId: dev }).lean());
  check("linking and unlinking are on record, without key or code", audit.includes("extension.link") && audit.includes("extension.unlink") && !audit.includes(k.publicKey.x));
  await resetLimits();
  const tries = await Promise.all(Array.from({ length: 8 }, () => linkBrowser({ code: "ABCD2345", publicKey: newKey().publicKey }, ip)));
  const real = await code(A, [mia]);
  check("5 wrong codes, then this network waits, even with the right one", tries.filter((r) => !r.ok && r.error === "badCode").length === 5 && ((r) => !r.ok && r.error === "limit")(await linkBrowser({ code: real, publicKey: k.publicKey }, ip)), JSON.stringify(tries));
  await ExtensionLinkCode.updateMany({ familyId: A.familyId }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  check("an old code is refused before the clean-up deletes it", ((r) => !r.ok && r.error === "badCode")(await linkBrowser({ code: real, publicKey: k.publicKey }, "203.0.113.92")));
  for (let i = 0; i < 5; i++) await linkBrowser({ code: await code(A, [mia]), publicKey: newKey().publicKey }, "203.0.113.93");
  check("5 browsers at most", (await listBrowsers(A)).length === 5 && (await code(A, [mia])) === "tooMany");
  await resetLimits();

  // ── The real add-on ──
  const upc = await mkUpc();
  const ld = (o: object) => `<script type="application/ld+json">${JSON.stringify(o)}</script>`;
  const PAGES: Record<string, string> = {
    "/toy/space-robot": `<title>Buy! | Shop</title>${ld({ "@context": "https://schema.org", "@graph": [{ "@type": "Product", name: "Other toy", url: "/toy/other" }, { "@type": "Product", name: "Space Robot <b>X</b>", url: "/toy/space-robot", gtin13: upc, image: ["/r.jpg"], offers: { "@type": "Offer", price: 24.99, priceCurrency: "USD" } }] })}<h1>Hello</h1>`,
    "/toy/sizes": `<title>t</title>${ld({ "@type": "ProductGroup", name: "Bike", hasVariant: [{ "@type": "Product", name: "Bike small", offers: { price: "50", url: "/toy/sizes?variant=1" } }, { "@type": "Product", name: "Bike big", offers: { price: "80", priceCurrency: "USD", url: "/toy/sizes?variant=2" } }] })}`,
    "/toy/range": `<title>t</title>${ld({ "@type": ["Product"], name: "Doll", offers: { "@type": "AggregateOffer", lowPrice: 5, highPrice: 9 } })}`,
    "/toy/tags": `<title>t</title><meta property="og:type" content="product"><meta property="og:title" content="Tag Toy"><meta property="product:price:amount" content="7.00"><meta property="product:price:currency" content="USD">`,
    "/toy/related": `<title>t</title>${ld([{ "@type": "Product", name: "Toy A", url: "/toy/a", gtin13: upc, offers: { price: 5 } }])}<meta property="og:title" content="Toy B"><h1>Toy B</h1>`,
    "/collections/x/products/kite": `<title>t</title>${ld([{ "@type": "Product", name: "Doll", url: "/products/doll" }, { "@type": "Product", name: "LEGO&#174; Kite &amp; Co", url: "/products/kite", offers: { priceCurrency: "USD", priceSpecification: [{ price: 50, priceType: "https://schema.org/ListPrice" }, { price: 30 }] } }])}`,
    "/ip/Whack-Game/14062453718": `<title>t</title><meta property="og:type" content="product.item"><meta property="og:title" content="Whack Game - Walmart.com"><h1>Whack Game</h1><span itemprop="price" data-seo-id="hero-price">Now $24.97</span><span itemprop="price">$9.00</span><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { initialData: { data: { product: { usItemId: "14062453718", upc } } } } } })}</script>`,
    "/ip/Other/999": `<title>t</title><h1>Other</h1><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { initialData: { data: { product: { usItemId: "14062453718", upc } } } } } })}</script>`,
    "/p/doll/-/A-95230083": `<title>t</title><meta property="og:type" content="product"><meta property="og:title" content="Doll"><h1>Big Doll</h1><div data-test="product-price">$10.00 - $20.00</div><script>var d="{\\"tcin\\":\\"95230083\\",\\"primary_barcode\\":\\"${upc}\\"}"</script>`,
    "/dp/B0ABCD1234": `<title>Amazon.com: Toy Boat</title><h1>Product summary presents key product information</h1><h1><span id="productTitle">   Toy Boat, Red   </span></h1><img id="landingImage" src="/boat.jpg"><div id="corePrice_feature_div"><span class="a-price"><span class="a-offscreen">$12.49</span><span aria-hidden="true">$12.49</span></span></div>`,
    "/two-prices": `<title>t</title><h1>List</h1><b itemprop="price">$5.00</b><b itemprop="price">$6.00</b>`,
    "/plain": `<title>Plain page</title><script type="application/ld+json">{broken</script><h1>Grandma's bears</h1>`,
  };
  const { readPage } = await import("../../apps/extension/src/page.ts");
  const dist = path.resolve("apps/extension/dist/dev");
  // Safari / Firefox / phones: what the parent page tells them (user agent changed, same page).
  const device = async (userAgent: string, touch: boolean, locale: string) => {
    const b = await chromium.launch({ channel: "msedge" });
    try {
      const p = await (await b.newContext({ userAgent, hasTouch: touch, viewport: { width: 390, height: 844 } })).newPage();
      await p.goto(`${base}${locale}/signin`);
      await p.locator("main:visible button[type=submit]:enabled").first().waitFor({ timeout: 60_000 });
      await p.fill('[name="email"]', B.email);
      await p.fill('[name="password"]', PW);
      await p.click("main:visible button[type=submit]");
      await p.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });
      await p.goto(`${base}${locale}/parent/pin?next=/parent/browser`);
      await p.locator("main:visible button[type=submit]:enabled").first().waitFor({ timeout: 60_000 });
      await p.fill('main:visible [name="pin"]', PIN);
      await p.click("main:visible button[type=submit]");
      const note = p.locator('main:visible [data-testid="browser-device"]');
      await note.waitFor({ timeout: 60_000 });
      if (shots) await p.screenshot({ path: path.join(shots, `ext-device${locale.slice(1)}-${touch}.png`), fullPage: true });
      return { kind: await note.getAttribute("data-device"), links: await p.locator('main:visible a[href*="google.com/chrome"], main:visible a[href*="microsoft.com/edge"]').count(), fits: await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth) };
    } finally {
      await b.close();
    }
  };
  const deviceNotes = async () => {
    const iphone = await device("Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 Version/18.5 Mobile/15E148 Safari/604.1", true, "/es");
    const safari = await device("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/26.0 Safari/605.1.15", false, "");
    check("iPhone: use the link page, no pointless download; Safari on a Mac: get Chrome or Edge", iphone.kind === "phone" && iphone.links === 0 && iphone.fits && safari.kind === "browser" && safari.links === 2, JSON.stringify([iphone, safari]));
  };
  // Both browsers at the same time, each with its own family.
  const run = async (channel: "chrome" | "msedge") => {
    const A = await mkFamily(channel);
    const [mia, leo] = [await mkKid(A, "Mia"), await mkKid(A, "Leo")];
    await mkKid(A, "Offie", false);
    const prof = fs.mkdtempSync(path.join(os.tmpdir(), "sos-ext-"));
    const ctx = await chromium.launchPersistentContext(prof, { channel, headless: false, locale: "en-US", ignoreDefaultArgs: ["--disable-extensions"], args: ["--enable-unsafe-extension-debugging", "--lang=en-US"], viewport: null });
    const is = (name: string, ok: boolean, extra = "") => check(`${channel}: ${name}`, ok, extra);
    try {
      const cdp: CDPSession = await ctx.browser()!.newBrowserCDPSession();
      const { id } = (await cdp.send("Extensions.loadUnpacked" as never, { path: dist } as never)) as { id: string };
      is("the add-on loads with the id our server knows", id === EXTENSION_IDS[0], id);
      await ctx.route("https://tinytoys.shop/**", (r) => {
        const u = new URL(r.request().url());
        return r.fulfill({ contentType: "text/html", body: PAGES[u.pathname] ?? "<title>x</title>" });
      });
      const shop = ctx.pages()[0]!;
      const goShop = async (p: string) => {
        await shop.bringToFront();
        await shop.goto(`https://tinytoys.shop${p}`);
      };
      const read = async (p: string) => {
        await goShop(p);
        return shop.evaluate(readPage);
      };
      const [robot, sizes, range, tags, plain] = [await read("/toy/space-robot"), await read("/toy/sizes?variant=2"), await read("/toy/range"), await read("/toy/tags"), await read("/plain")];
      is("reads the product this page shows, not the one beside it", robot.title === "Space Robot <b>X</b>" && robot.price === "24.99" && robot.barcode === upc && robot.image === "https://tinytoys.shop/r.jpg" && robot.product, JSON.stringify(robot));
      is("reads the chosen size; no price when there are several", sizes.title === "Bike big" && sizes.price === "80" && range.price === "" && range.title === "Doll", JSON.stringify([sizes, range]));
      is("share tags, and a page that isn't a product", tags.title === "Tag Toy" && tags.price === "7.00" && tags.product && plain.title === "Grandma's bears" && !plain.product, JSON.stringify([tags, plain]));

      const [wm, tg, two] = [await read("/ip/Whack-Game/14062453718"), await read("/p/doll/-/A-95230083"), await read("/two-prices")];
      is("no product data: the price on the page, a clean name", wm.price === "$24.97" && wm.title === "Whack Game" && wm.product, JSON.stringify(wm));
      is("a price range, or several prices: none is taken", tg.price === "" && two.price === "" && tg.title === "Doll", JSON.stringify([tg, two]));
      is("barcodes from page data only on the shop we know it from", wm.barcode === "" && tg.barcode === "");
      // Stand-ins for the two shops: every request is answered here, nothing reaches the real sites.
      const at = async (origin: string, p: string) => {
        await ctx.route(`${origin}/**`, (r) => r.fulfill({ contentType: "text/html", body: PAGES[new URL(r.request().url()).pathname] ?? "<h1>none</h1>" }));
        await shop.goto(origin + p);
        return shop.evaluate(readPage);
      };
      const [realWm, realTg] = [await at("https://www.walmart.com", "/ip/Whack-Game/14062453718"), await at("https://www.target.com", "/p/doll/-/A-95230083")];
      is("Walmart and Target: the barcode of this page's toy", realWm.barcode === upc && realTg.barcode === upc, JSON.stringify([realWm, realTg]));
      const other = await at("https://www.walmart.com", "/ip/Other/999");
      is("Walmart: never the last toy's barcode", other.barcode === "", JSON.stringify(other));
      const am = await read("/dp/B0ABCD1234");
      is("Amazon's layout: its own name, not the general heading; price and picture", am.title === "Toy Boat, Red" && am.price === "$12.49" && am.image === "https://tinytoys.shop/boat.jpg" && am.product, JSON.stringify(am));
      const [related, kite] = [await read("/toy/related"), await read("/collections/x/products/kite")];
      is("never takes the name or barcode of another toy on the page", related.title === "Toy B" && related.barcode === "" && related.price === "" && !related.product, JSON.stringify(related));
      is("same present under a longer address; real price, readable name", kite.title === "LEGO® Kite & Co" && kite.price === "30" && kite.product, JSON.stringify(kite));

      /** Press the add-on's button on the shop tab, as a person does, and get its window. */
      const press = async (): Promise<Page> => {
        await shop.bringToFront();
        for (const old of ctx.pages().filter((x) => x.url().startsWith("chrome-extension:"))) await old.close().catch(() => {});
        const tab = ((await cdp.send("Target.getTargets", { filter: [{ type: "tab" }] } as never)) as { targetInfos: { targetId: string; url: string }[] }).targetInfos.find((x) => x.url.startsWith("https://tinytoys.shop"));
        await cdp.send("Extensions.triggerAction" as never, { id, targetId: tab!.targetId } as never);
        for (let i = 0; i < 60; i++) {
          const pop = ctx.pages().find((x) => x.url().startsWith(`chrome-extension://${id}/popup.html`));
          if (pop) {
            pop.on("pageerror", (e) => problems.push(`${channel}: ${e.message}`));
            return pop;
          }
          await sleep(100);
        }
        throw new Error("the add-on's window did not open");
      };
      const screen = (p: Page, s: string) => p.locator(`main[data-screen="${s}"]`).waitFor({ timeout: 30_000 });

      // The parent signs in on the site, opens "Browser button" (PIN) and makes a code.
      const site = await ctx.newPage();
      site.on("console", (m) => m.type() === "error" && m.text().includes("MISSING_MESSAGE") && problems.push(m.text()));
      await site.goto(`${base}/signin`);
      await site.locator("main:visible button[type=submit]:enabled").first().waitFor({ timeout: 60_000 });
      await site.fill('[name="email"]', A.email);
      await site.fill('[name="password"]', PW);
      await site.click("main:visible button[type=submit]");
      await site.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });
      await site.goto(`${base}/parent/browser`);
      await site.locator('main:visible [name="pin"]').waitFor({ timeout: 60_000 });
      await site.locator("main:visible button[type=submit]:enabled").first().waitFor({ timeout: 60_000 });
      await site.fill('main:visible [name="pin"]', PIN);
      await site.click("main:visible button[type=submit]");
      const form = site.locator('main:visible [data-testid="browser-code-form"]');
      await form.locator("button[type=submit]:enabled").waitFor({ timeout: 60_000 });
      is("the page asks for the PIN, comes back, and offers only children with Snap a Gift on", site.url().endsWith("/parent/browser") && (await form.locator('[name="kidIds"]').count()) === 2 && !(await form.innerText()).includes("Offie"));
      await form.locator("button[type=submit]").click();
      const shown = site.locator('main:visible [data-testid="browser-code"]');
      await shown.waitFor({ timeout: 60_000 });
      const typed = (await shown.innerText()).trim();
      if (shots) await site.screenshot({ path: path.join(shots, `ext-${channel}-parent.png`), fullPage: true });

      await goShop("/toy/space-robot?q=my-secret-search&id=7");
      let pop = await press();
      await screen(pop, "link");
      if (shots) await pop.screenshot({ path: path.join(shots, `ext-${channel}-1-link.png`), fullPage: true });
      is("before linking it says what is sent and asks a grown-up", (await pop.locator("main").innerText()).includes("Nothing about the page is sent without that tap"));
      await pop.fill("#code", "WRONG234");
      await pop.click("button[type=submit]");
      await pop.locator('[role=alert][data-error="badCode"]').waitFor({ timeout: 30_000 });
      await pop.fill("#code", typed);
      await pop.click("button[type=submit]");
      await screen(pop, "ask");
      if (shots) await pop.screenshot({ path: path.join(shots, `ext-${channel}-2-ask.png`), fullPage: true });
      const askText = await pop.locator("main").innerText();
      is("linked: shows the present as plain text, the shop and the children's public names", askText.includes("Space Robot <b>X</b>") && askText.includes("tinytoys.shop") && askText.includes("M. Star") && askText.includes("L. Star") && !askText.includes("Mia"), askText);
      is("no child picked yet: nothing is sent", (await pop.locator("input[type=radio]:checked").count()) === 0);
      const bodies: string[] = [];
      pop.on("request", (r) => r.url().endsWith("/requests") && bodies.push(r.postData() ?? ""));
      await pop.click('label.kid:has-text("L. Star")');
      await pop.click("button.big");
      await screen(pop, "sent");
      if (shots) await pop.screenshot({ path: path.join(shots, `ext-${channel}-3-sent.png`), fullPage: true });
      const mine = (await waiting(leo)).at(-1);
      is("sent for the picked child: price, barcode and the cleaned link", mine?.page.url === "https://tinytoys.shop/toy/space-robot?id=7" && mine.page.priceCents === 2499 && mine.page.upc === upc && mine.source === "extension", JSON.stringify(mine?.page));
      is("the search words never left the browser", bodies.length === 1 && !bodies[0]!.includes("secret"), bodies.join());
      is("the parent sees it waiting", (await parentPageRequests(A)).some((r) => r.kidName === "Leo" && r.title.startsWith("Space Robot")));

      pop = await press();
      await screen(pop, "ask");
      is("opened again: still linked, the last child is picked", (await pop.locator("input[type=radio]:checked").getAttribute("value")) === leo);
      await pop.click("button.big");
      await screen(pop, "listed");
      is("the same present again: already on its way, one request", (await waiting(leo)).length === 1);
      await goShop("/search/gift%20for%20mia");
      pop = await press();
      await screen(pop, "no-page");
      is("a search page: asks for a present's page, nothing to send", (await pop.locator("button.big").count()) === 0);
      await goShop("/plain");
      pop = await press();
      await screen(pop, "ask");
      is("a page that may not be a present: asks first", (await pop.locator(".note").innerText()).includes("Is this a present?"));
      await setSnapOptIn(A, leo, false);
      await setSnapOptIn(A, mia, false);
      pop = await press();
      await screen(pop, "no-kids");
      is("Snap a Gift switched off for all: nothing to press but unlink", (await pop.locator("button").count()) === 1);
      await setSnapOptIn(A, leo, true);
      await setSnapOptIn(A, mia, true);

      // Unlinked by the parent on the site → the add-on notices the next time it opens.
      await site.bringToFront();
      await site.reload();
      await site.locator('main:visible [data-testid="browser-unlink"]:enabled').click({ timeout: 60_000 });
      await site.locator('main:visible [data-testid="browser-row"]').waitFor({ state: "detached", timeout: 60_000 });
      await goShop("/plain");
      pop = await press();
      await screen(pop, "link");
      is("unlinked by the parent: asks to be linked again", (await pop.locator(".note").innerText()).includes("isn't linked any more"));
      const again = await code(A, [mia]);
      await pop.fill("#code", again);
      await pop.click("button[type=submit]");
      await screen(pop, "ask");
      is("one child: picked already", (await pop.locator("input[type=radio]:checked").count()) === 1);
      await pop.click("button.quiet");
      is("unlinking asks twice", (await ExtensionDevice.countDocuments({ familyId: A.familyId })) === 1);
      await pop.click("button.quiet");
      await screen(pop, "link");
      is("unlinked from the add-on: the server forgot it too", (await ExtensionDevice.countDocuments({ familyId: A.familyId })) === 0);
    } catch (e) {
      is("ran to the end", false, e instanceof Error ? e.message.split("\n").slice(0, 4).join(" ") : String(e));
    } finally {
      await ctx.close().catch(() => {});
      fs.rmSync(prof, { recursive: true, force: true, maxRetries: 5 });
    }
  };
  await Promise.all([run("chrome"), run("msedge"), deviceNotes()]);
  check("no missing texts and no script errors", problems.length === 0, problems.join(" | ").slice(0, 300));
} catch (e) {
  check("ran to the end", false, e instanceof Error ? e.message.split("\n").slice(0, 3).join(" ") : String(e));
} finally {
  await Season.collection.deleteOne({ year });
  if (savedSeason) await Season.collection.insertOne(savedSeason);
  await PlatformSettings.collection.deleteOne({ key: "platform" });
  if (savedSettings) await PlatformSettings.collection.insertOne(savedSettings);
  await resetLimits();
  if (savedLimits.length) await RateLimit.collection.insertMany(savedLimits);
  for (const f of fams) {
    const familyId = new mongoose.Types.ObjectId(f);
    for (const m of [PageRequest, PhotoGiftRequest, ExtensionDevice, ExtensionLinkCode, Kid]) await m.collection.deleteMany({ familyId });
    await Family.collection.deleteOne({ _id: familyId });
    await Lock.collection.deleteOne({ _id: pageRequestsLock(f) as never });
  }
  for (const u of users) await User.collection.deleteOne({ _id: u as never });
  await mongoose.disconnect();
}
process.exitCode = report();
