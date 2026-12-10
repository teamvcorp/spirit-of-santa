"use client";
/**
 * Deed helpers H3: the "Ask for a good deed" form on a child's /k/ page. An adult asks; the PARENT decides and contacts
 * them; the child is never contacted. Fields: name, email (required), phone (optional, US), the deed fields shared with
 * the helper page, the REQUIRED ticks ("the parent will see my contact details", "I'm 18 or older"), and the news box
 * PRE-TICKED with the owner's disclosure (untickable; asking works the same either way).
 */
import { useActionState } from "react";
import { useTranslations } from "next-intl";
import { LocaleField } from "@repo/auth/forms";
import { DEED_OFFER_MAX_DAYS_AHEAD, REQUESTER_NAME_MAX } from "@repo/lib/limits";
import { Alert } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { TextField } from "@repo/ui/text-field";
import { useHydrated } from "@repo/ui/use-hydrated";
import { HoneypotField, OfferDetailsFields } from "../../../../components/offer-details-fields";
import { askDeedAction, type AskState } from "./request-actions";

export function RequestForm({ token, deeds, minDay, maxDay }: { token: string; deeds: { id: string; title: string }[]; minDay: string; maxDay: string }) {
  const t = useTranslations("DeedRequest");
  const [state, action, pending] = useActionState(askDeedAction, { status: "idle" } as AskState);
  const hydrated = useHydrated();
  // Sent: show the "check your email" note instead of the form (the same note whatever happened behind it).
  if (state.status === "sent") return <Alert>{t("sent")}</Alert>;
  const v = state.values;
  return (
    <form key={state.nonce ?? "initial"} action={action} className="flex flex-col gap-4" data-testid="ask-deed">
      {state.status === "error" && state.error && <Alert tone="error">{t(`errors.${state.error}`, { days: DEED_OFFER_MAX_DAYS_AHEAD })}</Alert>}
      <p className="rounded-lg border border-foreground/15 p-3 text-sm" data-testid="ask-safety">
        {t("safety")}
      </p>
      <LocaleField />
      <input type="hidden" name="token" value={token} />
      <TextField label={t("name")} name="name" required maxLength={REQUESTER_NAME_MAX} autoComplete="name" defaultValue={v?.name ?? ""} />
      <TextField label={t("email")} name="email" type="email" required maxLength={254} autoComplete="email" defaultValue={v?.email ?? ""} />
      <label className="-mt-2 flex items-start gap-3">
        <input type="checkbox" name="news" value="on" defaultChecked={v ? v.news : true} className="mt-1 size-5 shrink-0" data-testid="ask-news" />
        <span className="text-sm">
          <span>{t("news")}</span>
          <span className="block text-muted">{t("newsNote")}</span>
        </span>
      </label>
      <TextField label={t("phone")} hint={t("phoneHint")} name="phone" type="tel" maxLength={25} autoComplete="tel" defaultValue={v?.phone ?? ""} />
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
      <label className="flex items-start gap-3">
        <input type="checkbox" name="agree" value="on" required defaultChecked={v?.agree ?? false} className="mt-1 size-5 shrink-0" data-testid="ask-agree" />
        <span>{t("agree")}</span>
      </label>
      <label className="flex items-start gap-3">
        <input type="checkbox" name="adult" value="on" required defaultChecked={v?.adult ?? false} className="mt-1 size-5 shrink-0" data-testid="ask-adult" />
        <span>{t("adult")}</span>
      </label>
      <HoneypotField />
      <Button type="submit" pending={pending} disabled={!hydrated} className="self-start">
        {t("submit")}
      </Button>
    </form>
  );
}
