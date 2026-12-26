/**
 * Shared helpers for E2E scripts (scripts/e2e/*.ts). No test framework: plain fetch.
 */

/** Collect results; print with report(). */
export function makeChecks() {
  const results: string[] = [];
  const check = (name: string, ok: boolean, extra = "") =>
    results.push(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  " + extra : ""}`);
  const report = () => {
    console.log(results.join("\n"));
    return results.some((r) => r.startsWith("FAIL")) ? 1 : 0;
  };
  return { results, check, report };
}

/**
 * A made-up but VALID barcode number for a test (13 digits, right GS1 check digit; @repo/lib/photo-gifts
 * checkedBarcode is the judge). It starts with "2": GS1 keeps that range for in-store use, so it can never be a real
 * product's number. Random per call, so runs on the shared dev database never meet each other's numbers.
 */
export async function mkUpc(digits: 12 | 13 = 13): Promise<string> {
  const { randomInt } = await import("node:crypto");
  const { checkedBarcode } = await import("@repo/lib/photo-gifts");
  // 13 digits: "29" + 10 random + check. 12 digits (a UPC-A, for the "one canonical form" checks): "2" + 10 random + check.
  const body = `${digits === 13 ? "29" : "2"}${String(randomInt(10_000_000_000)).padStart(10, "0")}`;
  for (let c = 0; c < 10; c++) {
    const u = checkedBarcode(`${body}${c}`);
    if (u) return u;
  }
  throw new Error("no check digit fits (cannot happen)");
}

const decode = (v: string) =>
  v.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/**
 * GET a page, fill its Server Action form like a browser WITHOUT JavaScript, POST it and
 * return the response HTML. React renders hidden `$ACTION_*` inputs into server-action forms
 * for exactly this (progressive enhancement); we send those plus our fields.
 */
export async function submitForm(
  base: string,
  path: string,
  fields: Record<string, string>,
  opts: { formIndex?: number; cookie?: string } = {},
): Promise<{ status: number; html: string }> {
  const headers: Record<string, string> = opts.cookie ? { cookie: opts.cookie } : {};
  const page = await (await fetch(base + path, { headers })).text();
  const forms = [...page.matchAll(/<form[\s\S]*?<\/form>/g)].map((m) => m[0]).filter((f) => f.includes("$ACTION"));
  const form = forms[opts.formIndex ?? 0];
  if (!form) throw new Error(`no server-action form on ${path}`);
  const fd = new FormData();
  for (const m of form.matchAll(/<input[^>]*>/g)) {
    const tag = m[0];
    const name = /name="([^"]+)"/.exec(tag)?.[1];
    if (name && (name.startsWith("$ACTION") || /type="hidden"/.test(tag))) {
      fd.append(name, decode(/value="([^"]*)"/.exec(tag)?.[1] ?? ""));
    }
  }
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  // Browsers always send Origin on form posts; Next checks it against the host (CSRF guard).
  const res = await fetch(base + path, { method: "POST", body: fd, headers: { ...headers, origin: new URL(base).origin } });
  return { status: res.status, html: await res.text() };
}

/**
 * True if `text` is VISIBLY shown inside an alert/status box. (next-intl embeds every message
 * in the page's JSON for client components, so html.includes(text) would always match.)
 */
export function shown(html: string, text: string): boolean {
  const esc = text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/'/g, "(?:'|&#x27;|’)");
  return new RegExp(`role="(?:alert|status)"[^>]*>(?:(?!</div>)[\\s\\S])*?${esc}`).test(html);
}

/** Sign in with credentials through next-auth's endpoints; returns the session user or null. */
export async function signIn(base: string, email: string, password: string, code?: string) {
  const cookies = new Map<string, string>();
  const take = (r: Response) =>
    r.headers.getSetCookie().forEach((c) => {
      const [pair] = c.split(";");
      const i = pair!.indexOf("=");
      cookies.set(pair!.slice(0, i), pair!.slice(i + 1));
    });
  const cookie = () => [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  const csrfRes = await fetch(`${base}/api/auth/csrf`);
  take(csrfRes);
  const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
  const res = await fetch(`${base}/api/auth/callback/credentials`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: cookie() },
    body: new URLSearchParams({ csrfToken, email, password, ...(code ? { code } : {}), json: "true" }),
  });
  take(res);
  const s = (await (await fetch(`${base}/api/auth/session`, { headers: { cookie: cookie() } })).json()) as {
    user?: { id?: string; role?: string; storeId?: string; email?: string };
  };
  return s.user ? { ...s.user, cookie: cookie() } : null;
}

/**
 * A throwaway ADMIN with two-step sign-in already on (admin MFA, Phase 3 slice 1), for E2E runs.
 * Needs MFA_ENCRYPTION_KEY: run the script with --env-file=apps/admin/.env.local.
 * `nextCode()` returns a valid authenticator code that has NOT been used yet (the server refuses a
 * 30 s step twice), waiting for the next step when needed. Never touches dev-admin@.
 */
export async function createMfaAdmin(email: string) {
  const { randomBytes } = await import("node:crypto");
  const { User } = await import("@repo/db");
  const { hashSecret } = await import("@repo/auth/password");
  const { encryptSecret } = await import("@repo/auth/mfa");
  const { generateTotpSecret, totpCode, totpStep } = await import("@repo/auth/totp");
  const password = `e2e admin ${randomBytes(6).toString("hex")}`;
  const secret = generateTotpSecret();
  const user = await User.create({ email, passwordHash: await hashSecret(password), role: "admin", status: "active" });
  const id = String(user._id);
  await User.updateOne({ _id: id }, { $set: { mfa: { enabled: true, enabledAt: new Date(), secretEnc: encryptSecret(secret, id) } } });
  let lastStep = totpStep() - 1;
  async function nextCode(): Promise<string> {
    // The server accepts now±1 step and only steps newer than the last one used.
    while (lastStep + 1 > totpStep() + 1) await new Promise((r) => setTimeout(r, 1000));
    // Never an older step: it could expire between here and the server check (flaky tests).
    lastStep = Math.max(lastStep + 1, totpStep());
    return totpCode(secret, lastStep);
  }
  return { id, email, password, secret, nextCode };
}

/**
 * Switch the GIFT WRAPPING FEE off for one E2E run (fee 0 = "not offered"), and get back the function that puts the
 * stored value back. Call it right after the *_dev guard and call the returned function LAST in `finally`
 * (after the script's own restore of PlatformSettings, just before the disconnect).
 *
 * Why (teaching): wrapping is ON by default for every family ($3.00 unless the admin changed it), so what a gift
 * needs is "price + wrapping". Tests about OTHER rules (oldest first, pay-up, soft prices, payouts, ...) state their
 * amounts as the plain price; running them with the fee at 0 keeps those amounts exact, without weakening a single
 * check. The fee itself is proven in browser-gift-wrap.ts (and packages/lib/test/gift-cost.test.ts).
 *
 * A run that dies before `finally` (a refused start, a crash, a dropped connection) would leave the dev database at
 * fee 0 for good. So the value from before is ALSO written next to it (`e2eGiftWrapBefore`, a test-only field the
 * apps never read): the next run that calls this (or healGiftWrap) finds the note and puts the real value back first.
 * *_dev only (the caller already refused anything else).
 */
const WRAP_NOTE = "e2eGiftWrapBefore";
type WrapNote = { had: boolean; cents: number | null };

/** Put back what an earlier, killed run left switched off (no note = nothing to do). */
export async function healGiftWrap(): Promise<void> {
  const { PlatformSettings } = await import("@repo/db");
  const doc = await PlatformSettings.collection.findOne({ key: "platform" }, { projection: { [WRAP_NOTE]: 1 } });
  const note = doc?.[WRAP_NOTE] as WrapNote | undefined;
  if (!note) return;
  if (!note.had) await PlatformSettings.collection.deleteOne({ key: "platform" });
  else if (typeof note.cents === "number") await PlatformSettings.collection.updateOne({ key: "platform" }, { $set: { giftWrapCents: note.cents }, $unset: { [WRAP_NOTE]: "" } });
  else await PlatformSettings.collection.updateOne({ key: "platform" }, { $unset: { giftWrapCents: "", [WRAP_NOTE]: "" } });
}

export async function noGiftWrap(): Promise<() => Promise<void>> {
  const { PlatformSettings } = await import("@repo/db");
  await healGiftWrap();
  const before = await PlatformSettings.collection.findOne({ key: "platform" }, { projection: { giftWrapCents: 1 } });
  const note: WrapNote = { had: !!before, cents: typeof before?.giftWrapCents === "number" ? before.giftWrapCents : null };
  await PlatformSettings.collection.updateOne({ key: "platform" }, { $set: { giftWrapCents: 0, [WRAP_NOTE]: note } }, { upsert: true });
  // The note is still in the document when the script put its own saved copy back, so healing IS the restore.
  return async () => {
    const left = await PlatformSettings.collection.findOne({ key: "platform" }, { projection: { [WRAP_NOTE]: 1 } });
    if (left?.[WRAP_NOTE]) return healGiftWrap();
    // The script's own restore removed the note (it put back a copy from before this helper ran, or deleted the
    // document): apply the value from before directly.
    if (!note.had) await PlatformSettings.collection.deleteOne({ key: "platform" });
    else if (typeof note.cents === "number") await PlatformSettings.collection.updateOne({ key: "platform" }, { $set: { giftWrapCents: note.cents } });
    else await PlatformSettings.collection.updateOne({ key: "platform" }, { $unset: { giftWrapCents: "" } });
  };
}
