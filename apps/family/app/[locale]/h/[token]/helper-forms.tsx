"use client";
/**
 * The helper page's forms: "Post a good deed" and "Stop being a helper". Every rule is re-checked on the server; the
 * limits here (date range, lengths, preset tips) only save the helper a round trip. The deed/day/place/tip fields are
 * the shared OfferDetailsFields (H3: the public "Ask for a good deed" form uses the same component).
 */
import { useActionState } from "react";
import { useTranslations } from "next-intl";
import { Alert } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { useHydrated } from "@repo/ui/use-hydrated";
import { DEED_OFFER_MAX_DAYS_AHEAD } from "@repo/lib/limits";
import { HoneypotField, OfferDetailsFields } from "../../../../components/offer-details-fields";
import { postOfferAction, stepDownAction, type PostState, type StepDownState } from "./actions";

export function PostOfferForm({ token, kids, deeds, minDay, maxDay }: { token: string; kids: { id: string; name: string }[]; deeds: { id: string; title: string }[]; minDay: string; maxDay: string }) {
  const t = useTranslations("Helpers.page");
  const [state, action, pending] = useActionState(postOfferAction, { status: "idle" } as PostState);
  const v = state.values;
  const hydrated = useHydrated();
  return (
    <form key={state.nonce ?? "initial"} action={action} className="flex flex-col gap-4" data-testid="post-offer">
      {state.status === "done" && <Alert>{t("posted")}</Alert>}
      {state.status === "error" && state.error && <Alert tone="error">{t(`errors.${state.error}`, { days: DEED_OFFER_MAX_DAYS_AHEAD })}</Alert>}
      <input type="hidden" name="token" value={token} />
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-2 text-sm font-semibold">{t("whichKids")}</legend>
        <div className="flex flex-wrap gap-x-5 gap-y-2">
          {kids.map((k) => (
            <label key={k.id} className="flex items-center gap-2">
              {/* One child: ticked for them. Several: the helper picks. */}
              <input type="checkbox" name="kidIds" value={k.id} defaultChecked={v ? v.kidIds.includes(k.id) : kids.length === 1} className="size-5" />
              <span>{k.name}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <OfferDetailsFields
        labels={{
          whichDeed: t("whichDeed"),
          other: t("other"),
          otherLabel: t("otherLabel"),
          day: t("day"),
          part: t("part"),
          parts: { morning: t("parts.morning"), afternoon: t("parts.afternoon"), evening: t("parts.evening"), any: t("parts.any") },
          where: t("where"),
          whereHint: t("whereHint"),
          tip: t("tip"),
          noTip: t("noTip"),
          tipNote: t("tipNote"),
        }}
        deeds={deeds}
        minDay={minDay}
        maxDay={maxDay}
        values={v}
      />
      <HoneypotField />
      <Button type="submit" pending={pending} disabled={!hydrated} className="self-start">
        {t("post")}
      </Button>
    </form>
  );
}

export function StepDownForm({ token }: { token: string }) {
  const t = useTranslations("Helpers.page");
  const [state, action, pending] = useActionState(stepDownAction, { status: "idle" } as StepDownState);
  const hydrated = useHydrated();
  if (state.status === "done") return <Alert>{t("stopped")}</Alert>;
  return (
    <form action={action} className="flex flex-col gap-2" data-testid="step-down">
      {state.status === "error" && <Alert tone="error">{t("errors.linkDead")}</Alert>}
      <input type="hidden" name="token" value={token} />
      <p className="text-sm text-muted">{t("stopNote")}</p>
      <Button type="submit" variant="secondary" pending={pending} disabled={!hydrated} className="self-start">
        {t("stop")}
      </Button>
    </form>
  );
}
