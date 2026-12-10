"use client";
/**
 * The "Yes, confirm" button for a good-deed request. The emailed link only OPENS this page; nothing happens until the
 * button is pressed (mail security scanners pre-open links and would otherwise confirm requests by themselves).
 */
import { useActionState } from "react";
import { useTranslations } from "next-intl";
import { Alert } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { useHydrated } from "@repo/ui/use-hydrated";
import { confirmRequestAction, type ConfirmRequestState } from "./actions";

export function ConfirmRequestForm({ token }: { token: string }) {
  const t = useTranslations("DeedRequest.confirm");
  const [state, action, pending] = useActionState(confirmRequestAction, { status: "idle" } as ConfirmRequestState);
  const hydrated = useHydrated();
  if (state.status === "done") return <Alert>{t("done")}</Alert>;
  return (
    <form action={action} className="flex flex-col gap-4" data-testid="confirm-request">
      {state.status === "invalidLink" && <Alert tone="error">{t("invalidLink")}</Alert>}
      {state.status === "busy" && <Alert tone="error">{t("busy")}</Alert>}
      {state.status === "rateLimited" && <Alert tone="error">{t("rateLimited")}</Alert>}
      <p>{t("intro")}</p>
      <input type="hidden" name="token" value={token} />
      <Button type="submit" pending={pending} disabled={!hydrated}>
        {t("submit")}
      </Button>
    </form>
  );
}
