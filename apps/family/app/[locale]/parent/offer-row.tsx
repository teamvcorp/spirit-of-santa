"use client";
/**
 * Deed helpers H1: one good-deed offer waiting for the parent (parent area, behind the PIN). The page formats every
 * line on the SERVER and passes plain strings; React escapes them (a stranger's name or place can't inject HTML).
 * Two tiny forms (Yes / No) post to decideOfferAction, which re-checks everything.
 */
import { useActionState } from "react";
import { useTranslations } from "next-intl";
import { Alert } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { useHydrated } from "@repo/ui/use-hydrated";
import { decideOfferAction, type OfferDecideState } from "./offer-actions";

const INITIAL: OfferDecideState = { status: "idle" };

export function OfferRow({ id, lines, notes = [] }: { id: string; lines: string[]; notes?: string[] }) {
  const t = useTranslations("DeedOffers.parent");
  const [state, action, pending] = useActionState(decideOfferAction, INITIAL);
  const hydrated = useHydrated();
  return (
    <li className="flex flex-col gap-2" data-testid="deed-offer" data-id={id}>
      <ul className="flex flex-col gap-1 text-sm">
        {lines.map((line, i) => (
          <li key={i}>{line}</li>
        ))}
      </ul>
      {notes.map((n, i) => (
        <p key={i} className="text-sm text-muted">
          {n}
        </p>
      ))}
      {state.status === "error" && state.error && <Alert tone="error">{t(`errors.${state.error}`)}</Alert>}
      <form key={state.nonce ?? "initial"} action={action} className="flex flex-wrap gap-2">
        <input type="hidden" name="id" value={id} />
        <Button type="submit" name="answer" value="yes" variant="primary" pending={pending} disabled={!hydrated} data-testid="offer-yes">
          {t("yes")}
        </Button>
        <Button type="submit" name="answer" value="no" variant="secondary" pending={pending} disabled={!hydrated} data-testid="offer-no">
          {t("no")}
        </Button>
      </form>
    </li>
  );
}
