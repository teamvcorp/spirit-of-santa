// Good-deed reminders: the lock-screen words, the "this phone" tag and "hidden without keys" (no database needed).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { deviceTag, notifyKids, pushMessage, pushPublicKey, savePushDevice } from "../src/push-devices.ts";

const KID = { id: "0123456789abcdef01234567", displayName: "Mia" };

test("lock-screen words name ONLY the child's display name (EN + ES), open the child's own page, one topic per child", async () => {
  for (const locale of ["en", "es"] as const) {
    for (const kind of ["approved", "reminder", "lastDay"] as const) {
      const m = await pushMessage(kind, locale, KID);
      assert.equal(m.title, "Spirit of Santa");
      assert.ok(m.body.startsWith("Mia, "), `${locale}/${kind}: ${m.body}`);
      assert.ok(!/\{|\}/.test(m.body), "every placeholder filled");
      assert.equal(m.url, `${locale === "es" ? "/es" : ""}/kids/${KID.id}`);
      assert.equal(m.tag, `d${KID.id}`);
      assert.ok(m.tag.length <= 32);
    }
  }
  assert.equal((await pushMessage("approved", "en", KID)).body, "Mia, a new good deed is waiting for you! 🎄");
  const t = await pushMessage("test", "es");
  assert.equal(t.url, "/es/parent/reminders");
  assert.ok(!t.body.includes("Mia"));
});

test("deviceTag = first 22 chars of base64url SHA-256 (the browser computes the same to mark 'This phone')", () => {
  const e = "https://fcm.googleapis.com/fcm/send/abc";
  assert.equal(deviceTag(e), createHash("sha256").update(e).digest("base64url").slice(0, 22));
  assert.notEqual(deviceTag(e), deviceTag(`${e}d`));
});

test("without VAPID keys the feature hides itself: no public key, nothing sent, saving refused quietly", async () => {
  const saved = { a: process.env.VAPID_PUBLIC_KEY, b: process.env.VAPID_PRIVATE_KEY, c: process.env.VAPID_SUBJECT };
  delete process.env.VAPID_PUBLIC_KEY;
  delete process.env.VAPID_PRIVATE_KEY;
  delete process.env.VAPID_SUBJECT;
  try {
    assert.equal(pushPublicKey(), null);
    assert.equal(await notifyKids("0123456789abcdef01234567", [KID.id], "approved"), null);
    assert.deepEqual(await savePushDevice({ id: "0123456789abcdef01234567", familyId: "0123456789abcdef01234567" }, {}), { ok: false, error: "off" });
  } finally {
    if (saved.a !== undefined) process.env.VAPID_PUBLIC_KEY = saved.a;
    if (saved.b !== undefined) process.env.VAPID_PRIVATE_KEY = saved.b;
    if (saved.c !== undefined) process.env.VAPID_SUBJECT = saved.c;
  }
});
