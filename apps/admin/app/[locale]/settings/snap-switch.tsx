"use client";
/** Snap a Gift kill switch (S4): one button that flips it. The server re-checks the admin role and the current value. */
import { useActionState } from "react";
import { useTranslations } from "next-intl";
import { Alert } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { useHydrated } from "@repo/ui/use-hydrated";
import { snapSwitchAction, type SnapSwitchState } from "./actions";

export function SnapSwitch({ on }: { on: boolean }) {
  const t = useTranslations("Settings");
  const [state, action, pending] = useActionState(snapSwitchAction, { status: "idle" } as SnapSwitchState);
  const hydrated = useHydrated();
  return (
    <form key={state.nonce ?? "initial"} action={action} className="flex flex-col gap-3" data-testid="snap-switch">
      {state.status === "done" && <Alert>{t("snapSaved")}</Alert>}
      {state.status === "error" && state.error && <Alert tone="error">{t(`errors.${state.error}`)}</Alert>}
      <p className="font-semibold" data-testid="snap-switch-state" data-on={on ? "true" : "false"}>
        {on ? t("snapOn") : t("snapOff")}
      </p>
      <input type="hidden" name="from" value={on ? "on" : "off"} />
      <input type="hidden" name="to" value={on ? "off" : "on"} />
      <Button type="submit" variant={on ? "secondary" : "primary"} pending={pending} disabled={!hydrated} className="self-start">
        {on ? t("snapTurnOff") : t("snapTurnOn")}
      </Button>
    </form>
  );
}
