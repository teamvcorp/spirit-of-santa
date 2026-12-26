"use client";
/**
 * Snap a Gift S5 admin queue forms: "Find it" (suggestions), the Approve / Re-price form (prefilled by "Use this"),
 * Reject and "Try adding now". Every value is re-checked on the server (actions.ts → @repo/families). Forms are
 * keyed by the action's nonce (+ the prefill) so echoed or prefilled values come back as defaults after React 19
 * resets a form.
 *
 * S5 review: "Use this" NEVER fills the price. The page price comes from text on a web page the AI read (reviews,
 * Q&A…), so it is untrusted: it is shown as a hint next to the empty price box and the admin types the price after
 * checking the retailer page. The form also carries the mode it was rendered for (+ the item a re-price replaces), and
 * the 3 required attestations (age-suitable, not a blocked category, CPSC recall check date). Never pre-ticked.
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

/** `priceHint` = the page price Find it read (cents): shown as a hint only, never put in the price box. */
export type Prefill = Partial<ApproveValues> & { priceHint?: number | null };

/** Find it + the approve form for ONE waiting request. `initial` = the current listing on a re-price. */
export function RequestTools({ id, initial, mode, canFind, seenItemId, upc }: { id: string; initial?: Prefill; mode: "approve" | "reprice"; canFind: boolean; seenItemId?: string; /** the request's checked barcode number, for DISPLAY in the tick's label only */ upc?: string }) {
  const [prefill, setPrefill] = useState<{ n: number; values: Prefill }>({ n: 0, values: initial ?? {} });
  return (
    <div className="flex flex-col gap-4">
      {canFind && <FindPanel id={id} onUse={(c) => setPrefill((p) => ({ n: p.n + 1, values: { retailer: c.retailer, productUrl: c.url, title: c.title, listPrice: "", priceHint: c.priceCents, imageUrl: c.imageUrl ?? "" } }))} />}
      <ApproveForm id={id} prefill={prefill.values} prefillKey={prefill.n} mode={mode} seenItemId={seenItemId} upc={upc} />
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
      {/* Barcode database (UPCitemdb): third-party words, plain text, a HINT for the admin's own check. */}
      {state.status !== "idle" && state.barcode && (
        <p className="text-sm font-semibold" data-testid="barcode-says" data-found={state.barcode === "notFound" ? "no" : "yes"}>
          {state.barcode === "notFound" ? t("barcodeUnknown") : t("barcodeSays", { product: [state.barcode.brand, state.barcode.title].filter(Boolean).join(" ") })}
        </p>
      )}
      {state.status === "done" && <CandidateList candidates={state.candidates ?? []} onUse={onUse} />}
    </div>
  );
}

/**
 * The checked "Find it" suggestions with a "Use this" button each. Shared with the Elf Shop's "Add to shop" (S6).
 * Plain text only; every link passed the retailer allowlist on the server; the admin opens it to verify.
 */
export function CandidateList({ candidates, onUse }: { candidates: FindCandidate[]; onUse: (c: FindCandidate) => void }) {
  const t = useTranslations("PhotoGifts");
  if (candidates.length === 0) return <p className="text-sm">{t("findNone")}</p>;
  return (
        <div>
          <h4 className="mb-1 text-sm font-semibold">{t("candidates")}</h4>
          <ul className="flex flex-col gap-2">
            {candidates.map((c) => (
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
  );
}

function ApproveForm({ id, prefill, prefillKey, mode, seenItemId, upc }: { id: string; prefill: Prefill; prefillKey: number; mode: "approve" | "reprice"; seenItemId?: string; upc?: string }) {
  const t = useTranslations("PhotoGifts");
  const [state, action, pending] = useActionState(approveAction, APPROVE_IDLE);
  const hydrated = useHydrated();
  // After an error, what was typed wins; otherwise the latest prefill ("Use this" / the current listing).
  const v: Prefill = state.status === "error" && state.values ? state.values : prefill;
  const hint = prefill.priceHint ? t("pageSaid", { price: formatCents(prefill.priceHint) }) : undefined;
  return (
    <form key={`${state.nonce ?? "first"}-${prefillKey}`} action={action} className="flex flex-col gap-3" data-testid="approve-form" aria-label={t(mode === "reprice" ? "repriceTitle" : "approveTitle")}>
      <h4 className="font-semibold">{t(mode === "reprice" ? "repriceTitle" : "approveTitle")}</h4>
      {state.status === "error" && state.error && <Alert tone="error">{t(`errors.${state.error}`, { detail: state.detail ?? "" })}</Alert>}
      {state.status === "done" && state.outcome && <Alert>{t(`outcomes.${state.outcome}`)}</Alert>}
      {/* Only the results the admin did not expect get a note ("bound" is what the tick asked for; "none" = not ticked). */}
      {state.status === "done" && state.barcodeBound && state.barcodeBound !== "none" && state.barcodeBound !== "bound" && (
        <Alert>
          <span data-testid="barcode-bound" data-outcome={state.barcodeBound}>
            {t(`barcodeBound.${state.barcodeBound}`)}
          </span>
        </Alert>
      )}
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="mode" value={mode} />
      {seenItemId && <input type="hidden" name="seenItemId" value={seenItemId} />}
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
        <TextField label={t("listPrice")} name="listPrice" required inputMode="decimal" autoComplete="off" defaultValue={v.listPrice ?? ""} hint={hint} data-testid="list-price" />
        <TextField label={t("taxShip")} name="taxShip" inputMode="decimal" autoComplete="off" defaultValue={v.taxShip ?? ""} />
      </div>
      <TextField label={t("imageUrl")} name="imageUrl" type="url" maxLength={1000} autoComplete="off" defaultValue={v.imageUrl ?? ""} hint={t("imageUrlHint")} />
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" name="exactMatch" value="yes" defaultChecked={v.exactMatch ?? false} className="mt-1 size-4" />
        <span>{t("exactMatch")}</span>
      </label>
      <label className="flex items-start gap-2 text-sm">
        {/* Owner: on by default. S6: shares the product's ONE public listing (created or reused); un-share it on /shop. */}
        <input type="checkbox" name="shareFavorite" value="yes" defaultChecked={v.shareFavorite ?? true} className="mt-1 size-4" />
        <span>{t("shareFavorite")}</span>
      </label>
      {/* Barcode on the Elf Shop item (docs/plans/upc-match.md). Shown only for a first approval of a request that has a
          checked barcode. NEVER pre-ticked: it is the admin's own statement that the number belongs to this exact
          product. The number in the label is for reading only; the box sends "yes" and the server takes the number
          from the stored request. */}
      {upc && mode === "approve" && (
        <label className="flex items-start gap-2 text-sm" data-testid="bind-barcode">
          <input type="checkbox" name="bindBarcode" value="yes" defaultChecked={v.bindBarcode ?? false} className="mt-1 size-4" />
          <span>{t("bindBarcode", { upc })}</span>
        </label>
      )}
      <fieldset className="flex flex-col gap-2 rounded border border-current/20 p-3" data-testid="attestations">
        <legend className="px-1 text-sm font-semibold">{t("checksTitle")}</legend>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" name="ageSuitable" value="yes" required defaultChecked={v.ageSuitable ?? false} className="mt-1 size-4" />
          <span>{t("ageSuitable")}</span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" name="notBlocked" value="yes" required defaultChecked={v.notBlocked ?? false} className="mt-1 size-4" />
          <span>{t("notBlocked")}</span>
        </label>
        <TextField label={t("recallCheckedOn")} name="recallCheckedOn" type="date" required defaultValue={v.recallCheckedOn ?? ""} hint={t("recallHint")} />
      </fieldset>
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
