"use client";
/**
 * "Toys to check" forms: upload the list, confirm one toy, set one aside. The browser never decides the store or the
 * picture (the server uses its saved row); the ticks are never pre-ticked.
 */
import { useActionState, useState } from "react";
import { useTranslations } from "next-intl";
import type { ToyView } from "@repo/families/shop-candidates"; // type only: that module is server-only
import { centsToInput, formatCents } from "@repo/lib/format";
import { PHOTO_AI_AGE_GRADES, PHOTO_GIFT_TITLE_MAX, PRODUCT_URL_MAX, retailerName } from "@repo/lib/photo-gifts";
import { TOY_LIST_MAX_BYTES } from "@repo/lib/toy-list";
import { Alert } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { SelectField } from "@repo/ui/select-field";
import { TextField } from "@repo/ui/text-field";
import { useHydrated } from "@repo/ui/use-hydrated";
import { asideAction, publishToyAction, uploadToysAction, type AsideState, type PublishState, type UploadState } from "./actions";

const UPLOAD_IDLE: UploadState = { status: "idle" };
const PUBLISH_IDLE: PublishState = { status: "idle" };
const ASIDE_IDLE: AsideState = { status: "idle" };

/** `startOpen` only counts for the first render: the panel must not close over its own "Done" message after an upload. */
export function UploadForm({ startOpen }: { startOpen: boolean }) {
  const t = useTranslations("ToyList");
  const [open, setOpen] = useState(startOpen);
  const [state, action, pending] = useActionState(uploadToysAction, UPLOAD_IDLE);
  const hydrated = useHydrated();
  return (
    <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
    <summary className="min-h-11 cursor-pointer py-2 text-lg font-semibold">{t("uploadTitle")}</summary>
    <p className="mb-3 text-sm text-muted">{t("uploadIntro")}</p>
    <form action={action} className="flex flex-col gap-3" data-testid="toy-upload">
      {state.status === "error" && state.error && <Alert tone="error">{t(`uploadErrors.${state.error}`)}</Alert>}
      {state.status === "done" && (
        <Alert>
          <span data-testid="toy-upload-done">{t("uploadDone", { added: state.added ?? 0, updated: state.updated ?? 0 })}</span>
          {(state.skippedLines?.length ?? 0) > 0 && <> {t("uploadSkipped", { lines: state.skippedLines!.join(", ") })}</>}
        </Alert>
      )}
      {/* Too big is said here, before sending: Next itself refuses a request over 1 MB with a plain error page. */}
      <TextField label={t("file")} name="file" type="file" accept=".csv,text/csv" required hint={t("fileHint")} onChange={(e) => e.currentTarget.setCustomValidity((e.currentTarget.files?.[0]?.size ?? 0) > TOY_LIST_MAX_BYTES ? t("uploadErrors.tooBig") : "")} />
      <Button type="submit" variant="secondary" pending={pending} disabled={!hydrated} className="self-start">
        {t("upload")}
      </Button>
    </form>
    </details>
  );
}

/** Cut a long store title at a word, so the name box starts with something the form accepts. */
const shortName = (s: string) => (s.length <= PHOTO_GIFT_TITLE_MAX ? s : s.slice(0, PHOTO_GIFT_TITLE_MAX).replace(/[\s,]+\S*$/, ""));

export function PublishForm({ toy }: { toy: ToyView }) {
  const t = useTranslations("ToyList");
  const ts = useTranslations("Shop");
  const tp = useTranslations("PhotoGifts");
  const [state, action, pending] = useActionState(publishToyAction, PUBLISH_IDLE);
  const hydrated = useHydrated();
  if (state.status === "done") {
    return (
      <Alert>
        <span data-testid="toy-added">{ts("added", { price: formatCents(state.priceCents ?? 0) })}</span>
        {state.pictureFailed && <> {t("pictureFailed")}</>}
      </Alert>
    );
  }
  const v = state.values; // what was typed, after an error (React 19 empties a form after its action)
  const store = retailerName(toy.retailer);
  return (
    <form key={state.nonce ?? "first"} action={action} className="flex flex-col gap-3" data-testid="toy-form" aria-label={toy.name}>
      {state.status === "error" && state.error && (
        <Alert tone="error">
          <span data-testid="toy-error" data-error={state.error}>
            {state.error === "changed" || state.error === "invalid" ? t(`errors.${state.error}`) : ts(`errors.${state.error}`, { detail: "", name: "" })}
          </span>
        </Alert>
      )}
      <input type="hidden" name="id" value={toy.id} />
      {!toy.productUrl && <TextField label={t("link", { store })} name="productUrl" type="url" required maxLength={PRODUCT_URL_MAX} autoComplete="off" defaultValue={v?.productUrl ?? ""} hint={t("linkHint")} />}
      <TextField label={t("name")} name="title" required minLength={2} maxLength={PHOTO_GIFT_TITLE_MAX} autoComplete="off" defaultValue={v?.title ?? shortName(toy.name)} />
      <div className="grid gap-3 sm:grid-cols-3">
        <TextField label={tp("listPrice")} name="listPrice" required inputMode="decimal" autoComplete="off" defaultValue={v?.listPrice ?? (toy.priceCents ? centsToInput(toy.priceCents) : "")} />
        <TextField label={tp("taxShipOptional")} name="taxShip" inputMode="decimal" autoComplete="off" defaultValue={v?.taxShip ?? ""} />
        <SelectField label={t("age")} name="ageGrade" defaultValue={v?.ageGrade ?? toy.ageGrade}>
          {PHOTO_AI_AGE_GRADES.map((a) => (
            <option key={a} value={a}>
              {ts(`ages.${a}`)}
            </option>
          ))}
        </SelectField>
      </div>
      {toy.hasPicture && (
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" name="usePicture" value="yes" defaultChecked={v?.usePicture ?? false} className="mt-1 size-4" />
          <span>{t("usePicture", { store })}</span>
        </label>
      )}
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" name="checked" value="yes" required defaultChecked={v?.checked ?? false} className="mt-1 size-4" />
        <span>{t("oneCheck", { store })}</span>
      </label>
      <Button type="submit" pending={pending} disabled={!hydrated} className="self-start">
        {ts("add")}
      </Button>
    </form>
  );
}

export function AsideButton({ id, back }: { id: string; back: boolean }) {
  const t = useTranslations("ToyList");
  const [state, action, pending] = useActionState(asideAction, ASIDE_IDLE);
  const hydrated = useHydrated();
  if (state.status === "done") return <p role="status" className="text-sm font-semibold" data-testid="toy-moved">{t(back ? "broughtBack" : "setAsideDone")}</p>;
  return (
    <form action={action} className="flex flex-col gap-2" data-testid="toy-aside">
      {state.status === "error" && <Alert tone="error">{t("errors.changed")}</Alert>}
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="aside" value={back ? "no" : "yes"} />
      <Button type="submit" size="sm" variant="secondary" pending={pending} disabled={!hydrated} className="self-start">
        {t(back ? "bringBack" : "setAside")}
      </Button>
    </form>
  );
}
