"use client";
/**
 * The helper page's forms: "Post a good deed" and "Stop being a helper". Every rule is re-checked on the server; the
 * limits here (date range, lengths, preset tips) only save the helper a round trip.
 */
import { useActionState, useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { Alert } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { SelectField } from "@repo/ui/select-field";
import { TextField } from "@repo/ui/text-field";
import { useHydrated } from "@repo/ui/use-hydrated";
import { DEED_OFFER_DAY_PARTS } from "@repo/lib/deed-offers";
import { DEED_OFFER_MAX_DAYS_AHEAD, DEED_OFFER_TEXT_MAX, DEED_OFFER_WHERE_MAX, TIP_PRESETS_CENTS } from "@repo/lib/limits";
import { postOfferAction, stepDownAction, type PostState, type StepDownState } from "./actions";

export function PostOfferForm({ token, kids, deeds, minDay, maxDay }: { token: string; kids: { id: string; name: string }[]; deeds: { id: string; title: string }[]; minDay: string; maxDay: string }) {
  const t = useTranslations("Helpers.page");
  const format = useFormatter();
  const [state, action, pending] = useActionState(postOfferAction, { status: "idle" } as PostState);
  const v = state.values;
  const [choice, setChoice] = useState(v?.choice ?? "");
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
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-2 text-sm font-semibold">{t("whichDeed")}</legend>
        {deeds.map((d) => (
          <label key={d.id} className="flex items-start gap-2 rounded-lg border border-foreground/15 p-3">
            <input type="radio" name="choice" value={d.id} required defaultChecked={v?.choice === d.id} onChange={() => setChoice(d.id)} className="mt-1 size-4" />
            <span className="font-semibold">{d.title}</span>
          </label>
        ))}
        <label className="flex items-start gap-2 rounded-lg border border-foreground/15 p-3">
          <input type="radio" name="choice" value="other" required defaultChecked={v?.choice === "other"} onChange={() => setChoice("other")} className="mt-1 size-4" data-testid="choice-other" />
          <span className="font-semibold">{t("other")}</span>
        </label>
      </fieldset>
      {choice === "other" && (
        <div className="flex flex-col gap-1">
          <label htmlFor="other" className="text-sm font-semibold">
            {t("otherLabel")}
          </label>
          <textarea id="other" name="other" rows={3} maxLength={DEED_OFFER_TEXT_MAX} required defaultValue={v?.other} className="rounded-xl border border-input bg-surface px-3 py-2" />
        </div>
      )}
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-3">
        <TextField label={t("day")} name="day" type="date" required min={minDay} max={maxDay} defaultValue={v?.day ?? minDay} />
        <SelectField label={t("part")} name="part" defaultValue={v?.part ?? "any"}>
          {DEED_OFFER_DAY_PARTS.map((p) => (
            <option key={p} value={p}>
              {t(`parts.${p}`)}
            </option>
          ))}
        </SelectField>
      </div>
      <TextField label={t("where")} hint={t("whereHint")} name="where" required maxLength={DEED_OFFER_WHERE_MAX} defaultValue={v?.where ?? ""} autoComplete="off" />
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-sm font-semibold">{t("tip")}</legend>
        <div className="flex flex-wrap gap-x-5 gap-y-2">
          <label className="flex items-center gap-2">
            <input type="radio" name="tip" value="" defaultChecked={!v?.tip} className="size-4" />
            <span>{t("noTip")}</span>
          </label>
          {TIP_PRESETS_CENTS.map((c) => (
            <label key={c} className="flex items-center gap-2">
              <input type="radio" name="tip" value={String(c)} defaultChecked={v?.tip === String(c)} className="size-4" />
              <span>{format.number(c / 100, { style: "currency", currency: "USD", maximumFractionDigits: 0 })}</span>
            </label>
          ))}
        </div>
        <p className="text-sm text-muted">{t("tipNote")}</p>
      </fieldset>
      {/* Honeypot: off-screen and skipped by keyboard + screen readers; people never fill it. */}
      <div aria-hidden="true" className="absolute -left-[9999px] h-px w-px overflow-hidden">
        <label>
          Website
          <input type="text" name="company_url" tabIndex={-1} autoComplete="off" />
        </label>
      </div>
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
