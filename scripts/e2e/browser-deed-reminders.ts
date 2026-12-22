/**
 * Real-browser E2E (Edge, headless) for good-deed reminders on the phone (docs/plans/deed-reminders.md, owner
 * 2026-12-21). A tiny FAKE PUSH SERVICE runs inside this script (node http on 127.0.0.1) and DECRYPTS every message with
 * the test subscription's private key, like a phone would.
 *
 *   # one VAPID pair for the run (any NEW pair; `npm run push:keys` prints one) in a scratch env file:
 *   #   VAPID_PUBLIC_KEY=… VAPID_PRIVATE_KEY=… VAPID_SUBJECT=mailto:e2e@spiritofsanta.test SOS_FAKE_PUSH_ORIGIN=http://127.0.0.1:4790
 *   cd apps/family && <those env vars> NEXTAUTH_URL=http://localhost:3010 AUTH_URL=http://localhost:3010 SOS_FAKE_VISION=1 \
 *        npx next dev --port 3010 > <log>
 *   node --conditions=react-server --env-file=apps/family/.env.local --env-file=<scratch env file> \
 *        scripts/e2e/browser-deed-reminders.ts http://localhost:3010
 *
 * Why the subscription is a TEST one: headless Edge has no connection to a real push service (Google's FCM), so a real
 * `pushManager.subscribe()` can't give us an endpoint we could receive on (the script probes it and prints the result).
 * The page's `PushManager.subscribe/getSubscription` are replaced (init script) by a subscription whose endpoint is this
 * script's fake service and whose keys this script holds. EVERYTHING after that is real: the page's button and
 * script, the Server Action (PIN, Zod, host allow-list, family checks), the database, the RFC 8291 encryption, the
 * VAPID header, the HTTP delivery and the bookkeeping. The real /sw.js is registered by the page and its `push` handler
 * is exercised through the browser's DevTools protocol (ServiceWorker.deliverPushMessage).
 *
 * *_dev database only. Creates and removes all its own data.
 */
import { createServer, type IncomingMessage } from "node:http";
import { randomBytes, verify } from "node:crypto";
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { AuditLog, connectDb, Family, Kid, Lock, PushDevice, RateLimit, User } from "@repo/db";
import { hashSecret } from "@repo/auth/password";
import { savePushDevice } from "@repo/deeds/push-devices";
import { decryptPayload, makeTestSubscriptionKeys } from "@repo/push/receiver";
import { createPublicKey } from "node:crypto";
import { makeChecks } from "./lib.ts";

const [base] = process.argv.slice(2);
if (!base) throw new Error("usage: browser-deed-reminders.ts <familyUrl>");
const FAKE = process.env.SOS_FAKE_PUSH_ORIGIN;
const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY;
if (!FAKE || !VAPID_PUBLIC || !process.env.VAPID_PRIVATE_KEY) throw new Error("needs VAPID_* and SOS_FAKE_PUSH_ORIGIN (see the header)");
const { check, report } = makeChecks();
const tag = randomBytes(4).toString("hex");
const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");

// ── The fake push service ────────────────────────────────────────────────────────────────────────────────────────────
type Hit = { path: string; headers: IncomingMessage["headers"]; body: Buffer };
const hits: Hit[] = [];
/** path → HTTP status to answer (default 201). */
const answer = new Map<string, number>();
const fake = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    hits.push({ path: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) });
    res.writeHead(answer.get(req.url ?? "") ?? 201).end();
  });
});
const fakeUrl = new URL(FAKE);
await new Promise<void>((r) => fake.listen(Number(fakeUrl.port), fakeUrl.hostname, r));

/** A test subscription: an endpoint on the fake service + keys only this script knows. */
function testSub(name: string) {
  const k = makeTestSubscriptionKeys();
  const path = `/push/${name}-${tag}`;
  return { path, endpoint: `${FAKE}${path}`, p256dh: k.p256dh.toString("base64url"), auth: k.auth.toString("base64url"), privateKey: k.privateKey, authBuf: k.auth };
}
type TestSub = ReturnType<typeof testSub>;
const hitsFor = (s: TestSub) => hits.filter((h) => h.path === s.path);
const open = (h: Hit, s: TestSub) => JSON.parse(decryptPayload(h.body, { privateKey: s.privateKey, auth: s.authBuf }).toString("utf8")) as { title: string; body: string; url: string; tag: string };

/** Does the VAPID JWT verify with the public key, with aud = the fake origin and a mailto/https sub and exp ≤ 24 h? */
function vapidOk(h: Hit): boolean {
  const m = /^vapid t=([^,]+), k=(.+)$/.exec(String(h.headers.authorization ?? ""));
  if (!m || m[2] !== VAPID_PUBLIC) return false;
  const [hd, cl, sg] = m[1]!.split(".");
  const p = Buffer.from(VAPID_PUBLIC!, "base64url");
  const key = createPublicKey({ key: { kty: "EC", crv: "P-256", x: p.subarray(1, 33).toString("base64url"), y: p.subarray(33).toString("base64url") }, format: "jwk" });
  const claims = JSON.parse(Buffer.from(cl!, "base64url").toString()) as { aud?: string; exp?: number; sub?: string };
  const now = Date.now() / 1000;
  return (
    verify("sha256", Buffer.from(`${hd}.${cl}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(sg!, "base64url")) &&
    claims.aud === FAKE &&
    typeof claims.exp === "number" && claims.exp > now && claims.exp <= now + 24 * 3600 &&
    /^(mailto:|https:)/.test(claims.sub ?? "")
  );
}

// ── Fixtures: family A (3 children, one not registered) + family B (1 child) ─────────────────────────────────────────
const PW = `remind pass ${tag}`;
const PIN = "7391";
const registered = { status: "registered", registeredAt: new Date(), method: "card" } as const;
async function makeFamily(label: string) {
  const user = await User.create({ email: `e2e-remind-${label}-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(PW), role: "parent", status: "active", locale: "en" });
  const fam = await Family.create({ ownerUserId: user._id, familyName: `Remind${label}${tag}`, parentPinHash: await hashSecret(PIN), consent: { version: "test", acceptedAt: new Date() } });
  await User.updateOne({ _id: user._id }, { $set: { familyId: fam._id } });
  return { user, fam, parent: { id: String(user._id), familyId: String(fam._id) } };
}
const A = await makeFamily("a");
const B = await makeFamily("b");
const kid = async (famId: unknown, first: string, display: string, reg = true) =>
  Kid.create({ familyId: famId, firstName: `${first}${tag}`, birthYear: 2017, displayName: display, ...(reg ? { registration: registered } : {}) });
const mia = await kid(A.fam._id, "Miafirst", `Mia${tag}`.slice(0, 20));
const leo = await kid(A.fam._id, "Leofirst", `Leo${tag}`.slice(0, 20));
const unreg = await kid(A.fam._id, "Newfirst", `New${tag}`.slice(0, 20), false);
const bkid = await kid(B.fam._id, "Bfirst", `Bee${tag}`.slice(0, 20));
const [miaId, leoId, unregId, bkidId] = [mia, leo, unreg, bkid].map((k) => String(k._id));

const browser = await chromium.launch({ channel: "msedge", headless: true });
const pageErrors: string[] = [];

/** Replace the browser's PushManager with one that returns `sub` (see the header for why). */
async function stubPush(ctx: BrowserContext, sub: TestSub) {
  await ctx.addInitScript((s: { endpoint: string; p256dh: string; auth: string }) => {
    const KEY = "e2e-fake-sub";
    const make = (serverKey: string) => ({
      endpoint: s.endpoint,
      expirationTime: null,
      options: { userVisibleOnly: true, applicationServerKey: Uint8Array.from(atob(serverKey), (c) => c.charCodeAt(0)).buffer },
      toJSON: () => ({ endpoint: s.endpoint, expirationTime: null, keys: { p256dh: s.p256dh, auth: s.auth } }),
      unsubscribe: async () => {
        localStorage.removeItem(KEY);
        return true;
      },
    });
    PushManager.prototype.subscribe = async function (opts?: PushSubscriptionOptionsInit) {
      const raw = opts?.applicationServerKey as Uint8Array;
      const b64 = btoa(String.fromCharCode(...new Uint8Array(raw)));
      localStorage.setItem(KEY, b64);
      return make(b64) as unknown as PushSubscription;
    };
    PushManager.prototype.getSubscription = async function () {
      const k = localStorage.getItem(KEY);
      return (k ? make(k) : null) as unknown as PushSubscription | null;
    };
  }, { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth });
}

async function signedIn(user: { email: string }, opts: { sub?: TestSub; userAgent?: string; noPush?: boolean } = {}) {
  const ctx = await browser.newContext(opts.userAgent ? { userAgent: opts.userAgent } : {});
  await ctx.grantPermissions(["notifications"], { origin: base });
  if (opts.sub) await stubPush(ctx, opts.sub);
  if (opts.noPush) await ctx.addInitScript(() => void delete (window as unknown as { PushManager?: unknown }).PushManager);
  const p = await ctx.newPage();
  p.on("pageerror", (e) => pageErrors.push(e.message));
  await p.goto(`${base}/signin`);
  await hydrated(p);
  await p.fill('[name="email"]', user.email);
  await p.fill('[name="password"]', PW);
  await p.click("main:visible button[type=submit]");
  await p.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 90_000 });
  return { ctx, p };
}
const hydrated = (p: Page) =>
  p.waitForFunction(
    () => {
      const b = [...document.querySelectorAll("main button[type=submit]")].filter((x) => x.checkVisibility());
      return b.length > 0 && b.every((x) => !(x as HTMLButtonElement).disabled);
    },
    undefined,
    { timeout: 90_000 },
  );
/** Open /parent/reminders, typing the PIN when asked; waits until the page decided what this browser supports. */
async function openReminders(p: Page) {
  await p.goto(`${base}/parent/reminders`);
  await p.locator('main:visible [name="pin"], main:visible [data-testid="reminders-turn-on"]').first().waitFor({ timeout: 90_000 });
  if ((await p.locator('main:visible [name="pin"]').count()) > 0) {
    await hydrated(p);
    await p.fill('main:visible [name="pin"]', PIN);
    await p.click("main:visible button[type=submit]");
  }
  await p.locator('main:visible [data-testid="reminders-turn-on"]:not([data-support="checking"])').waitFor({ timeout: 90_000 });
}
async function tick(p: Page, kidIds: string[]) {
  for (const box of await p.locator('main:visible input[name="kid"]').all()) {
    const want = kidIds.includes((await box.getAttribute("value")) ?? "");
    if ((await box.isChecked()) !== want) await box.click();
  }
}
/** Tap "Turn on reminders" / "Save children" and return the message shown once it equals `expected` (or whatever shows). */
async function tapOn(p: Page, expected: string): Promise<string> {
  await p.click('main:visible [data-testid="reminders-on"]');
  const read = () => p.evaluate(() => [...document.querySelectorAll('main [data-testid="reminders-message"]')].map((e) => e.textContent ?? "").find((t) => t.length > 0) ?? "");
  await p.waitForFunction((e) => [...document.querySelectorAll('main [data-testid="reminders-message"]')].some((x) => x.textContent === e), expected, { timeout: 60_000 }).catch(() => undefined);
  return read();
}
const devicesOf = (famId: unknown) => PushDevice.find({ familyId: famId }).select("+keys").lean();

const phone1 = testSub("phone1");
const tablet = testSub("tablet");
let ctxs: BrowserContext[] = [];
try {
  // ── 0. Does a REAL headless subscribe work? (informational; explains the stub) ──────────────────────────────────────
  {
    const { ctx, p } = await signedIn(A.user);
    ctxs.push(ctx);
    await openReminders(p);
    const probe = await p.evaluate(async (key: string) => {
      try {
        const reg = await navigator.serviceWorker.ready;
        const k = Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (key.length % 4)) % 4)), (c) => c.charCodeAt(0));
        const s = await Promise.race([
          reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: k }),
          new Promise<never>((_, no) => setTimeout(() => no(new Error("no answer in 15 s")), 15_000)),
        ]);
        const host = new URL(s.endpoint).host;
        await s.unsubscribe();
        return `subscribed (${host})`;
      } catch (e) {
        return `refused: ${(e as Error).name}: ${(e as Error).message}`;
      }
    }, VAPID_PUBLIC!);
    console.log(`real headless pushManager.subscribe(): ${probe}`);
    const sw = await p.evaluate(async () => (await navigator.serviceWorker.getRegistration("/"))?.active?.scriptURL ?? null);
    check("the page registers OUR service worker /sw.js (scope /)", !!sw && new URL(sw).pathname === "/sw.js");
    const swRes = await fetch(`${base}/sw.js`);
    const swText = await swRes.text();
    check("sw.js is served no-cache, with only push + notificationclick handlers (no fetch handler, no cache)", swRes.headers.get("cache-control")?.includes("no-cache") === true && /addEventListener\("push"/.test(swText) && /addEventListener\("notificationclick"/.test(swText) && !/addEventListener\("fetch"/.test(swText) && !/caches\./.test(swText));
    const csp = (await fetch(`${base}/parent/reminders`)).headers.get("content-security-policy") ?? "";
    check("CSP has worker-src 'self'", csp.includes("worker-src 'self'"));
    const manifest = (await (await fetch(`${base}/manifest.webmanifest`)).json()) as { display?: string };
    check("family manifest opens as an app (display standalone)", manifest.display === "standalone");
    await ctx.close();
    ctxs = [];
  }

  // ── 1. Refusals: not signed in, signed in but no PIN ─────────────────────────────────────────────────────────────────
  {
    const anon = await fetch(`${base}/parent/reminders`, { redirect: "manual" });
    const anonBody = anon.status === 200 ? await anon.text() : "";
    check("signed out: no reminders page content", !anonBody.includes('data-testid="reminders-turn-on"'));
    const { ctx, p } = await signedIn(A.user, { sub: phone1 });
    ctxs.push(ctx);
    await p.goto(`${base}/parent/reminders`);
    await p.locator('main:visible [name="pin"]').waitFor({ timeout: 90_000 });
    check("signed in WITHOUT the PIN: sent to the PIN page (back to /parent/reminders after)", new URL(p.url()).pathname === "/parent/pin" && new URL(p.url()).searchParams.get("next") === "/parent/reminders");
    check("…and the page shows nothing of the reminders panel", (await p.locator('[data-testid="reminders-turn-on"]').count()) === 0);
  }

  // ── 2. Turn on (phone 1, ticks Mia only) ─────────────────────────────────────────────────────────────────────────────
  const { p: pA } = { p: (await ctxs[0]!.pages())[0]! };
  await openReminders(pA);
  check("page lists only REGISTERED children to tick (not the unregistered one)", (await pA.locator('main:visible input[name="kid"]').count()) === 2 && (await pA.locator(`main:visible input[name="kid"][value="${unregId}"]`).count()) === 0);
  await tick(pA, [miaId]);
  check("turn on → 'Reminders are on for this phone.'", (await tapOn(pA, "Reminders are on for this phone.")) === "Reminders are on for this phone.");
  let rowsA = await devicesOf(A.fam._id);
  check("one PushDevice for family A: Mia only, kind computer, locale en, keys stored", rowsA.length === 1 && rowsA[0]!.kidIds.map(String).join() === miaId && rowsA[0]!.kind === "computer" && rowsA[0]!.locale === "en" && rowsA[0]!.keys?.p256dh === phone1.p256dh && rowsA[0]!.endpoint === phone1.endpoint);
  check("audit push_device.add (no endpoint, no keys, no names)", await (async () => {
    const a = await AuditLog.findOne({ action: "push_device.add", targetId: String(rowsA[0]!._id) }).lean();
    const text = JSON.stringify(a?.details ?? {});
    return !!a && !text.includes("push/") && !text.includes(phone1.p256dh) && !text.includes(`Mia${tag}`);
  })());
  await pA.locator('main:visible [data-testid="this-phone"]').waitFor({ timeout: 60_000 });
  const row1 = await pA.locator('main:visible [data-testid="reminder-device"]').innerText();
  check("the list marks 'This phone' and shows the child's first name", row1.includes("This phone") && row1.includes(`Miafirst${tag}`) && !row1.includes(`Leofirst${tag}`));

  // ── 3. "Send a test" → one encrypted push, VAPID header verifies, words name nobody ─────────────────────────────────
  await RateLimit.collection.deleteMany({ key: `push-test:${A.parent.familyId}` });
  await pA.click('main:visible [data-testid="device-test"]');
  await pA.locator('main:visible [data-testid="reminder-device"] [role="status"], main:visible [data-testid="reminder-device"] [role="alert"]').first().waitFor({ timeout: 60_000 });
  const t1 = hitsFor(phone1);
  const testMsg = t1.length === 1 ? open(t1[0]!, phone1) : null;
  check("test push: exactly one request to the phone's endpoint", t1.length === 1);
  check("test push: decrypts with the phone's keys (RFC 8291) to the test words, no child's name", testMsg?.title === "Spirit of Santa" && testMsg.body === "Reminders are on for this phone. 🎄" && !JSON.stringify(testMsg).includes(tag));
  check("test push: VAPID JWT verifies with our public key; aud = push service origin; exp ≤ 24 h; sub contact", !!t1[0] && vapidOk(t1[0]));
  check("test push: TTL + Urgency + aes128gcm headers", t1[0]?.headers.ttl === "600" && t1[0]?.headers.urgency === "normal" && t1[0]?.headers["content-encoding"] === "aes128gcm");

  // ── 4. The REAL sw.js push handler (DevTools delivers a message straight to the worker) ─────────────────────────────
  {
    const cdp = await pA.context().newCDPSession(pA);
    const seen: { registrationId: string; scopeURL: string }[] = [];
    cdp.on("ServiceWorker.workerRegistrationUpdated", (e: { registrations: { registrationId: string; scopeURL: string }[] }) => void seen.push(...e.registrations));
    await cdp.send("ServiceWorker.enable");
    for (let i = 0; i < 50 && !seen.some((r) => r.scopeURL.startsWith(base)); i++) await pA.waitForTimeout(100);
    const reg = seen.find((r) => r.scopeURL.startsWith(base));
    const deliver = async (data: string) => cdp.send("ServiceWorker.deliverPushMessage", { origin: new URL(base).origin, registrationId: reg!.registrationId, data });
    const shown = async () =>
      pA.evaluate(async () => {
        const r = await navigator.serviceWorker.ready;
        return (await r.getNotifications()).map((n) => ({ title: n.title, body: n.body, tag: n.tag, url: (n.data as { url?: string } | null)?.url }));
      });
    if (reg) {
      await deliver(JSON.stringify({ title: "Spirit of Santa", body: "Mia, a new good deed is waiting for you! 🎄", url: `/kids/${miaId}`, tag: `d${miaId}` }));
      await pA.waitForTimeout(1500);
      const n1 = await shown();
      check("sw.js shows the notification (title, body, tag, same-origin path)", n1.some((n) => n.title === "Spirit of Santa" && n.body.startsWith("Mia,") && n.tag === `d${miaId}` && n.url === `/kids/${miaId}`), JSON.stringify(n1));
      await deliver(JSON.stringify({ title: "x", body: "y", url: "https://evil.example/steal", tag: "evil" }));
      await deliver(JSON.stringify({ title: "x", body: "y", url: "//evil.example/steal", tag: "evil2" }));
      await deliver("not json at all");
      await pA.waitForTimeout(1500);
      const n2 = await shown();
      check("sw.js: an off-site URL is replaced by '/' (never opens another site)", n2.filter((n) => n.tag === "evil" || n.tag === "evil2").every((n) => n.url === "/") && n2.some((n) => n.tag === "evil"));
      check("sw.js: unreadable data still shows a notification (Safari rule), generic title", n2.some((n) => n.title === "Spirit of Santa" && n.body === "" && n.url === "/"));
    } else check("service worker registration visible to DevTools", false);
  }

  // ── 5. Attacks through the real Server Action (request rewritten in flight) ──────────────────────────────────────────
  async function rewriteNextAction(p: Page, from: string, to: string) {
    await p.route(`${base}/parent/reminders`, async (route) => {
      const req = route.request();
      if (req.method() === "POST" && req.headers()["next-action"] && (req.postData() ?? "").includes(from)) {
        await route.continue({ postData: (req.postData() ?? "").split(from).join(to) });
      } else await route.continue();
    });
  }
  const KIDS_ERR = "Pick at least one of your registered children.";
  await rewriteNextAction(pA, miaId, bkidId);
  await tick(pA, [miaId, leoId]);
  check("ANOTHER family's child id (request rewritten) is refused", (await tapOn(pA, KIDS_ERR)) === KIDS_ERR);
  rowsA = await devicesOf(A.fam._id);
  check("…and nothing changed (still Mia only)", rowsA.length === 1 && rowsA[0]!.kidIds.map(String).join() === miaId);
  await pA.unrouteAll();
  await rewriteNextAction(pA, miaId, unregId);
  check("an UNREGISTERED child of the family is refused too", (await tapOn(pA, KIDS_ERR)) === KIDS_ERR);
  await pA.unrouteAll();
  const SSRF_ERR = "This phone's notification service can't be used. Try another browser.";
  await rewriteNextAction(pA, phone1.endpoint, "https://evil.example/push/x");
  check("an endpoint that isn't a push service (SSRF) is refused", (await tapOn(pA, SSRF_ERR)) === SSRF_ERR);
  await pA.unrouteAll();
  check("…none of the refused taps saved anything", (await devicesOf(A.fam._id)).length === 1 && (await devicesOf(A.fam._id))[0]!.kidIds.length === 1);
  const svc = await savePushDevice(A.parent, { endpoint: "https://push.apple.com.evil.example/x", keys: { p256dh: phone1.p256dh, auth: phone1.auth }, kidIds: [miaId], kind: "iphone", locale: "en" });
  check("service: look-alike push host refused", !svc.ok && svc.error === "invalid");
  const svcB = await savePushDevice(B.parent, { endpoint: tablet.endpoint, keys: { p256dh: tablet.p256dh, auth: tablet.auth }, kidIds: [miaId], kind: "ipad", locale: "en" });
  check("service: family B can't tick family A's child", !svcB.ok && svcB.error === "kids" && (await PushDevice.countDocuments({ familyId: B.fam._id })) === 0);

  // ── 6. Locked PIN between page load and the tap → the action refuses ─────────────────────────────────────────────────
  await pA.context().clearCookies({ name: /parent-unlock/ });
  await tick(pA, [miaId, leoId]);
  const LOCKED = "The parent area locked itself (15 minutes). Enter your PIN again.";
  check("PIN lock expired before the tap: the Server Action refuses ('locked'), nothing saved", (await tapOn(pA, LOCKED)) === LOCKED && (await devicesOf(A.fam._id))[0]!.kidIds.length === 1);

  // ── 7. Save children again (unlocked) → same phone row, Mia + Leo ───────────────────────────────────────────────────
  await openReminders(pA);
  await tick(pA, [miaId, leoId]);
  await tapOn(pA, "Reminders are on for this phone.");
  rowsA = await devicesOf(A.fam._id);
  check("same phone saved again = SAME row, now Mia + Leo (no duplicate)", rowsA.length === 1 && rowsA[0]!.kidIds.map(String).sort().join() === [miaId, leoId].sort().join());

  // ── 8. iPhone Safari tab (no PushManager) → Add to Home Screen help ─────────────────────────────────────────────────
  {
    const { ctx, p } = await signedIn(A.user, { noPush: true, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1" });
    await openReminders(p);
    const help = await p.locator('main:visible [data-testid="ios-help"]').innerText().catch(() => "");
    check("iPhone browser tab: step-by-step 'Add to Home Screen' help, no button", help.includes("add Spirit of Santa to your Home Screen") && help.includes("Share") && (await p.locator('main:visible [data-testid="reminders-on"]').count()) === 0);
    await ctx.close();
  }

  // ── 9. Spanish page ───────────────────────────────────────────────────────────────────────────────────────────────────
  {
    const { ctx, p } = await signedIn(A.user, { sub: tablet });
    await p.goto(`${base}/es/parent/reminders`);
    await p.locator('main:visible [name="pin"], main:visible [data-testid="reminders-turn-on"]').first().waitFor({ timeout: 90_000 });
    if ((await p.locator('main:visible [name="pin"]').count()) > 0) {
      await hydrated(p);
      await p.fill('main:visible [name="pin"]', PIN);
      await p.click("main:visible button[type=submit]");
    }
    await p.locator('main:visible [data-testid="reminders-turn-on"]:not([data-support="checking"])').waitFor({ timeout: 90_000 });
    check("Spanish page: title + intro", (await p.locator("main:visible h1").innerText()) === "Recordatorios en el teléfono" && (await p.locator("main:visible").innerText()).includes("cada 2 días (como máximo 3)"));
    // A second device ("the child's tablet"), Leo only, in Spanish.
    await tick(p, [leoId]);
    const ES_ON = "Los recordatorios están activados en este teléfono.";
    check("Spanish: saved message", (await tapOn(p, ES_ON)) === ES_ON);
    const tab = await PushDevice.findOne({ endpoint: tablet.endpoint }).lean();
    check("tablet saved for Leo only, locale es", !!tab && tab.kidIds.map(String).join() === leoId && tab.locale === "es");
    await ctx.close();
  }

  // ── 10. Remove THIS phone ─────────────────────────────────────────────────────────────────────────────────────────────
  const phoneRow = await PushDevice.findOne({ endpoint: phone1.endpoint }).lean();
  await openReminders(pA);
  await pA.locator(`main:visible [data-testid="reminder-device"][data-id="${String(phoneRow!._id)}"] [data-testid="device-remove"]`).click();
  await pA.waitForFunction((id) => !document.querySelector(`[data-testid="reminder-device"][data-id="${id}"]`), String(phoneRow!._id), { timeout: 60_000 });
  check("remove: the phone row is deleted, the tablet stays", !(await PushDevice.exists({ endpoint: phone1.endpoint })) && !!(await PushDevice.exists({ endpoint: tablet.endpoint })));
  check("remove: audit push_device.remove by parent", (await AuditLog.countDocuments({ action: "push_device.remove", targetId: String(phoneRow!._id), "details.by": "parent" } as never)) === 1);
  check("remove of THIS phone also ended the browser's subscription", (await pA.evaluate(() => localStorage.getItem("e2e-fake-sub"))) === null);

  check("no page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
} finally {
  for (const c of ctxs) await c.close().catch(() => undefined);
  await browser.close();
  fake.close();
  const fams = [A.fam._id, B.fam._id];
  const devIds = (await PushDevice.collection.find({ familyId: { $in: fams } }, { projection: { _id: 1 } }).toArray()).map((d) => d._id);
  await AuditLog.collection.deleteMany({ $or: [{ targetId: { $in: [...devIds, ...devIds.map(String)] } }, { actorUserId: { $in: [A.user._id, B.user._id] } }] } as never);
  await PushDevice.collection.deleteMany({ familyId: { $in: fams } });
  await RateLimit.collection.deleteMany({ key: { $in: [`push-test:${A.parent.familyId}`, `push-test:${B.parent.familyId}`] } } as never);
  await Lock.collection.deleteMany({ _id: { $in: fams.map((f) => `push-devices:${String(f)}`) } } as never);
  await Kid.collection.deleteMany({ familyId: { $in: fams } });
  await Family.collection.deleteMany({ _id: { $in: fams } });
  await User.collection.deleteMany({ _id: { $in: [A.user._id, B.user._id] } });
  await mongoose.disconnect();
}
process.exit(report());
