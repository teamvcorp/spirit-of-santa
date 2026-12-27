/**
 * Talking to our site, and the key that proves which browser is asking.
 *
 * Teaching note: the private key is made with extractable = false. The browser will SIGN with it for us but never hand
 * it over, not even to this code, so there is nothing worth copying on the disk. The 10-minute token lives only in
 * this window's memory and is gone when it closes.
 */
import { SITE } from "./config.ts";

export type Kid = { id: string; name: string };
type Link = { key: CryptoKey; deviceId: string };
export type Answer = { ok: true; kind?: string; itemId?: string; name?: string } | { ok: false; error: string };

// ── The saved link (IndexedDB: the only browser storage that can hold a key without reading it out) ─────────────────

function store<T>(mode: IDBTransactionMode, work: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("santa", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("link");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction("link", mode);
      const r = work(tx.objectStore("link"));
      tx.oncomplete = () => (open.result.close(), resolve(r.result));
      tx.onabort = tx.onerror = () => (open.result.close(), reject(tx.error));
    };
  });
}
export const savedLink = () => store<Link | undefined>("readonly", (s) => s.get("me"));
/** A key made for a link that isn't finished: this window closes on any click outside it, even while we wait. */
const pendingKey = () => store<{ pair: CryptoKeyPair; madeAt: number } | undefined>("readonly", (s) => s.get("pending"));
export const forgetLink = () => store("readwrite", (s) => s.delete("me"));

// ── Calls ───────────────────────────────────────────────────────────────────────────────────────────────────────────

let token = "";

async function call<T extends object>(op: string, body: object): Promise<(T & { ok: true }) | { ok: false; error: string }> {
  try {
    const r = await fetch(`${SITE}/api/ext/v1/${op}`, {
      method: "POST",
      credentials: "omit", // never the site's own sign-in
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    return (await r.json()) as (T & { ok: true }) | { ok: false; error: string };
  } catch {
    return { ok: false, error: "offline" };
  }
}

const b64url = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** The parent's one-time code → this browser is linked. */
export async function link(code: string): Promise<Answer> {
  // Saved BEFORE we ask, and used again on the next try: if the answer got lost, our server recognises the key.
  const old = await pendingKey();
  const pair = old && Date.now() - old.madeAt < 10 * 60_000 ? old.pair : await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  if (pair !== old?.pair) await store("readwrite", (s) => s.put({ pair, madeAt: Date.now() }, "pending"));
  const { x, y } = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const r = await call<{ deviceId: string }>("link", { code, publicKey: { x, y } });
  if (r.ok) {
    await store("readwrite", (s) => s.put({ key: pair.privateKey, deviceId: r.deviceId } satisfies Link, "me"));
    await store("readwrite", (s) => s.delete("pending")); // the next link gets a key of its own
  }
  return r;
}

/** Sign in with the saved key → the children this browser may ask for. */
export async function signIn(l: Link): Promise<{ ok: true; kids: Kid[] } | { ok: false; error: string }> {
  const c = await call<{ challenge: string }>("challenge", { deviceId: l.deviceId });
  if (!c.ok) return c;
  // Same text as extSignText in packages/lib/src/page-requests.ts.
  const text = new TextEncoder().encode(`sos-ext-v1|${l.deviceId}|${c.challenge}`);
  const signature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, l.key, text));
  const t = await call<{ token: string; kids: Kid[] }>("token", { deviceId: l.deviceId, challenge: c.challenge, signature });
  if (t.ok) token = t.token;
  return t;
}

/** A call that needs the token. The window was open for more than 10 minutes → sign in again, once. */
async function signedCall(l: Link, op: string, body: object): Promise<Answer> {
  const r = await call<{ kind?: string; itemId?: string; name?: string }>(op, body);
  if (r.ok || r.error !== "token") return r;
  const again = await signIn(l);
  return again.ok ? call(op, body) : again;
}
export const sendRequest = (l: Link, body: object) => signedCall(l, "requests", body);
export const unlink = (l: Link) => signedCall(l, "unlink", {});
