"use client";
/**
 * Gift wrapping fee (owner 2026-12-25, docs/plans/soft-prices.md B): one amount in dollars. 0 = wrapping is not
 * offered. The server checks the bounds (@repo/payments/settings updateGiftWrap) and brings the unfinished gifts in
 * step; this form only makes the choice clear.
 */
import { useActionState } from "react";
import { useTranslations } from "next-intl";
import { formatCents } from "@repo/lib/format";
import { GIFT_WRAP_MAX_CENTS } from "@repo/lib/limits";
import { Alert } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { TextField } from "@repo/ui/text-field";
import { useHydrated } from "@repo/ui/use-hydrated";
import { saveGiftWrapAction, type GiftWrapState } from "./actions";

export function GiftWrapFeeForm({ saved }: { saved: string }) {
  const t = useTranslations("Settings");
  const [state, action, pending] = useActionState(saveGiftWrapAction, { status: "idle" } as GiftWrapState);
  const hydrated = useHydrated();
  return (
    <form key={state.nonce ?? "initial"} action={action} className="flex flex-col gap-4" data-testid="wrap-fee-form">
      {state.status === "done" && (
        <Alert>
          <span data-testid="wrap-fee-saved">{state.left ? t("wrapSavedLater") : t("wrapSaved")}</span>
        </Alert>
      )}
      {state.status === "error" && <Alert tone="error">{t(state.error === "wrapFrozen" ? "errors.wrapFrozen" : "errors.wrap")}</Alert>}
      <TextField label={t("wrapLabel")} hint={t("wrapHint", { max: formatCents(GIFT_WRAP_MAX_CENTS) })} name="fee" inputMode="decimal" required maxLength={12} defaultValue={state.values?.fee ?? saved} />
      <Button type="submit" pending={pending} disabled={!hydrated} className="self-start">
        {t("wrapSave")}
      </Button>
    </form>
  );
}
