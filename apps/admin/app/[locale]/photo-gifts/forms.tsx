"use client";
/**
 * Snap a Gift S5 admin queue forms: "Find it" (suggestions), the Approve / Re-price form (prefilled by "Use this"),
 * Reject and "Try adding now". Every value is re-checked on the server (actions.ts → @repo/families). Forms are
 * keyed by the action's nonce (+ the prefill) so echoed or prefilled values come back as defaults after React 19
 * resets a form.
 */
import { useActionState, useState } from "react";
import { useTranslations } from "next-intl";
import { formatCents } from "@repo/lib/format";
import { ADMIN_REJECT_REASONS, PHOTO_GIFT_RETAILERS, retailerName, type FindCandidate } from "@repo/lib/photo-gifts";
import { Alert } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { SelectField } from "@repo/ui/select-field";
import { TextField } from "@repo/ui/text-field";
import { useHydrated } from "@repo/ui/use-hydrated";
import { approveAction, findAction, rejectAction, retryAction, type ApproveState, type ApproveValues, type FindState, type RowState } from "./actions";

const FIND_IDLE: FindState = { status: "idle" };
const APPROVE_IDLE: ApproveState = { status: "idle" };
const ROW_IDLE: RowState = { status: "idle" };

export type Prefill = Partial<ApproveValues>;

/** Cents → "99.99" for a dollars field (whole cents only; never floats). */
const dollars = (cents: number) => `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;

/** Find it + the approve form for ONE waiting request. `initial` = the current listing on a re-price. */
export function RequestTools({ id, initial, mode, canFind }: { id: string; initial?: Prefill; mode: "approve" | "reprice"; canFind: boolean }) {
  const [prefill, setPrefill] = useState<{ n: number; values: Prefill }>({ n: 0, values: initial ?? {} });
  return (
    <div className="flex flex-col gap-4">
      {canFind && <FindPanel id={id} onUse={(c) => setPrefill((p) => ({ n: p.n + 1, values: { retailer: c.retailer, productUrl: c.url, title: c.title, listPrice: c.priceCents ? dollars(c.priceCents) : "", imageUrl: c.imageUrl ?? "" } }))} />}
      <ApproveForm id={id} prefill={prefill.values} prefillKey={prefill.n} mode={mode} />
    </div>
  );
}

function FindPanel({ id, onUse }: { id: string; onUse: (c: FindCandidate) => void }) {
  const t = useTranslations("PhotoGifts");
  const [state, action, pending] = useActionState(findAction, FIND_IDLE);
  const hydrated = useHydrated();
  return (
    <div className="flex flex-col gap-2" data-testid="find-panel">
      <form action={action} className="flex flex-wrap items-center gap-3">
        <input type="hidden" name="id" value={id} />
        <Button type="submit" variant="secondary" pending={pending} disabled={!hydrated}>
          {t("findIt")}
        </Button>
        <span className="text-sm text-muted">{t("findHint")}</span>
      </form>
      {state.status === "error" && state.error && <Alert tone="error">{t(`errors.${state.error}`)}</Alert>}
      {state.status === "done" && (state.candidates?.length ?? 0) === 0 && <p className="text-sm">{t("findNone")}</p>}
      {state.status === "done" && (state.candidates?.length ?? 0) > 0 && (
        <div>
          <h4 className="mb-1 text-sm font-semibold">{t("candidates")}</h4>
          <ul className="flex flex-col gap-2">
            {state.candidates!.map((c) => (
              <li key={c.url} className="flex flex-wrap items-center gap-3 rounded border border-current/20 p-2 text-sm" data-testid="candidate">
                {/* AI suggestion, plain text only. The link is shown as text (rel=noreferrer, new tab) and was checked
                    against the retailer allowlist on the server; the admin opens it to verify. */}
                <span className="font-semibold">{c.title}</span>
                <span>{retailerName(c.retailer)}</span>
                <span>{c.priceCents ? t("candidatePrice", { price: formatCents(c.priceCents) }) : t("candidateNoPrice")}</span>
                {c.inStock !== null && <span>{c.inStock ? t("inStock") : t("outOfStock")}</span>}
                <a href={c.url} target="_blank" rel="noreferrer noopener" className="break-all underline" data-testid="candidate-url">
                  {c.url}
                </a>
                <Button type="button" size="sm" variant="secondary" onClick={() => onUse(c)}>
                  {t("useThis")}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function ApproveForm({ id, prefill, prefillKey, mode }: { id: string; prefill: Prefill; prefillKey: number; mode: "approve" | "reprice" }) {
  const t = useTranslations("PhotoGifts");
  const [state, action, pending] = useActionState(approveAction, APPROVE_IDLE);
  const hydrated = useHydrated();
  // After an error, what was typed wins; otherwise the latest prefill ("Use this" / the current listing).
  const v: Prefill = state.status === "error" && state.values ? state.values : prefill;
  return (
    <form key={`${state.nonce ?? "first"}-${prefillKey}`} action={action} className="flex flex-col gap-3" data-testid="approve-form" aria-label={t(mode === "reprice" ? "repriceTitle" : "approveTitle")}>
      <h4 className="font-semibold">{t(mode === "reprice" ? "repriceTitle" : "approveTitle")}</h4>
      {state.status === "error" && state.error && <Alert tone="error">{t(`errors.${state.error}`, { detail: state.detail ?? "" })}</Alert>}
      {state.status === "done" && state.outcome && <Alert>{t(`outcomes.${state.outcome}`)}</Alert>}
      <input type="hidden" name="id" value={id} />
      <div className="grid gap-3 sm:grid-cols-2">
        <SelectField label={t("retailer")} name="retailer" required defaultValue={v.retailer ?? ""}>
          <option value="">{t("retailerChoose")}</option>
          {PHOTO_GIFT_RETAILERS.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </SelectField>
        <TextField label={t("productUrl")} name="productUrl" type="url" required maxLength={500} autoComplete="off" defaultValue={v.productUrl ?? ""} hint={t("productUrlHint")} />
        <TextField label={t("titleEn")} name="title" required minLength={2} maxLength={120} autoComplete="off" defaultValue={v.title ?? ""} />
        <TextField label={t("titleEs")} name="titleEs" maxLength={120} autoComplete="off" defaultValue={v.titleEs ?? ""} />
        <TextField label={t("listPrice")} name="listPrice" required inputMode="decimal" autoComplete="off" defaultValue={v.listPrice ?? ""} />
        <TextField label={t("taxShip")} name="taxShip" inputMode="decimal" autoComplete="off" defaultValue={v.taxShip ?? ""} />
      </div>
      <TextField label={t("imageUrl")} name="imageUrl" type="url" maxLength={1000} autoComplete="off" defaultValue={v.imageUrl ?? ""} hint={t("imageUrlHint")} />
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" name="exactMatch" value="yes" defaultChecked={v.exactMatch ?? false} className="mt-1 size-4" />
        <span>{t("exactMatch")}</span>
      </label>
      <label className="flex items-start gap-2 text-sm">
        {/* Owner: on by default. Only stored now; the Kids' favorites list is a later slice. */}
        <input type="checkbox" name="shareFavorite" value="yes" defaultChecked={v.shareFavorite ?? true} className="mt-1 size-4" />
        <span>{t("shareFavorite")}</span>
      </label>
      <Button type="submit" pending={pending} disabled={!hydrated} className="self-start">
        {t("approve")}
      </Button>
    </form>
  );
}

export function RejectForm({ id }: { id: string }) {
  const t = useTranslations("PhotoGifts");
  const [state, action, pending] = useActionState(rejectAction, ROW_IDLE);
  const hydrated = useHydrated();
  return (
    <form key={state.nonce ?? "first"} action={action} className="flex flex-wrap items-end gap-3" data-testid="reject-form" aria-label={t("rejectTitle")}>
      {state.status === "error" && state.error && <Alert tone="error">{t(`errors.${state.error}`)}</Alert>}
      <input type="hidden" name="id" value={id} />
      <SelectField label={t("reason")} name="reason" required defaultValue="">
        <option value="">{t("retailerChoose")}</option>
        {ADMIN_REJECT_REASONS.map((r) => (
          <option key={r} value={r}>
            {t(`reasons.${r}`)}
          </option>
        ))}
      </SelectField>
      <Button type="submit" variant="secondary" pending={pending} disabled={!hydrated}>
        {t("reject")}
      </Button>
    </form>
  );
}

export function RetryButton({ id }: { id: string }) {
  const t = useTranslations("PhotoGifts");
  const [state, action, pending] = useActionState(retryAction, ROW_IDLE);
  const hydrated = useHydrated();
  return (
    <form action={action} className="flex flex-col gap-2" data-testid="retry-form">
      {state.status === "done" && state.outcome && <Alert>{t(`outcomes.${state.outcome}`)}</Alert>}
      <input type="hidden" name="id" value={id} />
      <Button type="submit" variant="secondary" pending={pending} disabled={!hydrated} className="self-start">
        {t("retry")}
      </Button>
    </form>
  );
}
