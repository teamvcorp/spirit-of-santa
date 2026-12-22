// Web Push crypto + safety tests (no network except a local 127.0.0.1 server). Specs: docs/vendor/web-push.md.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { verify } from "node:crypto";
import { deriveKeys, encryptPayload, PushKeyError } from "../src/encrypt.ts";
import { decryptPayload, makeTestSubscriptionKeys } from "../src/receiver.ts";
import { fakePushOrigin, isAllowedPushHost, pushEndpointProblem } from "../src/hosts.ts";
import { generateVapidKeys, vapidAuthorization, vapidFromEnv, vapidJwt, vapidPublicKeyObject, VAPID_TOKEN_SECONDS } from "../src/vapid.ts";
import { sendPush } from "../src/send.ts";

const b = (s: string) => Buffer.from(s.replace(/\s+/g, ""), "base64url");

// RFC 8291 Appendix A (copied in docs/vendor/web-push.md §3).
const A = {
  plaintext: "V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24",
  asPublic: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  uaPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  ecdh: "kyrL1jIIOHEzg3sM2ZWRHDRB62YACZhhSlknJ672kSs",
  prkKey: "Snr3JMxaHVDXHWJn5wdC52WjpCtd2EIEGBykDcZW32k",
  keyInfo: "V2ViUHVzaDogaW5mbwAEJXGyvs3942BVGq8e0PTNNmwRzr5VX4m8t7GGpTM5FzFo7OLr4BhZe9MEebhuPI-OztV3ylkYfpJGmQ22ggCLDgT-M_SrDepxkU21WCP3O1SUj0EwbZIHMtu5pZpTKGSCIA5Zent7wmC6HCJ5mFgJkuk5cwAvMBKiiujwa7t45ewP",
  ikm: "S4lYMb_L0FxCeq0WhDx813KgSYqU26kOyzWUdsXYyrg",
  prk: "09_eUZGrsvxChDCGRCdkLiDXrReGOEVeSCdCcPBSJSc",
  cek: "oIhVW04MRdy2XN9CiKLxTg",
  nonce: "4h_95klXJ5E_qnoN",
  body: "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

test("RFC 8291 Appendix A: every intermediate value matches", () => {
  const k = deriveKeys(b(A.ecdh), b(A.auth), b(A.uaPublic), b(A.asPublic), b(A.salt));
  assert.equal(k.prkKey.toString("base64url"), A.prkKey);
  assert.equal(k.keyInfo.toString("base64url"), A.keyInfo);
  assert.equal(k.ikm.toString("base64url"), A.ikm);
  assert.equal(k.prk.toString("base64url"), A.prk);
  assert.equal(k.cek.toString("base64url"), A.cek);
  assert.equal(k.nonce.toString("base64url"), A.nonce);
});

test("RFC 8291 Appendix A: our encryption produces the exact example body (header + ciphertext)", () => {
  const out = encryptPayload(b(A.plaintext), { p256dh: b(A.uaPublic), auth: b(A.auth) }, { asPrivate: b(A.asPrivate), salt: b(A.salt) });
  assert.equal(out.toString("base64url"), A.body);
  assert.equal(out.length, 86 + b(A.plaintext).length + 1 + 16);
});

test("RFC 8291 Appendix A: the test receiver decrypts the RFC's body with the user agent's private key", () => {
  const plain = decryptPayload(b(A.body), { privateKey: b(A.uaPrivate), auth: b(A.auth) });
  assert.equal(plain.toString("utf8"), "When I grow up, I want to be a watermelon");
});

test("round trip: encrypt for a fresh subscription, the receiver side decrypts; fresh salt + key every time", () => {
  const sub = makeTestSubscriptionKeys();
  const msg = Buffer.from(JSON.stringify({ title: "Spirit of Santa", body: "Mia, a new good deed is waiting for you! 🎄", url: "/kids/abc" }));
  const one = encryptPayload(msg, sub);
  const two = encryptPayload(msg, sub);
  assert.deepEqual(decryptPayload(one, sub), msg);
  assert.deepEqual(decryptPayload(two, sub), msg);
  assert.notDeepEqual(one.subarray(0, 16), two.subarray(0, 16), "salt is random per message");
  assert.notDeepEqual(one.subarray(21, 86), two.subarray(21, 86), "server ECDH key is new per message");
  assert.equal(one.readUInt32BE(16), 4096);
  assert.equal(one[20], 65);
  // Tampering with any ciphertext byte breaks the GCM tag.
  const bad = Buffer.from(one);
  bad[bad.length - 20]! ^= 1;
  assert.throws(() => decryptPayload(bad, sub));
  // Another subscription's keys can't read it.
  assert.throws(() => decryptPayload(one, makeTestSubscriptionKeys()));
});

test("broken subscription keys are refused (RFC 8291 §7: the key must be on P-256)", () => {
  const sub = makeTestSubscriptionKeys();
  const offCurve = Buffer.from(sub.p256dh);
  offCurve[64]! ^= 1; // y no longer matches x
  assert.throws(() => encryptPayload(Buffer.from("x"), { p256dh: offCurve, auth: sub.auth }), PushKeyError);
  assert.throws(() => encryptPayload(Buffer.from("x"), { p256dh: sub.p256dh.subarray(1), auth: sub.auth }), PushKeyError);
  assert.throws(() => encryptPayload(Buffer.from("x"), { p256dh: sub.p256dh, auth: sub.auth.subarray(1) }), PushKeyError);
  assert.throws(() => encryptPayload(Buffer.alloc(3994), sub), RangeError);
});

const envFor = (k: { publicKey: string; privateKey: string }, subject = "mailto:help@example.org") => ({ VAPID_PUBLIC_KEY: k.publicKey, VAPID_PRIVATE_KEY: k.privateKey, VAPID_SUBJECT: subject });

test("VAPID JWT: ES256 signature verifies with the public key; carries aud, exp (≤ 24 h) and sub", () => {
  const pair = generateVapidKeys();
  const cfg = vapidFromEnv(envFor(pair));
  assert.ok(cfg.ok);
  if (!cfg.ok) return;
  const now = 1_800_000_000;
  const jwt = vapidJwt("https://web.push.apple.com", cfg.keys, now);
  const [h, c, s] = jwt.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(h!, "base64url").toString()), { typ: "JWT", alg: "ES256" });
  const claims = JSON.parse(Buffer.from(c!, "base64url").toString()) as { aud: string; exp: number; sub: string };
  assert.equal(claims.aud, "https://web.push.apple.com");
  assert.equal(claims.sub, "mailto:help@example.org");
  assert.equal(claims.exp, now + VAPID_TOKEN_SECONDS);
  assert.ok(claims.exp - now <= 24 * 3600);
  const sig = Buffer.from(s!, "base64url");
  assert.equal(sig.length, 64, "raw r||s (JWS), not DER");
  assert.ok(verify("sha256", Buffer.from(`${h}.${c}`), { key: vapidPublicKeyObject(pair.publicKey), dsaEncoding: "ieee-p1363" }, sig));
  // Another key pair's public key does NOT verify it.
  assert.ok(!verify("sha256", Buffer.from(`${h}.${c}`), { key: vapidPublicKeyObject(generateVapidKeys().publicKey), dsaEncoding: "ieee-p1363" }, sig));
});

test("VAPID Authorization header: vapid t=<jwt>, k=<public key>; aud = the endpoint's origin; reused ≥ 1 h, renewed by 12 h", () => {
  const pair = generateVapidKeys();
  const cfg = vapidFromEnv(envFor(pair));
  assert.ok(cfg.ok);
  if (!cfg.ok) return;
  const t0 = 1_900_000_000_000;
  const h1 = vapidAuthorization("https://fcm.googleapis.com/fcm/send/abc?x=1", cfg.keys, t0);
  const m = /^vapid t=([^,]+), k=(.+)$/.exec(h1);
  assert.ok(m);
  assert.equal(m![2], pair.publicKey);
  const claims = JSON.parse(Buffer.from(m![1]!.split(".")[1]!, "base64url").toString()) as { aud: string };
  assert.equal(claims.aud, "https://fcm.googleapis.com");
  assert.equal(vapidAuthorization("https://fcm.googleapis.com/fcm/send/other", cfg.keys, t0 + 3_600_000), h1, "same token within the hour (Apple rule)");
  assert.notEqual(vapidAuthorization("https://fcm.googleapis.com/fcm/send/abc", cfg.keys, t0 + 11 * 3_600_000 + 1000), h1, "renewed before it expires");
});

test("VAPID env: missing → hidden; malformed / mismatched pair / bad subject → invalid", () => {
  const pair = generateVapidKeys();
  assert.deepEqual(vapidFromEnv({}), { ok: false, reason: "missing" });
  assert.deepEqual(vapidFromEnv({ ...envFor(pair), VAPID_SUBJECT: "" }), { ok: false, reason: "missing" });
  assert.deepEqual(vapidFromEnv(envFor(pair, "help@example.org")), { ok: false, reason: "invalid" });
  assert.deepEqual(vapidFromEnv({ ...envFor(pair), VAPID_PRIVATE_KEY: generateVapidKeys().privateKey }), { ok: false, reason: "invalid" });
  assert.deepEqual(vapidFromEnv({ ...envFor(pair), VAPID_PUBLIC_KEY: pair.publicKey.slice(2) }), { ok: false, reason: "invalid" });
  assert.deepEqual(vapidFromEnv({ ...envFor(pair), VAPID_PRIVATE_KEY: `${pair.privateKey}==` }), { ok: false, reason: "invalid" });
  assert.equal(vapidFromEnv(envFor(pair, "https://example.org/contact")).ok, true);
});

test("push host allow-list: exact or dot-suffix only, https, default port, no credentials", () => {
  const dev = { NODE_ENV: "development" };
  for (const ok of [
    "https://web.push.apple.com/QGuQyavXutnMH",
    "https://fcm.googleapis.com/fcm/send/dAbC:APA91b",
    "https://updates.push.services.mozilla.com/wpush/v2/gAAAA",
    "https://wns2-bl2p.notify.windows.com/w/?token=BQYAAA",
    "https://WEB.PUSH.APPLE.COM/x",
  ]) assert.equal(pushEndpointProblem(ok, dev), null, ok);
  const refused: [string, string][] = [
    ["http://fcm.googleapis.com/fcm/send/x", "notHttps"],
    ["https://push.apple.com.evil.example/x", "host"],
    ["https://evil.example/?u=web.push.apple.com", "host"],
    ["https://evilpush.apple.com/x", "host"], // ends with "push.apple.com" but not ".push.apple.com"
    ["https://push.apple.com/x", "host"], // the bare parent domain itself is not a push host
    ["https://fcm.googleapis.com.evil.example/x", "host"],
    ["https://xfcm.googleapis.com/x", "host"],
    ["https://web.push.apple.com./x", "host"], // trailing-dot host
    ["https://fcm.googleapis.com:8443/x", "host"],
    ["https://user:pw@fcm.googleapis.com/x", "invalid"],
    ["https://169.254.169.254/latest/meta-data", "host"],
    ["https://localhost/x", "host"],
    ["file:///etc/passwd", "notHttps"],
    ["not a url", "invalid"],
    [`https://fcm.googleapis.com/${"a".repeat(1100)}`, "invalid"],
  ];
  for (const [url, why] of refused) assert.equal(pushEndpointProblem(url, dev), why, url);
  assert.equal(pushEndpointProblem(42, dev), "invalid");
  assert.equal(isAllowedPushHost("notify.windows.com"), false);
  assert.equal(isAllowedPushHost("db5p.notify.windows.com"), true);
});

test("the E2E fake receiver host is allowed ONLY in development with the flag; production and Vercel refuse it", () => {
  const origin = "http://127.0.0.1:4555";
  const url = `${origin}/push/abc`;
  assert.equal(fakePushOrigin({ NODE_ENV: "development", SOS_FAKE_PUSH_ORIGIN: origin }), origin);
  assert.equal(pushEndpointProblem(url, { NODE_ENV: "development", SOS_FAKE_PUSH_ORIGIN: origin }), null);
  assert.equal(pushEndpointProblem(url, { NODE_ENV: "production", SOS_FAKE_PUSH_ORIGIN: origin }), "notHttps", "production refuses");
  assert.equal(pushEndpointProblem(url, { NODE_ENV: "development", VERCEL: "1", SOS_FAKE_PUSH_ORIGIN: origin }), "notHttps", "Vercel refuses");
  assert.equal(pushEndpointProblem(url, { NODE_ENV: "development" }), "notHttps", "no flag");
  assert.equal(pushEndpointProblem("http://127.0.0.1:4556/push/abc", { NODE_ENV: "development", SOS_FAKE_PUSH_ORIGIN: origin }), "notHttps", "another port");
  assert.equal(fakePushOrigin({ NODE_ENV: "development", SOS_FAKE_PUSH_ORIGIN: "http://10.0.0.5:4555" }), null, "only loopback");
  assert.equal(fakePushOrigin({ NODE_ENV: "development", SOS_FAKE_PUSH_ORIGIN: "http://127.0.0.1" }), null, "port required");
});

/** A tiny local push service: records each request, answers with `status` (or never, for the timeout test). */
async function fakeService(answer: (req: IncomingMessage) => number | "hang" | { redirect: string }) {
  const hits: { path: string; headers: IncomingMessage["headers"]; body: Buffer }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      hits.push({ path: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) });
      const a = answer(req);
      if (a === "hang") return;
      if (typeof a === "object") {
        res.writeHead(302, { location: a.redirect }).end();
        return;
      }
      res.writeHead(a).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { origin: `http://127.0.0.1:${port}`, hits, close: () => new Promise<void>((r) => server.close(() => r())) };
}

test("sendPush: correct headers + a body the subscription can decrypt; 201 ok, 404/410 gone, 401/403/400 config, 429/5xx/3xx/timeout failed, production refuses", async () => {
  const pair = generateVapidKeys();
  const cfg = vapidFromEnv(envFor(pair));
  assert.ok(cfg.ok);
  if (!cfg.ok) return;
  const statusFor: Record<string, number | "hang" | { redirect: string }> = { "/ok": 201, "/gone": 410, "/nf": 404, "/err": 500, "/busy": 429, "/unauth": 401, "/forbidden": 403, "/bad": 400, "/hang": "hang" };
  const svc = await fakeService((req) => statusFor[req.url ?? ""] ?? 418);
  statusFor["/redir"] = { redirect: `${svc.origin}/elsewhere` };
  const saved = { origin: process.env.SOS_FAKE_PUSH_ORIGIN, env: process.env.NODE_ENV };
  process.env.SOS_FAKE_PUSH_ORIGIN = svc.origin;
  try {
    const sub = makeTestSubscriptionKeys();
    const target = (path: string) => ({ endpoint: `${svc.origin}${path}`, p256dh: sub.p256dh.toString("base64url"), auth: sub.auth.toString("base64url") });
    const msg = { title: "Spirit of Santa", body: "Mia, a new good deed is waiting for you! 🎄", url: "/kids/x" };
    const r = await sendPush(target("/ok"), msg, { ttlSeconds: 43200, topic: "d0123456789abcdef01234567" }, cfg.keys);
    assert.deepEqual(r, { ok: true, status: 201 });
    const hit = svc.hits[0]!;
    assert.equal(hit.headers.ttl, "43200");
    assert.equal(hit.headers.urgency, "normal");
    assert.equal(hit.headers.topic, "d0123456789abcdef01234567");
    assert.equal(hit.headers["content-encoding"], "aes128gcm");
    assert.match(String(hit.headers.authorization), /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/);
    assert.deepEqual(JSON.parse(decryptPayload(hit.body, sub).toString("utf8")), msg);
    assert.deepEqual(await sendPush(target("/gone"), msg, { ttlSeconds: 60 }, cfg.keys), { ok: false, kind: "gone", status: 410, reason: "gone" });
    assert.deepEqual(await sendPush(target("/nf"), msg, { ttlSeconds: 60 }, cfg.keys), { ok: false, kind: "gone", status: 404, reason: "gone" });
    assert.deepEqual(await sendPush(target("/err"), msg, { ttlSeconds: 60 }, cfg.keys), { ok: false, kind: "failed", status: 500, reason: "http" });
    assert.deepEqual(await sendPush(target("/busy"), msg, { ttlSeconds: 60 }, cfg.keys), { ok: false, kind: "failed", status: 429, reason: "busy" });
    // Our credentials / our request: every phone would fail the same way, so never held against the phone.
    assert.deepEqual(await sendPush(target("/unauth"), msg, { ttlSeconds: 60 }, cfg.keys), { ok: false, kind: "config", status: 401, reason: "auth" });
    assert.deepEqual(await sendPush(target("/forbidden"), msg, { ttlSeconds: 60 }, cfg.keys), { ok: false, kind: "config", status: 403, reason: "auth" });
    assert.deepEqual(await sendPush(target("/bad"), msg, { ttlSeconds: 60 }, cfg.keys), { ok: false, kind: "config", status: 400, reason: "request" });
    const before = svc.hits.length;
    assert.deepEqual(await sendPush(target("/redir"), msg, { ttlSeconds: 60 }, cfg.keys), { ok: false, kind: "failed", status: 302, reason: "redirect" });
    assert.equal(svc.hits.length, before + 1, "the redirect target was never requested");
    assert.deepEqual(await sendPush(target("/hang"), msg, { ttlSeconds: 60, timeoutMs: 300 }, cfg.keys), { ok: false, kind: "failed", reason: "timeout" });
    assert.deepEqual(await sendPush(target("/ok"), msg, { ttlSeconds: 60, topic: "has space" }, cfg.keys), { ok: false, kind: "config", reason: "topic" });
    assert.deepEqual(await sendPush({ ...target("/ok"), p256dh: "AAAA" }, msg, { ttlSeconds: 60 }, cfg.keys), { ok: false, kind: "failed", reason: "keys" });
    // Production: the fake host is refused BEFORE any request is made.
    const n = svc.hits.length;
    process.env.NODE_ENV = "production";
    assert.deepEqual(await sendPush(target("/ok"), msg, { ttlSeconds: 60 }, cfg.keys), { ok: false, kind: "config", reason: "endpoint" });
    assert.equal(svc.hits.length, n);
  } finally {
    if (saved.origin === undefined) delete process.env.SOS_FAKE_PUSH_ORIGIN;
    else process.env.SOS_FAKE_PUSH_ORIGIN = saved.origin;
    if (saved.env === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = saved.env;
    await svc.close();
  }
});
