"use client";
/**
 * Deed helpers H4: "Sharing and good-deed requests" for ONE child (parent area, PIN). The note "Turn this off if it
 * isn't right for your child's age" sits right above the button (owner 2026-12-09: ON by default). The server re-checks
 * everything (sharing-actions.ts → @repo/deeds/requests setPublicAsks).
 */
import { useActionState } from "react";
import { useTranslations } from "next-intl";
import { Alert } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { useHydrated } from "@repo/ui/use-hydrated";
import { publicAsksAction, type SharingState } from "../../sharing-actions";

export function PublicAsksForm({ kidId, name, on }: { kidId: string; name: string; on: boolean }) {
  const t = useTranslations("DeedOffers.sharing");
  const [state, action, pending] = useActionState(publicAsksAction, { status: "idle" } as SharingState);
  const hydrated = useHydrated();
  return (
    <form key={state.nonce ?? "initial"} action={action} className="flex flex-col gap-3" data-testid="public-asks">
      {state.status === "error" && state.error && <Alert tone="error">{t(`errors.${state.error}`)}</Alert>}
      <input type="hidden" name="kidId" value={kidId} />
      {/* The button asks for the OTHER state; the server compares against the current one (compare-and-set). */}
      <input type="hidden" name="on" value={on ? "off" : "on"} />
      <p className="text-sm font-semibold" data-testid="public-asks-state" data-on={on ? "true" : "false"}>
        {on ? t("on", { name }) : t("off", { name })}
      </p>
      <p className="text-sm text-muted" data-testid="public-asks-note">{t("note")}</p>
      <Button type="submit" variant={on ? "secondary" : "primary"} pending={pending} disabled={!hydrated} className="self-start">
        {on ? t("turnOff") : t("turnOn")}
      </Button>
    </form>
  );
}
