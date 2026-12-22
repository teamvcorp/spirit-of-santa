/**
 * The PHONE's side of RFC 8291 (decrypt), for TESTS ONLY: the unit tests' round trip and the E2E fake push receiver
 * (scripts/e2e/browser-deed-reminders.ts). The apps never import this; real decryption happens inside the browser.
 * Written independently of encrypt.ts's flow (it parses the header the way a receiver must), sharing only the RFC's
 * key schedule, so a wrong header/padding on the sending side fails here.
 */
import { createDecipheriv, createECDH, randomBytes } from "node:crypto";
import { deriveKeys, isUncompressedP256 } from "./encrypt.ts";

/** A fake browser subscription key pair: what `pushManager.subscribe()` makes inside a real browser. */
export function makeTestSubscriptionKeys(): { p256dh: Buffer; auth: Buffer; privateKey: Buffer } {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return { p256dh: ecdh.getPublicKey(), auth: randomBytes(16), privateKey: ecdh.getPrivateKey() };
}

/** Decrypt one aes128gcm push body with the subscription's private key + auth secret. Throws on anything invalid. */
export function decryptPayload(body: Buffer, ua: { privateKey: Buffer; auth: Buffer }): Buffer {
  if (body.length < 86 + 17) throw new Error("too short");
  const salt = body.subarray(0, 16);
  const rs = body.readUInt32BE(16);
  const idlen = body.readUInt8(20);
  if (rs < 18) throw new Error("record size < 18");
  if (idlen !== 65) throw new Error("keyid must be the 65-byte server public key");
  const asPublic = body.subarray(21, 21 + idlen);
  if (!isUncompressedP256(asPublic)) throw new Error("keyid not uncompressed P-256");
  const record = body.subarray(21 + idlen);
  if (record.length > rs) throw new Error("more than one record");
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(ua.privateKey);
  const uaPublic = ecdh.getPublicKey();
  const { cek, nonce } = deriveKeys(ecdh.computeSecret(asPublic), ua.auth, uaPublic, asPublic, salt);
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(record.subarray(record.length - 16));
  const padded = Buffer.concat([decipher.update(record.subarray(0, record.length - 16)), decipher.final()]);
  // The delimiter is the last NON-ZERO byte; for the only (last) record it MUST be 0x02 (RFC 8188 §2, RFC 8291 §4).
  let i = padded.length - 1;
  while (i >= 0 && padded[i] === 0) i -= 1;
  if (i < 0 || padded[i] !== 2) throw new Error("bad padding delimiter");
  return padded.subarray(0, i);
}
