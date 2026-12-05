"use client";
/**
 * Snap a Gift, parent controls for ONE child (S4): the opt-in switch (with the plain-language consent text right above
 * it) and the optional highest price. Every rule is re-checked on the server (snap-actions.ts → @repo/families).
 * Forms are keyed by the action's nonce (React 19 resets forms after an action); typed values are echoed on error.
 */
import { useActionState } from "react";
import { useTranslations } from "next-intl";
import { Alert } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { TextField } from "@repo/ui/text-field";
import { useHydrated } from "@repo/ui/use-hydrated";
import { snapMaxAction, snapOptInAction, type SnapParentState } from "../../snap-actions";

const INITIAL: SnapParentState = { status: "idle" };

export function SnapOptInForm({ kidId, name, optedIn, since }: { kidId: string; name: string; optedIn: boolean; since: string }) {
  const t = useTranslations("Snap.parent");
  const [state, action, pending] = useActionState(snapOptInAction, INITIAL);
  const hydrated = useHydrated();
  return (
    <form key={state.nonce ?? "initial"} action={action} className="flex flex-col gap-3" data-testid="snap-optin">
      {state.status === "error" && state.error && <Alert tone="error">{t(`errors.${state.error}` as never)}</Alert>}
      <input type="hidden" name="kidId" value={kidId} />
      <input type="hidden" name="on" value={optedIn ? "off" : "on"} />
      <p className="text-sm font-semibold" data-testid="snap-state" data-on={optedIn ? "true" : "false"}>
        {optedIn ? t("on", { date: since }) : t("off")}
      </p>
      {optedIn && <p className="text-sm text-muted">{t("turnOffNote")}</p>}
      <Button type="submit" variant={optedIn ? "secondary" : "primary"} pending={pending} disabled={!hydrated} className="self-start">
        {optedIn ? t("turnOff") : t("turnOn", { name })}
      </Button>
    </form>
  );
}

export function SnapMaxForm({ kidId, max }: { kidId: string; max: string }) {
  const t = useTranslations("Snap.parent");
  const [state, action, pending] = useActionState(snapMaxAction, INITIAL);
  const hydrated = useHydrated();
  return (
    <form key={state.nonce ?? "initial"} action={action} className="flex flex-col gap-3" data-testid="snap-max">
      {state.status === "done" && <Alert>{t("saved")}</Alert>}
      {state.status === "error" && state.error && <Alert tone="error">{t(`errors.${state.error}` as never)}</Alert>}
      <input type="hidden" name="kidId" value={kidId} />
      <TextField label={t("max")} hint={t("maxHint")} name="max" inputMode="decimal" maxLength={12} autoComplete="off" defaultValue={state.values?.max ?? max} />
      <Button type="submit" variant="secondary" pending={pending} disabled={!hydrated} className="self-start">
        {t("saveMax")}
      </Button>
    </form>
  );
}
