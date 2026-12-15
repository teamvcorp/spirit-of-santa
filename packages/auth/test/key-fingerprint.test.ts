// Address key check (owner 2026-12-15): family and admin each turn their ADDRESS_ENCRYPTION_KEY into a short ONE-WAY
// code so the two Vercel projects can be compared without anyone seeing the key. These tests pin the properties that
// make that safe and useful: same key → same code, different key → different code, the code is not the key, and a
// broken key is an error (never a code that could "match" by accident).
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

const { sealKeyFingerprint } = await import("../src/sealed.ts");

const withKey = <T>(value: string | undefined, run: () => T): T => {
  const before = process.env.ADDRESS_ENCRYPTION_KEY;
  if (value === undefined) delete process.env.ADDRESS_ENCRYPTION_KEY;
  else process.env.ADDRESS_ENCRYPTION_KEY = value;
  try {
    return run();
  } finally {
    if (before === undefined) delete process.env.ADDRESS_ENCRYPTION_KEY;
    else process.env.ADDRESS_ENCRYPTION_KEY = before;
  }
};

test("key code: 8 hex characters, the same for the same key (two apps agree)", () => {
  const key = randomBytes(32).toString("base64url");
  const a = withKey(key, () => sealKeyFingerprint("ADDRESS_ENCRYPTION_KEY"));
  const b = withKey(key, () => sealKeyFingerprint("ADDRESS_ENCRYPTION_KEY"));
  assert.match(a, /^[0-9a-f]{8}$/);
  assert.equal(a, b);
});

test("key code: a different key gives a different code, and the code never contains the key", () => {
  const k1 = randomBytes(32);
  const k2 = randomBytes(32);
  const a = withKey(k1.toString("base64url"), () => sealKeyFingerprint("ADDRESS_ENCRYPTION_KEY"));
  const b = withKey(k2.toString("base64url"), () => sealKeyFingerprint("ADDRESS_ENCRYPTION_KEY"));
  assert.notEqual(a, b);
  assert.ok(!k1.toString("hex").includes(a), "the code is an HMAC, not a slice of the key");
});

test("key code: separate per key name (the MFA key's code can't be mistaken for the address key's)", () => {
  const key = randomBytes(32).toString("base64url");
  const before = process.env.MFA_ENCRYPTION_KEY;
  process.env.MFA_ENCRYPTION_KEY = key;
  try {
    const addr = withKey(key, () => sealKeyFingerprint("ADDRESS_ENCRYPTION_KEY"));
    assert.notEqual(addr, sealKeyFingerprint("MFA_ENCRYPTION_KEY"));
  } finally {
    if (before === undefined) delete process.env.MFA_ENCRYPTION_KEY;
    else process.env.MFA_ENCRYPTION_KEY = before;
  }
});

test("key code: a missing or malformed key throws (a configuration error, never a code)", () => {
  assert.throws(() => withKey(undefined, () => sealKeyFingerprint("ADDRESS_ENCRYPTION_KEY")), /not set/);
  assert.throws(() => withKey(randomBytes(16).toString("base64url"), () => sealKeyFingerprint("ADDRESS_ENCRYPTION_KEY")), /32 bytes/);
});
