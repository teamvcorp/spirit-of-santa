"use client";
/**
 * /parent/reminders, browser side (good-deed reminders, owner 2026-12-21). Steps (docs/vendor/web-push.md):
 *  1. On load: is web push possible here? (an iPhone/iPad Safari TAB has no PushManager → "Add to Home Screen" help);
 *     register our push-only /sw.js and read this browser's current subscription (to mark "This phone").
 *  2. The parent ticks children and taps the button → `pushManager.subscribe()` FIRST thing in the tap handler (Apple
 *     requires a direct user gesture; the browser asks the permission question itself) → the subscription (endpoint +
 *     two keys) goes to saveDeviceAction, which re-checks everything on the server.
 *  3. The list: this family's phones; "Send a test" and "Remove" per phone. Removing THIS phone also unsubscribes it.
 * "This phone" is found by comparing a one-way code (SHA-256) of the endpoint: the server never sends endpoints back.
 */
import { useActionState, useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import { Alert } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { useHydrated } from "@repo/ui/use-hydrated";
import type { PushDeviceKind } from "@repo/lib/reminders";
import { deviceAction, saveDeviceAction, type DeviceFormState } from "./actions";

type Kid = { id: string; name: string };
export type DeviceView = { id: string; kind: PushDeviceKind; kidIds: string[]; createdAt: string; lastSentAt: string | null; tag: string };
type Support = "checking" | "unsupported" | "iosBrowser" | "denied" | "ready";

/** Same code as deviceTag() on the server: first 22 chars of base64url(SHA-256(endpoint)). */
async function tagOf(endpoint: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint)));
  let bin = "";
  for (const b of digest) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "").slice(0, 22);
}

/** base64url → bytes (the VAPID public key for `applicationServerKey`). */
function bytesOf(b64u: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64u.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((b64u.length + 3) % 4));
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const sameBytes = (a: ArrayBuffer | null | undefined, b: Uint8Array) => {
  if (!a || a.byteLength !== b.length) return false;
  const x = new Uint8Array(a);
  return x.every((v, i) => v === b[i]);
};

const isAppleMobile = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

/** A label for the list, chosen here from the browser's own info (an enum, never free text). */
function deviceKind(): PushDeviceKind {
  const ua = navigator.userAgent;
  if (/iPhone|iPod/.test(ua)) return "iphone";
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return "ipad";
  if (/Android/.test(ua)) return "android";
  if (/Windows|Macintosh|Linux|CrOS/.test(ua)) return "computer";
  return "other";
}

export function RemindersPanel({ publicKey, kids, devices, max }: { publicKey: string; kids: Kid[]; devices: DeviceView[]; max: number }) {
  const t = useTranslations("Reminders");
  const locale = useLocale() === "es" ? "es" : "en";
  const hydrated = useHydrated();
  const [support, setSupport] = useState<Support>("checking");
  const [thisTag, setThisTag] = useState<string | null>(null);
  const reg = useRef<ServiceWorkerRegistration | null>(null);
  const sub = useRef<PushSubscription | null>(null);
  const mine = devices.find((d) => d.tag === thisTag) ?? null;
  const [picked, setPicked] = useState<string[] | null>(null);
  const chosen = picked ?? mine?.kidIds ?? [];
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  useEffect(() => {
    let live = true;
    (async () => {
      if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
        if (live) setSupport(isAppleMobile() ? "iosBrowser" : "unsupported");
        return;
      }
      try {
        // Registered HERE only (never site-wide): a family that never opens this page never gets a service worker.
        reg.current = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
        await navigator.serviceWorker.ready;
        const current = await reg.current.pushManager.getSubscription();
        sub.current = current;
        if (current && live) setThisTag(await tagOf(current.endpoint));
        if (live) setSupport(Notification.permission === "denied" ? "denied" : "ready");
      } catch {
        if (live) setSupport("unsupported");
      }
    })();
    return () => {
      live = false;
    };
  }, []);

  async function turnOn() {
    setMessage(null);
    if (!reg.current) return;
    setBusy(true);
    try {
      const key = bytesOf(publicKey);
      // userVisibleOnly: every push shows a notification (Safari requires it; our sw.js always shows one).
      const options = { userVisibleOnly: true, applicationServerKey: key };
      let s = sub.current;
      // A subscription made with an OLD key (our keys were rotated) can't receive our messages: it must be replaced.
      const stale = !!s && !sameBytes(s.options.applicationServerKey, key);
      if (!s || stale) {
        try {
          // The FIRST await in this tap handler. Teaching note: Safari only lets a page subscribe (and ask permission)
          // while it is still handling the user's tap, and every `await` before it risks losing that "user gesture".
          // So we never wait for anything else first, not even unsubscribing the old subscription.
          s = await reg.current.pushManager.subscribe(options);
        } catch (e) {
          if (!stale) throw e;
          // Keys rotated: browsers refuse a second key while the old subscription exists (InvalidStateError). Chrome,
          // Edge and Firefox don't need the gesture once permission is granted, so drop the old one and try again. If
          // this second try fails too (Safari), the old one is gone now, so the parent's next tap subscribes fresh.
          await sub.current?.unsubscribe().catch(() => false);
          sub.current = null;
          s = await reg.current.pushManager.subscribe(options);
        }
      }
      sub.current = s;
      const json = s.toJSON();
      const r = await saveDeviceAction({ endpoint: json.endpoint, keys: { p256dh: json.keys?.p256dh, auth: json.keys?.auth }, kidIds: chosen, kind: deviceKind(), locale });
      if (r.ok) {
        setThisTag(await tagOf(s.endpoint));
        setPicked(null);
        setMessage({ tone: "ok", text: t("onHere") });
      } else {
        setMessage({ tone: "error", text: t(`errors.${r.error}`, { max }) });
      }
    } catch {
      setSupport(typeof Notification !== "undefined" && Notification.permission === "denied" ? "denied" : "ready");
      setMessage({ tone: "error", text: t("errors.subscribe") });
    } finally {
      setBusy(false);
    }
  }

  const toggle = (id: string, on: boolean) => setPicked(on ? [...new Set([...chosen, id])] : chosen.filter((k) => k !== id));
  const full = !mine && devices.length >= max;

  return (
    <div className="flex flex-col gap-6">
      <section aria-labelledby="turn-on" data-testid="reminders-turn-on" data-support={support}>
        <h2 id="turn-on" className="mb-3 text-lg font-semibold">
          {t("turnOnTitle")}
        </h2>
        {message && (
          <Alert tone={message.tone === "error" ? "error" : undefined} className="mb-3">
            <span data-testid="reminders-message">{message.text}</span>
          </Alert>
        )}
        {support === "checking" && <p className="text-muted">{t("checking")}</p>}
        {support === "unsupported" && <p className="text-muted">{t("unsupported")}</p>}
        {support === "denied" && <Alert tone="error">{t("denied")}</Alert>}
        {support === "iosBrowser" && (
          <div data-testid="ios-help">
            <p className="font-semibold">{t("ios.title")}</p>
            <p className="mb-2 text-sm text-muted">{t("ios.intro")}</p>
            <ol className="list-decimal pl-6 text-sm">
              <li>{t("ios.step1")}</li>
              <li>{t("ios.step2")}</li>
              <li>{t("ios.step3")}</li>
            </ol>
          </div>
        )}
        {support === "ready" &&
          (kids.length === 0 ? (
            <p className="text-muted">{t("noKids")}</p>
          ) : full ? (
            <p className="text-muted">{t("limit", { max })}</p>
          ) : (
            <div className="flex flex-col gap-3">
              {mine && <p data-testid="on-here">{t("onHere")}</p>}
              <fieldset>
                <legend className="font-semibold">{t("pickKids")}</legend>
                <p className="mb-2 text-sm text-muted">{t("pickKidsHint")}</p>
                {kids.map((k) => (
                  <label key={k.id} className="flex items-center gap-3 py-1">
                    <input type="checkbox" className="size-5" name="kid" value={k.id} checked={chosen.includes(k.id)} onChange={(e) => toggle(k.id, e.currentTarget.checked)} />
                    <span>{k.name}</span>
                  </label>
                ))}
              </fieldset>
              <Button type="button" className="self-start" data-testid="reminders-on" pending={busy} disabled={!hydrated || busy || chosen.length === 0} onClick={turnOn}>
                {mine ? t("saveKids") : t("turnOn")}
              </Button>
            </div>
          ))}
      </section>
      <section aria-labelledby="phones" data-testid="reminder-devices">
        <h2 id="phones" className="mb-3 text-lg font-semibold">
          {t("listTitle")}
        </h2>
        {devices.length === 0 ? (
          <p className="text-muted">{t("none")}</p>
        ) : (
          <ul className="flex flex-col divide-y divide-foreground/10">
            {devices.map((d) => (
              <DeviceRow key={d.id} device={d} kids={kids} isThis={d.tag === thisTag} onRemovedThis={() => setThisTag(null)} subRef={sub} />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function DeviceRow({ device, kids, isThis, onRemovedThis, subRef }: { device: DeviceView; kids: Kid[]; isThis: boolean; onRemovedThis: () => void; subRef: RefObject<PushSubscription | null> }) {
  const t = useTranslations("Reminders");
  const format = useFormatter();
  const hydrated = useHydrated();
  const [state, action, pending] = useActionState(deviceAction, { status: "idle" } as DeviceFormState);
  const names = device.kidIds.map((id) => kids.find((k) => k.id === id)?.name).filter(Boolean).join(", ");
  const day = (iso: string) => format.dateTime(new Date(iso), { month: "short", day: "numeric", year: "numeric" });
  // Removing THIS phone: also end the browser's subscription, so it truly stops (and a later "turn on" starts fresh).
  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    const op = (e.nativeEvent as SubmitEvent).submitter?.getAttribute("value");
    if (isThis && op === "remove") {
      void subRef.current?.unsubscribe().catch(() => false);
      subRef.current = null;
      onRemovedThis();
    }
  };
  return (
    <li className="flex flex-col gap-2 py-3" data-testid="reminder-device" data-id={device.id}>
      <p className="font-semibold">
        {t(`kind.${device.kind}`)}
        {isThis && (
          <span className="ml-2 rounded-full bg-accent px-2 py-0.5 text-xs text-on-accent" data-testid="this-phone">
            {t("thisPhone")}
          </span>
        )}
      </p>
      <p className="text-sm text-muted">{t("kidsLine", { names: names || "—" })}</p>
      <p className="text-sm text-muted">
        {t("added", { date: day(device.createdAt) })}
        {device.lastSentAt ? ` · ${t("lastSent", { date: day(device.lastSentAt) })}` : ""}
      </p>
      {state.status === "done" && <Alert>{state.op === "remove" ? t("removed") : t("testSent")}</Alert>}
      {state.status === "error" && state.error && <Alert tone="error">{t(`errors.${state.error}`)}</Alert>}
      <form action={action} onSubmit={onSubmit} className="flex flex-wrap gap-2">
        <input type="hidden" name="id" value={device.id} />
        <Button type="submit" name="op" value="test" variant="secondary" size="sm" pending={pending} disabled={!hydrated} data-testid="device-test">
          {t("test")}
        </Button>
        <Button type="submit" name="op" value="remove" variant="ghost" size="sm" disabled={!hydrated || pending} data-testid="device-remove">
          {t("remove")}
        </Button>
      </form>
    </li>
  );
}
