"use client";
import { useActionState } from "react";
import { useTranslations } from "next-intl";
import { formatCents } from "@repo/lib/format";
import { PHOTO_GIFT_RETAILERS } from "@repo/lib/photo-gifts";
import { Alert } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { SelectField } from "@repo/ui/select-field";
import { TextField } from "@repo/ui/text-field";
import { useHydrated } from "@repo/ui/use-hydrated";
import { boughtOnlineAction, receivedAction, sentAction, substituteAction, type BoughtState, type StepState } from "./actions";

const IDLE: StepState = { status: "idle" };

function Errors({ state }: { state: StepState }) {
  const t = useTranslations("Fulfilment");
  return state.status === "error" && state.error ? <Alert tone="error">{t(`errors.${state.error}`)}</Alert> : null;
}

/** "Substitute arranged" + what was agreed with the store. */
export function SubstituteForm({ wishId, refCode }: { wishId: string; refCode: string }) {
  const t = useTranslations("Fulfilment");
  const [state, action, pending] = useActionState(substituteAction, IDLE);
  const hydrated = useHydrated();
  return (
    <form action={action} className="flex flex-col gap-2">
      <Errors state={state} />
      <input type="hidden" name="wishId" value={wishId} />
      <label className="flex flex-col gap-1 text-sm">
        <span>{t("note")}</span>
        <textarea name="note" rows={2} maxLength={300} required minLength={3} aria-label={t("noteFor", { ref: refCode })} className="rounded-lg border border-foreground/20 bg-background px-3 py-2" />
      </label>
      <Button type="submit" pending={pending} disabled={!hydrated} className="self-start">
        {t("substituteDone")}
      </Button>
    </form>
  );
}

/**
 * One-button step ("Received" / "Sent to family" / "Keep for Spirit of Santa"). "kept" is the SAME server step
 * as "sent" (closes the row as delivered); only the label differs, for gifts of a deleted family.
 */
export function StepButton({ wishId, kind }: { wishId: string; kind: "received" | "sent" | "kept" }) {
  const t = useTranslations("Fulfilment");
  const [state, action, pending] = useActionState(kind === "received" ? receivedAction : sentAction, IDLE);
  const hydrated = useHydrated();
  return (
    <form action={action} className="flex flex-col gap-2">
      <Errors state={state} />
      <input type="hidden" name="wishId" value={wishId} />
      <Button type="submit" pending={pending} disabled={!hydrated} className="self-start">
        {t(kind === "received" ? "markReceived" : kind === "kept" ? "markKept" : "markSent")}
      </Button>
    </form>
  );
}

const BOUGHT_IDLE: BoughtState = { status: "idle" };

/**
 * Snap a Gift S3 "Mark bought": where we bought it, the retailer's order number and what we really paid. The server
 * re-checks everything (Zod, house store only, absorb limit). `key={nonce}` remounts the fields after each answer,
 * so the echoed values come back as defaults (React 19 resets a form after its action).
 */
export function BoughtForm({ wishId, refCode, retailer }: { wishId: string; refCode: string; retailer: string }) {
  const t = useTranslations("Fulfilment");
  const [state, action, pending] = useActionState(boughtOnlineAction, BOUGHT_IDLE);
  const hydrated = useHydrated();
  const v = state.values;
  const fieldError = (f: "vendor" | "vendorOrderRef" | "actualCost") => (state.error === f ? t(`errors.${f}`) : undefined);
  return (
    <form key={state.nonce ?? "first"} action={action} className="flex flex-col gap-3" aria-label={t("boughtFor", { ref: refCode })}>
      {state.error === "overLimit" && state.maxCents !== undefined && <Alert tone="error">{t("errors.overLimit", { max: formatCents(state.maxCents) })}</Alert>}
      {(state.error === "notFound" || state.error === "changed") && <Alert tone="error">{t(`errors.${state.error}`)}</Alert>}
      <input type="hidden" name="wishId" value={wishId} />
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)]">
        <SelectField label={t("vendor")} name="vendor" required defaultValue={v?.vendor ?? retailer} error={fieldError("vendor")}>
          <option value="">{t("vendorChoose")}</option>
          {PHOTO_GIFT_RETAILERS.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </SelectField>
        <TextField label={t("vendorOrderRef")} name="vendorOrderRef" required maxLength={40} pattern="[A-Za-z0-9\-]{1,40}" autoComplete="off" defaultValue={v?.vendorOrderRef ?? ""} hint={t("vendorOrderRefHint")} error={fieldError("vendorOrderRef")} />
        <TextField label={t("actualCost")} name="actualCost" required inputMode="decimal" autoComplete="off" defaultValue={v?.actualCost ?? ""} hint={t("actualCostHint")} error={fieldError("actualCost")} />
      </div>
      <Button type="submit" pending={pending} disabled={!hydrated} className="self-start">
        {t("markBought")}
      </Button>
    </form>
  );
}
