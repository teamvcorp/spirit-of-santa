/**
 * RFC 8291 message encryption for Web Push ("aes128gcm", RFC 8188 record format), with node:crypto only.
 * Step-by-step notes and the official test vector: docs/vendor/web-push.md §3–4.
 *
 * Teaching note: the push service (Apple, Google, Mozilla, Microsoft) carries our message to the phone but must not
 * be able to READ it. The phone gave us two things when it subscribed: its public key (`p256dh`) and a 16-byte
 * secret (`auth`). For every message we make a brand-new key pair, agree a shared secret with the phone's public key
 * (ECDH: only the phone, holding its private key, can compute the same secret), mix in `auth` and a random salt with
 * HKDF, and encrypt with AES-128-GCM. GCM also adds a 16-byte tag, so a changed message fails to decrypt.
 */
import { createCipheriv, createECDH, createHmac, randomBytes, type ECDH } from "node:crypto";

/** One record of this size holds any message we send (RFC 8291 §4: one record only). */
export const RECORD_SIZE = 4096;
/** 4096 − 86-byte header − 1 delimiter − 16 tag (RFC 8291 §4). */
export const MAX_PLAINTEXT = 3993;

const HEADER_LEN = 16 + 4 + 1 + 65;

/** The browser's half of a subscription, as raw bytes. */
export type UaKeys = { p256dh: Buffer; auth: Buffer };

export class PushKeyError extends Error {
  override name = "PushKeyError";
}

const hmac = (key: Buffer, data: Buffer) => createHmac("sha256", key).update(data).digest();

/** "Content-Encoding: aes128gcm" || 0x00 etc.: ASCII text plus ONE zero byte (RFC 8188 §2.2 note 2). */
const info = (text: string) => Buffer.concat([Buffer.from(text, "ascii"), Buffer.from([0])]);

/** A P-256 public key in uncompressed form: 65 bytes starting 0x04 (X9.62). */
export function isUncompressedP256(b: Buffer): boolean {
  return b.length === 65 && b[0] === 0x04;
}

/**
 * The key schedule of RFC 8291 §3.4, written out step by step like the RFC (each line = one HMAC). Exported so the
 * unit test can compare EVERY intermediate value with Appendix A, and so the test receiver reuses the same math.
 */
export function deriveKeys(ecdhSecret: Buffer, authSecret: Buffer, uaPublic: Buffer, asPublic: Buffer, salt: Buffer) {
  // HKDF-Extract(salt = auth_secret, IKM = ecdh_secret)
  const prkKey = hmac(authSecret, ecdhSecret);
  // HKDF-Expand(PRK_key, key_info, 32): one block is enough for 32 bytes.
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info", "ascii"), Buffer.from([0]), uaPublic, asPublic]);
  const ikm = hmac(prkKey, Buffer.concat([keyInfo, Buffer.from([1])]));
  // RFC 8188: HKDF-Extract(salt, IKM), then two short Expands.
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([info("Content-Encoding: aes128gcm"), Buffer.from([1])])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([info("Content-Encoding: nonce"), Buffer.from([1])])).subarray(0, 12);
  return { prkKey, keyInfo, ikm, prk, cek, nonce };
}

/**
 * Encrypt `plaintext` for one subscription. Returns the full request body: 86-byte header + one encrypted record.
 * `fixed` exists ONLY for the RFC test vector (a known server key + salt); production always uses fresh random ones,
 * because reusing a salt with the same keys would reuse the AES-GCM key and nonce (catastrophic for GCM).
 */
export function encryptPayload(plaintext: Buffer, ua: UaKeys, fixed?: { asPrivate: Buffer; salt: Buffer }): Buffer {
  if (!isUncompressedP256(ua.p256dh)) throw new PushKeyError("p256dh is not a 65-byte uncompressed P-256 key");
  if (ua.auth.length !== 16) throw new PushKeyError("auth secret must be 16 bytes");
  if (plaintext.length > MAX_PLAINTEXT) throw new RangeError("push message too long");
  const ecdh: ECDH = createECDH("prime256v1");
  if (fixed) ecdh.setPrivateKey(fixed.asPrivate);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey(); // uncompressed by default (65 bytes, 0x04…)
  // computeSecret THROWS for a point that is not on the curve (RFC 8291 §7 says we MUST check that).
  let ecdhSecret: Buffer;
  try {
    ecdhSecret = ecdh.computeSecret(ua.p256dh);
  } catch {
    throw new PushKeyError("p256dh is not a valid P-256 point");
  }
  const salt = fixed?.salt ?? randomBytes(16);
  const { cek, nonce } = deriveKeys(ecdhSecret, ua.auth, ua.p256dh, asPublic, salt);
  // One record: data, then the LAST-record delimiter 0x02 (no extra padding: our messages are short and similar).
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(HEADER_LEN);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(65, 20);
  asPublic.copy(header, 21);
  return Buffer.concat([header, body]);
}
