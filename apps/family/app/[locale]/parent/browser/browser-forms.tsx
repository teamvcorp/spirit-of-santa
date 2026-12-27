"use client";
/** Browser add-on, parent side: "make a code" and one row per linked browser. */
import { useActionState } from "react";
import { useTranslations } from "next-intl";
import { EXTENSION_CODE_MINUTES, EXTENSION_DEVICES_PER_FAMILY } from "@repo/lib/limits";
import { EXTENSION_DEVICE_LABELS, type ExtensionDeviceLabel } from "@repo/lib/page-requests";
import { Alert } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { SelectField } from "@repo/ui/select-field";
import { useHydrated } from "@repo/ui/use-hydrated";
import { addonDevice } from "@/lib/addon-device";
import { makeCodeAction, unlinkAction, type CodeState, type UnlinkState } from "./actions";

/** This device can't run the add-on? Say what to do instead (owner 2026-12-26: prompt people to get Chrome or Edge). */
export function DeviceNote() {
  const t = useTranslations("BrowserButton");
  const hydrated = useHydrated(); // the server doesn't know the device: nothing until the browser has taken over
  const device = hydrated ? addonDevice(navigator.userAgent, navigator.maxTouchPoints) : "ok";
  if (device === "ok") return null;
  return (
    <Alert className="mb-6">
      <span data-testid="browser-device" data-device={device}>
        {t(`device.${device}`)}
      </span>
      {device === "browser" && (
        <span className="mt-2 flex flex-wrap gap-4">
          <a href="https://www.google.com/chrome/" target="_blank" rel="noreferrer" className="font-semibold underline underline-offset-4">
            {t("device.chrome")}
          </a>
          <a href="https://www.microsoft.com/edge" target="_blank" rel="noreferrer" className="font-semibold underline underline-offset-4">
            {t("device.edge")}
          </a>
        </span>
      )}
    </Alert>
  );
}

export function CodeForm({ kids }: { kids: { id: string; name: string }[] }) {
  const t = useTranslations("BrowserButton");
  const names = useTranslations("OurData.browserName");
  const [state, action, pending] = useActionState(makeCodeAction, { status: "idle" } as CodeState);
  const hydrated = useHydrated();
  const v = state.values;
  return (
    <div className="flex flex-col gap-4">
      {state.status === "error" && state.error && <Alert tone="error">{t(`errors.${state.error}`, { max: EXTENSION_DEVICES_PER_FAMILY })}</Alert>}
      {state.status === "done" && (
        <Alert>
          <span className="block">{t("codeIntro")}</span>
          {/* Letters one by one for screen readers; big and wide for typing over. */}
          <strong className="my-2 block font-mono text-3xl tracking-widest" data-testid="browser-code" aria-label={state.code?.split("").join(" ")}>
            {state.code}
          </strong>
          <span className="block text-sm">{t("codeNote", { minutes: EXTENSION_CODE_MINUTES })}</span>
        </Alert>
      )}
      <form key={state.nonce ?? "initial"} action={action} className="flex flex-col gap-4" data-testid="browser-code-form">
        <fieldset>
          <legend className="mb-2 text-sm font-semibold">{t("kids")}</legend>
          <div className="flex flex-wrap gap-x-5 gap-y-2">
            {kids.map((k) => (
              <label key={k.id} className="flex min-h-11 items-center gap-2">
                <input type="checkbox" name="kidIds" value={k.id} defaultChecked={v ? v.kidIds.includes(k.id) : true} className="size-5" />
                <span>{k.name}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <SelectField label={t("which")} name="label" defaultValue={v?.label || EXTENSION_DEVICE_LABELS[0]}>
          {EXTENSION_DEVICE_LABELS.map((l) => (
            <option key={l} value={l}>
              {names(l)}
            </option>
          ))}
        </SelectField>
        <Button type="submit" pending={pending} disabled={!hydrated} className="self-start">
          {t("makeCode")}
        </Button>
      </form>
    </div>
  );
}

export function BrowserRow({ id, label, lines }: { id: string; label: ExtensionDeviceLabel; lines: string[] }) {
  const t = useTranslations("BrowserButton");
  const names = useTranslations("OurData.browserName");
  const [state, action, pending] = useActionState(unlinkAction, { status: "idle" } as UnlinkState);
  const hydrated = useHydrated();
  return (
    <li className="flex flex-wrap items-center justify-between gap-3 py-4" data-testid="browser-row" data-id={id}>
      <div>
        <p className="font-semibold">{names(label)}</p>
        {lines.map((l) => (
          <p key={l} className="text-sm text-muted">
            {l}
          </p>
        ))}
        {state.error && <Alert tone="error">{t(`errors.${state.error}`, { max: EXTENSION_DEVICES_PER_FAMILY })}</Alert>}
      </div>
      <form action={action}>
        <input type="hidden" name="id" value={id} />
        <Button type="submit" variant="secondary" pending={pending} disabled={!hydrated} data-testid="browser-unlink">
          {t("unlink")}
        </Button>
      </form>
    </li>
  );
}
