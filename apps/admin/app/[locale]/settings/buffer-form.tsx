"use client";
/**
 * Elf Shop price buffer (soft prices, docs/plans/soft-prices.md): a percentage and a minimum in dollars. The server
 * checks the bounds (@repo/payments/settings updatePriceBuffer); this form only makes the choice clear.
 */
import { useActionState } from "react";
import { useTranslations } from "next-intl";
import { formatCents } from "@repo/lib/format";
import { SOFT_PRICE_BUFFER_MAX_BPS, SOFT_PRICE_BUFFER_MAX_MIN_CENTS, SOFT_PRICE_BUFFER_MIN_BPS } from "@repo/lib/limits";
import { Alert } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { TextField } from "@repo/ui/text-field";
import { useHydrated } from "@repo/ui/use-hydrated";
import { saveBufferAction, type BufferState } from "./actions";

export function BufferForm({ saved }: { saved: { percent: string; min: string } }) {
  const t = useTranslations("Settings");
  const [state, action, pending] = useActionState(saveBufferAction, { status: "idle" } as BufferState);
  const hydrated = useHydrated();
  const d = state.values ?? saved;
  return (
    <form key={state.nonce ?? "initial"} action={action} className="flex flex-col gap-4" data-testid="buffer-form">
      {state.status === "done" && <Alert>{t("bufferSaved")}</Alert>}
      {state.status === "error" && <Alert tone="error">{t("errors.buffer")}</Alert>}
      <TextField label={t("bufferPercent")} hint={t("bufferPercentHint", { min: SOFT_PRICE_BUFFER_MIN_BPS / 100, max: SOFT_PRICE_BUFFER_MAX_BPS / 100 })} name="percent" inputMode="numeric" required maxLength={2} defaultValue={d.percent} />
      <TextField label={t("bufferMin")} hint={t("bufferMinHint", { max: formatCents(SOFT_PRICE_BUFFER_MAX_MIN_CENTS) })} name="min" inputMode="decimal" maxLength={12} defaultValue={d.min} />
      <Button type="submit" pending={pending} disabled={!hydrated} className="self-start">
        {t("bufferSave")}
      </Button>
    </form>
  );
}
