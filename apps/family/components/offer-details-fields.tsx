"use client";
/**
 * The "describe a good deed" fields shared by the helper page (/h/<token>, deed helpers H2) and the public "Ask for a
 * good deed" form (/k/<token>, H3): which deed (catalog or "Other"), the day + part of day, the place, and an optional
 * suggested tip ("Tips are never required"). ONE component so both forms send the same field names the server maps
 * (choice, other, day, part, where, tip) and keep the same limits. Every rule is re-checked on the server
 * (publicRequestInputSchema / helperOfferInputSchema); the limits here only save a round trip.
 * Labels come from the caller (each page has its own wording, e.g. the public form says "a public place").
 */
import { useState } from "react";
import { useFormatter } from "next-intl";
import { SelectField } from "@repo/ui/select-field";
import { TextField } from "@repo/ui/text-field";
import { DEED_OFFER_DAY_PARTS, type DeedOfferDayPart } from "@repo/lib/deed-offers";
import { DEED_OFFER_TEXT_MAX, DEED_OFFER_WHERE_MAX, TIP_PRESETS_CENTS } from "@repo/lib/limits";

export type OfferDetailsLabels = {
  whichDeed: string;
  other: string;
  otherLabel: string;
  day: string;
  part: string;
  parts: Record<DeedOfferDayPart, string>;
  where: string;
  whereHint: string;
  tip: string;
  noTip: string;
  tipNote: string;
};

/** What was typed, echoed back after an error (React 19 resets a form after its action). */
export type OfferDetailsValues = { choice: string; other: string; day: string; part: string; where: string; tip: string };

export function OfferDetailsFields({
  labels,
  deeds,
  minDay,
  maxDay,
  values,
}: {
  labels: OfferDetailsLabels;
  deeds: { id: string; title: string }[];
  minDay: string;
  maxDay: string;
  values?: OfferDetailsValues;
}) {
  const format = useFormatter();
  const v = values;
  const [choice, setChoice] = useState(v?.choice ?? "");
  return (
    <>
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-2 text-sm font-semibold">{labels.whichDeed}</legend>
        {deeds.map((d) => (
          <label key={d.id} className="flex items-start gap-2 rounded-lg border border-foreground/15 p-3">
            <input type="radio" name="choice" value={d.id} required defaultChecked={v?.choice === d.id} onChange={() => setChoice(d.id)} className="mt-1 size-4" />
            <span className="font-semibold">{d.title}</span>
          </label>
        ))}
        <label className="flex items-start gap-2 rounded-lg border border-foreground/15 p-3">
          <input type="radio" name="choice" value="other" required defaultChecked={v?.choice === "other"} onChange={() => setChoice("other")} className="mt-1 size-4" data-testid="choice-other" />
          <span className="font-semibold">{labels.other}</span>
        </label>
      </fieldset>
      {choice === "other" && (
        <div className="flex flex-col gap-1">
          <label htmlFor="offer-other" className="text-sm font-semibold">
            {labels.otherLabel}
          </label>
          <textarea id="offer-other" name="other" rows={3} maxLength={DEED_OFFER_TEXT_MAX} required defaultValue={v?.other} className="rounded-xl border border-input bg-surface px-3 py-2" />
        </div>
      )}
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-3">
        <TextField label={labels.day} name="day" type="date" required min={minDay} max={maxDay} defaultValue={v?.day ?? minDay} />
        <SelectField label={labels.part} name="part" defaultValue={v?.part ?? "any"}>
          {DEED_OFFER_DAY_PARTS.map((p) => (
            <option key={p} value={p}>
              {labels.parts[p]}
            </option>
          ))}
        </SelectField>
      </div>
      <TextField label={labels.where} hint={labels.whereHint} name="where" required maxLength={DEED_OFFER_WHERE_MAX} defaultValue={v?.where ?? ""} autoComplete="off" />
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-sm font-semibold">{labels.tip}</legend>
        <div className="flex flex-wrap gap-x-5 gap-y-2">
          <label className="flex items-center gap-2">
            <input type="radio" name="tip" value="" defaultChecked={!v?.tip} className="size-4" />
            <span>{labels.noTip}</span>
          </label>
          {TIP_PRESETS_CENTS.map((c) => (
            <label key={c} className="flex items-center gap-2">
              <input type="radio" name="tip" value={String(c)} defaultChecked={v?.tip === String(c)} className="size-4" />
              <span>{format.number(c / 100, { style: "currency", currency: "USD", maximumFractionDigits: 0 })}</span>
            </label>
          ))}
        </div>
        <p className="text-sm text-muted">{labels.tipNote}</p>
      </fieldset>
    </>
  );
}

/** The honeypot both public forms carry: off-screen, skipped by keyboard + screen readers; people never fill it. */
export function HoneypotField() {
  return (
    <div aria-hidden="true" className="absolute -left-[9999px] h-px w-px overflow-hidden">
      <label>
        Website
        <input type="text" name="company_url" tabIndex={-1} autoComplete="off" />
      </label>
    </div>
  );
}
