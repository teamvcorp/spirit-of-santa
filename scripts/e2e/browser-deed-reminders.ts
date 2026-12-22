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
 * Covers (R1, the parent's opt-in): sw.js / CSP / manifest; signed-out and no-PIN visitors refused; ticked REGISTERED
 * children only; "Send a test" decrypted + VAPID JWT verified; another family's child, an unregistered child and a
 * non-push endpoint refused (Server Action request rewritten in flight); PIN expired before the tap; same phone = same
 * row; iPhone Safari tab → Add to Home Screen help; Spanish; remove (this phone also unsubscribes).
 * (R2, when it sends): the parent's Yes in the browser → exactly ONE push, to the phone ticked for that child, words =
 * display name only; one push per (phone, child), each phone in its language; No → nothing; the daily job on a simulated
 * clock (+2/+4/+6 days, max 3, the last day once, never twice a day, never at night, nothing after expiry); two
 * overlapping runs send once; a child without a phone stays unclaimed; 410 deletes a phone at once; other failures count
 * at most once per Central day and delete only after 5 different days with no success between (a success resets the
 * count); 401/403 (our keys) never count; the cron route needs CRON_SECRET.
 * (Review fixes): the Topic header / notification tag is an HMAC of the child's id (pushTopic), never the id; the
 * parent's Yes sends the push in `after()` (service calls send it with notifyOfferApproved); a phone moved to another
 * family gets a NEW row (new id and date), the old row is deleted.
 * (R3, compliance): the data download + 'Our data' list the phones (never the push address or keys); deleting a child
 * takes it off every phone (a phone left reminding nobody is deleted); deleting a family deletes its phones.
 *
 * *_dev database only. Creates and removes all its own data.
 */
import { createServer, type IncomingMessage } from "node:http";
import { createPublicKey, randomBytes, verify } from "node:crypto";
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { AuditLog, connectDb, DeedOffer, Family, FamilyHelper, Kid, Lock, PushDevice, RateLimit, User } from "@repo/db";
import { hashSecret } from "@repo/auth/password";
import { createHelperOffer, parentDecideOffer } from "@repo/deeds/offers";
import { notifyKids, pushTopic, savePushDevice } from "@repo/deeds/push-devices";
import { notifyOfferApproved, runDeedReminders } from "@repo/deeds/reminders";
import { familyDataExport } from "@repo/families/data-export";
import { eraseFamily, eraseKid } from "@repo/families/erase";
import { calendarDateIn, isoDay } from "@repo/lib/season";
import { DAY_MS } from "@repo/lib/time";
import { decryptPayload, makeTestSubscriptionKeys } from "@repo/push/receiver";
import { makeChecks } from "./lib.ts";

const [base] = process.argv.slice(2);
if (!base) throw new Error("usage: browser-deed-reminders.ts <familyUrl>");
const FAKE = process.env.SOS_FAKE_PUSH_ORIGIN;
const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY;
if (!FAKE || !VAPID_PUBLIC || !process.env.VAPID_PRIVATE_KEY) throw new Error("needs VAPID_* and SOS_FAKE_PUSH_ORIGIN (see the header)");
const { check, report } = makeChecks();
const tag = randomBytes(4).toString("hex");
const startedAt = new Date();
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
/** Mia's Topic header / notification tag: an HMAC of her id (needs NEXTAUTH_SECRET from apps/family/.env.local). */
const miaTopic = pushTopic(miaId);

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
      await deliver(JSON.stringify({ title: "Spirit of Santa", body: "Mia, a new good deed is waiting for you! 🎄", url: `/kids/${miaId}`, tag: miaTopic }));
      await pA.waitForTimeout(1500);
      const n1 = await shown();
      check("sw.js shows the notification (title, body, tag, same-origin path)", n1.some((n) => n.title === "Spirit of Santa" && n.body.startsWith("Mia,") && n.tag === miaTopic && n.url === `/kids/${miaId}`), JSON.stringify(n1));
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

  // ══ R2: the approval notification + the daily reminders ══════════════════════════════════════════════════════════════
  // Phones now: tablet (Leo, Spanish, saved above). Add phoneM (Mia + Leo, English) and family B's phone (B's child).
  const phoneM = testSub("phoneM");
  const bPhone = testSub("bphone");
  const kinds = { kind: "android" as const, locale: "en" as const };
  const saveM = await savePushDevice(A.parent, { endpoint: phoneM.endpoint, keys: { p256dh: phoneM.p256dh, auth: phoneM.auth }, kidIds: [miaId, leoId], ...kinds });
  const saveB = await savePushDevice(B.parent, { endpoint: bPhone.endpoint, keys: { p256dh: bPhone.p256dh, auth: bPhone.auth }, kidIds: [bkidId], ...kinds });
  check("fixture phones saved (phoneM: Mia + Leo; family B: its child)", saveM.ok && saveB.ok);
  const helper = await FamilyHelper.create({ familyId: A.fam._id, displayName: `Rose${tag}`, email: `e2e-remind-rose-${tag}@spiritofsanta.test`, status: "active", kidIds: [mia._id, leo._id], acceptedAt: new Date() });
  const rose = { id: String(helper._id), familyId: A.parent.familyId, kidIds: [miaId, leoId], linkVersion: 1 };
  const SECRET_DEED = `Secret deed ${tag}`;
  const PLACE = `SECRET-PLACE-${tag}`;
  const tomorrow = isoDay(calendarDateIn(new Date(Date.now() + DAY_MS)));
  const mkOffer = async (kidIds: string[]) => {
    const r = await createHelperOffer(rose, { kidIds, deed: { other: SECRET_DEED }, when: { day: tomorrow, part: "any" }, where: PLACE });
    if (!r.ok) throw new Error(`fixture offer failed: ${JSON.stringify(r)}`);
    return r.offerId;
  };
  /** Wait until the fake push service got `n` requests in total (then a moment more, to catch any extra). */
  const settleHits = async (n: number) => {
    for (let i = 0; i < 60 && hits.length < n; i++) await new Promise((r) => setTimeout(r, 250));
    await new Promise((r) => setTimeout(r, 750));
  };
  const words = (h: Hit, s: TestSub) => open(h, s);
  const noSecretsIn = (text: string) => ![SECRET_DEED, PLACE, `Rose${tag}`, `Miafirst${tag}`, `Leofirst${tag}`, `Remind`].some((s) => text.includes(s));
  const miaName = mia.displayName;
  const leoName = leo.displayName;

  // ── 11. Parent says Yes in the browser → exactly one push, to the phone ticked for that child ───────────────────────
  hits.length = 0;
  const offer1 = await mkOffer([miaId]);
  await pA.goto(`${base}/parent`);
  await pA.locator('main:visible [name="pin"], main:visible [data-testid="deed-offers"]').first().waitFor({ timeout: 90_000 });
  if ((await pA.locator('main:visible [name="pin"]').count()) > 0) {
    await hydrated(pA);
    await pA.fill('main:visible [name="pin"]', PIN);
    await pA.click("main:visible button[type=submit]");
  }
  const row = pA.locator(`main:visible [data-testid="deed-offer"][data-id="${offer1}"]`);
  await row.waitFor({ timeout: 90_000 });
  await hydrated(pA);
  await row.locator('[data-testid="offer-yes"]').click();
  for (let i = 0; i < 120 && (await DeedOffer.findById(offer1).lean())?.status !== "approved"; i++) await new Promise((r) => setTimeout(r, 250));
  await settleHits(1);
  const yesM = hitsFor(phoneM);
  const yesMsg = yesM.length === 1 ? words(yesM[0]!, phoneM) : null;
  check("Yes in the browser: exactly ONE push in total, to phoneM (Mia's phone); not Leo's tablet, not family B", hits.length === 1 && yesM.length === 1 && hitsFor(tablet).length === 0 && hitsFor(bPhone).length === 0, `hits=${hits.length}`);
  check("approval push decrypts to the child's DISPLAY NAME only: 'Mia…, a new good deed is waiting for you! 🎄'", yesMsg?.body === `${miaName}, a new good deed is waiting for you! 🎄` && yesMsg.title === "Spirit of Santa");
  check("approval push: opens the child's page, tag = the child's topic, and nothing else in it (no deed, place, helper, first name)", !!yesMsg && yesMsg.url === `/kids/${miaId}` && yesMsg.tag === miaTopic && Object.keys(yesMsg).sort().join() === "body,tag,title,url" && noSecretsIn(JSON.stringify(yesMsg)));
  check("approval push headers: Topic = HMAC of the child (32 chars, not the id), TTL 12 h, VAPID verifies", yesM[0]?.headers.topic === miaTopic && /^[A-Za-z0-9_-]{32}$/.test(miaTopic) && !String(yesM[0]?.headers.topic).includes(miaId) && yesM[0]?.headers.ttl === "43200" && vapidOk(yesM[0]!));
  check("phone's last-notified date set after a delivery", !!(await PushDevice.findOne({ endpoint: phoneM.endpoint }).lean())?.lastSentAt);

  // ── 12. An offer for BOTH children (service call) → one push per (phone, child), each phone in its own language ─────
  hits.length = 0;
  const offer2 = await mkOffer([miaId, leoId]);
  const dec2 = await parentDecideOffer(A.parent, offer2, "yes");
  // parentDecideOffer no longer sends: it returns who to tell, and the caller sends (the server action in `after()`).
  const sentInside = hits.length;
  check("parentDecideOffer itself sends nothing; it returns approvedFor = this family + both children", sentInside === 0 && dec2.ok && dec2.approvedFor?.familyId === A.parent.familyId && [...(dec2.approvedFor?.kidIds ?? [])].sort().join() === [miaId, leoId].sort().join());
  if (dec2.ok && dec2.approvedFor) await notifyOfferApproved(dec2.approvedFor.familyId, dec2.approvedFor.kidIds);
  await settleHits(3);
  const m2 = hitsFor(phoneM).map((h) => words(h, phoneM));
  const t2 = hitsFor(tablet).map((h) => words(h, tablet));
  check("Yes for Mia + Leo: phoneM gets 2 (one per child), the tablet (Leo only) gets 1, family B none", dec2.ok && m2.length === 2 && t2.length === 1 && hitsFor(bPhone).length === 0 && hits.length === 3);
  check("…phoneM: one for each name", m2.map((m) => m.body).sort().join("|") === [`${leoName}, a new good deed is waiting for you! 🎄`, `${miaName}, a new good deed is waiting for you! 🎄`].sort().join("|"));
  check("…tablet in Spanish, Leo only, opens /es/kids/<Leo>", t2[0]?.body === `${leoName}, ¡una nueva buena acción te espera! 🎄` && t2[0]?.url === `/es/kids/${leoId}`);
  const decNo = await parentDecideOffer(A.parent, await mkOffer([miaId]), "no");
  await settleHits(0);
  check("No → no push at all (approvedFor null)", decNo.ok && decNo.approvedFor === null && hits.length === 3);
  // Offer 2 out of the way for the schedule below (only offer 1 is followed).
  await DeedOffer.collection.updateOne({ _id: new mongoose.Types.ObjectId(offer2) }, { $set: { status: "cancelled" } });

  // ── 13. The daily schedule (offer 1, Mia): every 2 days, at most 3, then the last day; never at night; once a day ────
  // Simulated clock: approved 2027-01-05 7 pm Central, last day Jan 19 (expires Jan 20 0:00). Winter = UTC-6.
  const at = (day: string, hh: number) => new Date(`${day}T${String(hh).padStart(2, "0")}:00:00-06:00`);
  await DeedOffer.collection.updateOne({ _id: new mongoose.Types.ObjectId(offer1) }, { $set: { decidedAt: at("2027-01-05", 19), expiresAt: at("2027-01-20", 0) } });
  const run = async (when: Date) => {
    hits.length = 0;
    const r = await runDeedReminders(when, { timeoutMs: 3000 });
    await settleHits(0);
    return { r, mine: hitsFor(phoneM).map((h) => words(h, phoneM)), all: hits.length };
  };
  const sched: string[] = [];
  const step = async (label: string, when: Date, want: "none" | "reminder" | "lastDay") => {
    const { r, mine, all } = await run(when);
    const body = want === "reminder" ? `${miaName}, don't forget your good deed! 🎄` : `${miaName}, today is the last day for your good deed! 🎄`;
    const ok = want === "none" ? all === 0 : all === 1 && mine.length === 1 && mine[0]!.body === body && mine[0]!.url === `/kids/${miaId}`;
    sched.push(`${label}:${ok ? "ok" : `BAD(${JSON.stringify(r)} hits=${all})`}`);
    return ok;
  };
  const okSched = [
    await step("Jan 6 (1 day)", at("2027-01-06", 16), "none"),
    await step("Jan 7 (2 days)", at("2027-01-07", 16), "reminder"),
    await step("Jan 7 again", at("2027-01-07", 18), "none"),
    await step("Jan 8", at("2027-01-08", 16), "none"),
    await step("Jan 9", at("2027-01-09", 16), "reminder"),
    await step("Jan 11", at("2027-01-11", 16), "reminder"),
    await step("Jan 13 (max 3 reached)", at("2027-01-13", 16), "none"),
    await step("Jan 17", at("2027-01-17", 16), "none"),
    await step("Jan 19 (last day)", at("2027-01-19", 16), "lastDay"),
    await step("Jan 19 again", at("2027-01-19", 18), "none"),
    await step("Jan 20 (expired)", at("2027-01-20", 16), "none"),
  ].every(Boolean);
  check("schedule: +2, +4, +6 days (max 3), the last day once, never twice a day, nothing after it expires", okSched, sched.join(" "));
  const o1 = await DeedOffer.findById(offer1).lean();
  check("offer's reminder fields: remindersSent 3, lastReminderAt Jan 11, expiryReminderAt Jan 19", o1?.remindersSent === 3 && o1.lastReminderAt?.getTime() === at("2027-01-11", 16).getTime() && o1.expiryReminderAt?.getTime() === at("2027-01-19", 16).getTime());
  // Night: same offer reset to "due", run at 3 am → refused, nothing claimed.
  await DeedOffer.collection.updateOne({ _id: new mongoose.Types.ObjectId(offer1) }, { $unset: { remindersSent: "", lastReminderAt: "", expiryReminderAt: "" } });
  const night = await run(at("2027-01-08", 3));
  const evening = await run(at("2027-01-08", 20));
  check("night (3 am) and 8 pm Central: the job refuses ('night'), sends nothing, claims nothing", night.r.status === "night" && evening.r.status === "night" && night.all + evening.all === 0 && (await DeedOffer.findById(offer1).lean())?.remindersSent == null);
  // Two runs at the same moment (a retry overlapping the cron): the compare-and-set lets only one send.
  hits.length = 0;
  const [ra, rb] = await Promise.all([runDeedReminders(at("2027-01-08", 16), { timeoutMs: 3000 }), runDeedReminders(at("2027-01-08", 16), { timeoutMs: 3000 })]);
  await settleHits(1);
  const claimed = (ra.status === "ran" ? ra.claimed : 0) + (rb.status === "ran" ? rb.claimed : 0);
  check("two overlapping runs: ONE claim, ONE push", claimed === 1 && hits.length === 1 && hitsFor(phoneM).length === 1, `claimed=${claimed} hits=${hits.length}`);
  // The time budget: out of time before the first page → `incomplete`, nothing claimed or sent (tomorrow carries on).
  hits.length = 0;
  const outOfTime = await runDeedReminders(at("2027-01-10", 16), { budgetMs: -1, timeoutMs: 3000 });
  await settleHits(0);
  check("time budget used up: incomplete, nothing claimed, nothing sent, the offer untouched", outOfTime.status === "ran" && outOfTime.incomplete && outOfTime.claimed === 0 && hits.length === 0 && (await DeedOffer.findById(offer1).lean())?.remindersSent === 1, JSON.stringify(outOfTime));
  // Paging: one family per page still finds Mia's due reminder (the job walks the families WITH phones).
  const paged = await runDeedReminders(at("2027-01-10", 16), { familiesPerPage: 1, timeoutMs: 3000 });
  await settleHits(1);
  check("one family per page: Mia's reminder still found, claimed and sent once, run complete", paged.status === "ran" && !paged.incomplete && paged.claimed === 1 && paged.families >= 2 && hitsFor(phoneM).length === 1, JSON.stringify(paged));
  // A child with no phone: the due offer is NOT claimed (a phone turned on later still gets the next reminder).
  const offerB = await createHelperOffer(rose, { kidIds: [leoId], deed: { other: SECRET_DEED }, when: { day: tomorrow, part: "any" }, where: PLACE });
  await PushDevice.collection.updateMany({ familyId: A.fam._id }, { $set: { kidIds: [mia._id] } });
  if (offerB.ok) {
    await DeedOffer.collection.updateOne({ _id: new mongoose.Types.ObjectId(offerB.offerId) }, { $set: { status: "approved", decidedAt: at("2027-01-05", 19), expiresAt: at("2027-01-20", 0) } });
    await run(at("2027-01-12", 16));
    check("an offer whose child has no phone is left unclaimed", (await DeedOffer.findById(offerB.offerId).lean())?.remindersSent == null);
    await DeedOffer.collection.updateOne({ _id: new mongoose.Types.ObjectId(offerB.offerId) }, { $set: { status: "cancelled" } });
  } else check("fixture offer B", false);
  await PushDevice.collection.updateOne({ endpoint: phoneM.endpoint }, { $set: { kidIds: [mia._id, leo._id] } });
  await PushDevice.collection.updateOne({ endpoint: tablet.endpoint }, { $set: { kidIds: [leo._id] } });

  // ── 14. 410 Gone deletes the phone at once; other failures only after 5 different days without a success ─────────
  hits.length = 0;
  answer.set(tablet.path, 410);
  const tabletRow = await PushDevice.findOne({ endpoint: tablet.endpoint }).lean();
  const dec14 = await parentDecideOffer(A.parent, await mkOffer([leoId]), "yes");
  if (dec14.ok && dec14.approvedFor) await notifyOfferApproved(dec14.approvedFor.familyId, dec14.approvedFor.kidIds);
  await settleHits(2);
  check("410 from the push service: the tablet row is deleted (audit by system, reason gone); phoneM still got Leo's", !(await PushDevice.exists({ endpoint: tablet.endpoint })) && (await AuditLog.countDocuments({ action: "push_device.remove", targetId: String(tabletRow!._id), "details.by": "system", "details.reason": "gone" } as never)) === 1 && hitsFor(phoneM).length === 1);
  const mRow = await PushDevice.findOne({ endpoint: phoneM.endpoint }).lean();
  /** One reminder to Mia's phone at `when`, the push service answering `status`. */
  const sendAt = async (status: number, when: Date) => {
    answer.set(phoneM.path, status);
    return notifyKids(A.parent.familyId, [miaId], "reminder", { now: when, timeoutMs: 3000 });
  };
  const mState = async () => PushDevice.findOne({ endpoint: phoneM.endpoint }).select("failCount lastFailDay").lean();
  // Day 1 twice (10 am, 3 pm Central): a 500 then a 503 the same day count ONCE.
  await sendAt(500, at("2027-02-01", 10));
  await sendAt(503, at("2027-02-01", 15));
  const d1 = await mState();
  check("500 + 503 on the same Central day: counted once (failCount 1, lastFailDay 2027-02-01)", d1?.failCount === 1 && d1.lastFailDay === "2027-02-01", JSON.stringify(d1));
  // 401 / 403 = OUR keys are wrong: never counted, never deleted (5 different days of them).
  const cfgCounts: Awaited<ReturnType<typeof sendAt>>[] = [];
  for (const [i, st] of [401, 403, 401, 403, 401].entries()) cfgCounts.push(await sendAt(st, at(`2027-02-0${2 + i}`, 16)));
  const afterCfg = await mState();
  check("401/403 on 5 different days: not counted, phone kept, reported as config", afterCfg?.failCount === 1 && cfgCounts.every((c) => c?.config === 1 && c.failed === 0 && c.removed === 0));
  // 429 / 500 on days 2–4 of failures → 4, still there; then a SUCCESS resets.
  await sendAt(429, at("2027-02-10", 16));
  await sendAt(500, at("2027-02-12", 16));
  await sendAt(502, at("2027-02-14", 16));
  const f4 = await mState();
  check("failures on 4 different days (429 counts like a 5xx): failCount 4, phone kept", f4?.failCount === 4 && (await PushDevice.exists({ endpoint: phoneM.endpoint })) !== null);
  await sendAt(201, at("2027-02-16", 16));
  const reset = await mState();
  check("a success resets the count (failCount 0, lastFailDay cleared)", reset?.failCount === 0 && reset.lastFailDay === undefined, JSON.stringify(reset));
  for (const day of ["2027-02-18", "2027-02-20", "2027-02-22", "2027-02-24"]) await sendAt(500, at(day, 16));
  const again4 = await mState();
  await sendAt(500, at("2027-02-24", 18)); // same day as the 4th: still 4
  const sameDay = await mState();
  await sendAt(500, at("2027-02-26", 16)); // 5th different day → deleted
  check("after the reset: 4 days → 4 (a second failure that day changes nothing), the 5th different day deletes it (audit reason failures)", again4?.failCount === 4 && sameDay?.failCount === 4 && !(await PushDevice.exists({ endpoint: phoneM.endpoint })) && (await AuditLog.countDocuments({ action: "push_device.remove", targetId: String(mRow!._id), "details.reason": "failures" } as never)) === 1);

  // ── 15. The cron route: only Vercel Cron's secret gets in ────────────────────────────────────────────────────────────
  check("cron: no Authorization → 401", (await fetch(`${base}/api/cron/reminders`)).status === 401);
  check("cron: wrong secret → 401", (await fetch(`${base}/api/cron/reminders`, { headers: { authorization: "Bearer not-the-secret-not-the-secret" } })).status === 401);
  const secret = process.env.CRON_SECRET;
  if (secret && secret.length >= 16) {
    const res = await fetch(`${base}/api/cron/reminders`, { headers: { authorization: `Bearer ${secret}` } });
    const body = (await res.json()) as { status?: string };
    check("cron: the right secret → 200 with counts only ('ran' by day / 'night' outside 9 am – 8 pm Central)", res.status === 200 && (body.status === "ran" || body.status === "night") && !JSON.stringify(body).includes(tag), JSON.stringify(body));
  } else console.log("(CRON_SECRET not set in apps/family/.env.local: the authorized cron call was skipped)");

  // ══ R3: data download + deletion ═════════════════════════════════════════════════════════════════════════════════════
  const phoneX = testSub("phoneX");
  const phoneY = testSub("phoneY");
  const bPhone2 = testSub("bphone2");
  answer.clear();
  const sx = await savePushDevice(A.parent, { endpoint: phoneX.endpoint, keys: { p256dh: phoneX.p256dh, auth: phoneX.auth }, kidIds: [miaId, leoId], ...kinds });
  const sy = await savePushDevice(A.parent, { endpoint: phoneY.endpoint, keys: { p256dh: phoneY.p256dh, auth: phoneY.auth }, kidIds: [leoId], kind: "iphone", locale: "es" });
  // A phone moved to ANOTHER family (family B's phone, now signed in to family A): a NEW row (new id, new date), the
  // old row deleted with a system audit row; family B keeps nothing.
  const bOld = await PushDevice.findOne({ endpoint: bPhone.endpoint }).lean();
  await new Promise((r) => setTimeout(r, 20)); // so "a new date" is visible
  const moved = await savePushDevice(A.parent, { endpoint: bPhone.endpoint, keys: { p256dh: bPhone.p256dh, auth: bPhone.auth }, kidIds: [miaId], ...kinds });
  const bNew = await PushDevice.findOne({ endpoint: bPhone.endpoint }).lean();
  check("phone moved from family B to A: new row id + newer createdAt, family A, old row gone (audit reason moved)", moved.ok && !!bOld && !!bNew && String(bNew._id) !== String(bOld._id) && String(bNew.familyId) === A.parent.familyId && bNew.createdAt.getTime() > bOld.createdAt.getTime() && !(await PushDevice.exists({ _id: bOld._id })) && (await AuditLog.countDocuments({ action: "push_device.remove", targetId: String(bOld._id), "details.reason": "moved" } as never)) === 1);
  await PushDevice.collection.deleteOne({ endpoint: bPhone.endpoint }); // back to 2 phones in family A for the checks below
  await PushDevice.collection.deleteMany({ familyId: B.fam._id });
  const sb = await savePushDevice(B.parent, { endpoint: bPhone2.endpoint, keys: { p256dh: bPhone2.p256dh, auth: bPhone2.auth }, kidIds: [bkidId], ...kinds });
  check("R3 fixture phones saved", sx.ok && sy.ok && sb.ok);
  // ── 16. Data download: lists the phones (kind, language, children, dates), never the push address or the keys ─────
  const exp = await familyDataExport(A.parent, "en");
  const expText = JSON.stringify(exp);
  const phonesOut = exp?.reminderPhones ?? [];
  check("data download lists both phones: kind, language, children's first names, dates", phonesOut.length === 2 && phonesOut.some((d) => d.kind === "android" && d.language === "en" && d.children.sort().join() === [`Leofirst${tag}`, `Miafirst${tag}`].sort().join() && !!d.addedAt) && phonesOut.some((d) => d.kind === "iphone" && d.language === "es" && d.children.join() === `Leofirst${tag}`));
  check("data download never holds a push address or a key", !expText.includes("/push/phone") && !expText.includes(phoneX.p256dh) && !expText.includes(phoneX.auth) && !expText.includes(phoneY.p256dh));
  await pA.goto(`${base}/parent/our-data`);
  await pA.locator('main:visible [name="pin"], main:visible [data-testid="phones-data"]').first().waitFor({ timeout: 90_000 });
  if ((await pA.locator('main:visible [name="pin"]').count()) > 0) {
    await hydrated(pA);
    await pA.fill('main:visible [name="pin"]', PIN);
    await pA.click("main:visible button[type=submit]");
  }
  await pA.locator('main:visible [data-testid="phones-data"]').waitFor({ timeout: 90_000 });
  const phonesCard = await pA.locator('main:visible [data-testid="phones-data"]').innerText();
  check("'Our data' page: '2 phones with reminders', each with its children, no address/keys", phonesCard.includes("2 phones with reminders") && phonesCard.includes("Android phone or tablet") && phonesCard.includes("iPhone") && phonesCard.includes(`Miafirst${tag}`) && !phonesCard.includes("127.0.0.1"));
  // ── 17. Deleting a child: off every phone; a phone left reminding nobody is deleted. Deleting a family: all phones ──
  const yRow = await PushDevice.findOne({ endpoint: phoneY.endpoint }).lean();
  const erasedLeo = await eraseKid(A.parent, leoId);
  const xAfter = await PushDevice.findOne({ endpoint: phoneX.endpoint }).lean();
  check("delete Leo: phoneX now reminds Mia only; phoneY (Leo only) is deleted", erasedLeo.ok && xAfter?.kidIds.map(String).join() === miaId && !(await PushDevice.exists({ endpoint: phoneY.endpoint })) && !!yRow);
  check("…the child's deletion audit row counts phones (numbers only)", (await AuditLog.countDocuments({ action: "kid.delete", targetId: leoId, "details.phonesChanged": 2, "details.phonesDeleted": 1 } as never)) === 1);
  const erasedB = await eraseFamily(B.parent, { mode: "now" });
  check("delete family B (now): its phone is deleted too", erasedB.ok && (await PushDevice.countDocuments({ familyId: B.fam._id })) === 0);

  check("no page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
} finally {
  for (const c of ctxs) await c.close().catch(() => undefined);
  await browser.close();
  fake.close();
  const fams = [A.fam._id, B.fam._id];
  const devIds = (await PushDevice.collection.find({ familyId: { $in: fams } }, { projection: { _id: 1 } }).toArray()).map((d) => d._id);
  const offerIds = (await DeedOffer.collection.find({ familyId: { $in: fams } }, { projection: { _id: 1 } }).toArray()).map((d) => d._id);
  // Phones removed by the job (410 / failures) are gone from PushDevice: their audit rows carry this run's device ids.
  const removedIds = (await AuditLog.collection.find({ action: "push_device.remove", "details.by": "system", targetType: "push_device", createdAt: { $gte: startedAt } }).toArray()).map((a) => a.targetId);
  await AuditLog.collection.deleteMany({ $or: [{ targetId: { $in: [...devIds, ...offerIds, ...removedIds] } }, { actorUserId: { $in: [A.user._id, B.user._id] } }] } as never);
  await DeedOffer.collection.deleteMany({ familyId: { $in: fams } });
  await FamilyHelper.collection.deleteMany({ familyId: { $in: fams } });
  await PushDevice.collection.deleteMany({ familyId: { $in: fams } });
  await RateLimit.collection.deleteMany({ key: { $in: [`push-test:${A.parent.familyId}`, `push-test:${B.parent.familyId}`] } } as never);
  await Lock.collection.deleteMany({ _id: { $in: fams.map((f) => `push-devices:${String(f)}`) } } as never);
  await Kid.collection.deleteMany({ familyId: { $in: fams } });
  await Family.collection.deleteMany({ _id: { $in: fams } });
  await User.collection.deleteMany({ _id: { $in: [A.user._id, B.user._id] } });
  await mongoose.disconnect();
}
process.exit(report());
