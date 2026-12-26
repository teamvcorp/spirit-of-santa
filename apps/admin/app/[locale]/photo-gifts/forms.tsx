"use client";
/**
 * Snap a Gift admin queue forms: "Buy from this store" (the saved search results, one confirm), the long Approve /
 * Re-price form ("Enter it myself"), Reject and "Try adding now". Every value is re-checked on the server (actions.ts → @repo/families). Forms are
 * keyed by the action's nonce (+ the prefill) so echoed or prefilled values come back as defaults after React 19
 * resets a form.
 *
 * S5 review, long form: "Use this" / "Not exactly this" NEVER fills the price (BuyForm does, see there). The page price comes from text on a web page the AI read (reviews,
 * Q&A…), so it is untrusted: it is shown as a hint next to the empty price box and the admin types the price after
 * checking the retailer page. The form also carries the mode it was rendered for (+ the item a re-price replaces), and
 * the 3 required attestations (age-suitable, not a blocked category, CPSC recall check date). Never pre-ticked.
 */
import { useRouter } from "next/navigation";
import { useActionState, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import type { SearchView } from "@repo/families/photo-gift-admin"; // type only: that module is server-only
import { formatCents } from "@repo/lib/format";
import { ADMIN_REJECT_REASONS, PHOTO_GIFT_RETAILERS, retailerName, type FindCandidate } from "@repo/lib/photo-gifts";
import { Alert } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { SelectField } from "@repo/ui/select-field";
import { TextField } from "@repo/ui/text-field";
import { useHydrated } from "@repo/ui/use-hydrated";
import { approveAction, buyAction, findAction, rejectAction, retryAction, type ApproveState, type ApproveValues, type BuyState, type FindState, type RowState } from "./actions";

const FIND_IDLE: FindState = { status: "idle" };
const BUY_IDLE: BuyState = { status: "idle" };
const APPROVE_IDLE: ApproveState = { status: "idle" };
const ROW_IDLE: RowState = { status: "idle" };

/** `priceHint` = the page price Find it read (cents): shown as a hint only, never put in the price box. */
export type Prefill = Partial<ApproveValues> & { priceHint?: number | null };

/**
 * One waiting request. Normal way (owner 2026-12-26): the store search already ran by itself, the admin picks the store
 * and confirms. "Enter it myself" keeps the long form for a close match, a product the search missed, or no results.
 * `initial` = the current listing on a re-price (long form only).
 */
export function RequestTools({ id, initial, mode, canFind, seenItemId, upc, search }: { id: string; initial?: Prefill; mode: "approve" | "reprice"; canFind: boolean; seenItemId?: string; /** the request's checked barcode number, for DISPLAY in the tick's label only */ upc?: string; search?: SearchView }) {
  const t = useTranslations("PhotoGifts");
  const [prefill, setPrefill] = useState<{ n: number; values: Prefill }>({ n: 0, values: initial ?? {} });
  const [manual, setManual] = useState(false);
  const form = <ApproveForm id={id} prefill={prefill.values} prefillKey={prefill.n} mode={mode} seenItemId={seenItemId} upc={upc} />;
  if (mode === "reprice" || !canFind || !search) return form;
  const edit = (c: FindCandidate) => {
    setPrefill((p) => ({ n: p.n + 1, values: { retailer: c.retailer, productUrl: c.url, title: c.title, listPrice: "", priceHint: c.priceCents, imageUrl: c.imageUrl ?? "" } }));
    setManual(true);
  };
  return (
    <div className="flex flex-col gap-4">
      {search.state !== "done" && search.candidates.length === 0 && (
        <p role="status" className="text-sm font-semibold" data-testid="searching">
          {t("searching")}
        </p>
      )}
      {search.candidates.length > 0 && <BuyForm key={search.candidates.map((c) => c.url).join()} id={id} candidates={search.candidates} hasBarcode={!!upc} onEdit={edit} />}
      {search.state === "done" && <SearchAgain id={id} search={search} />}
      <details open={manual} onToggle={(e) => setManual(e.currentTarget.open)} data-testid="manual">
        <summary className="min-h-11 cursor-pointer py-2 text-sm font-semibold">{t("manual")}</summary>
        {form}
      </details>
    </div>
  );
}

/**
 * Pick the store, check the price, one tick, one button. The browser sends the chosen result's LINK, the two amounts
 * and the tick; the server takes store, name and picture from its own saved result (buyFromStore).
 * The price box starts with the price the search read on the page. That is web text, so it can be wrong or old: the admin
 * compares it with the store page (link next to it) before confirming.
 */
function BuyForm({ id, candidates, hasBarcode, onEdit }: { id: string; candidates: FindCandidate[]; hasBarcode: boolean; onEdit: (c: FindCandidate) => void }) {
  const t = useTranslations("PhotoGifts");
  const [state, action, pending] = useActionState(buyAction, BUY_IDLE);
  const hydrated = useHydrated();
  const [url, setUrl] = useState((candidates.find((c) => c.inStock !== false) ?? candidates[0]!).url); // best match that isn't sold out
  const chosen = candidates.find((c) => c.url === url) ?? candidates[0]!;
  // After an error what was typed wins, but only for the store it was typed for.
  const typed = state.status === "error" && state.values?.url === chosen.url ? state.values : undefined;
  return (
    <form action={action} className="flex flex-col gap-3" data-testid="buy-form" aria-label={t("buyTitle")}>
      {state.status === "error" && state.error && <Alert tone="error">{t(`errors.${state.error}`, { detail: "" })}</Alert>}
      {state.status === "done" && state.outcome && <Alert>{t(`outcomes.${state.outcome}`)}</Alert>}
      <input type="hidden" name="id" value={id} />
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-sm font-semibold">{t("buyTitle")}</legend>
        {candidates.map((c) => (
          <div key={c.url} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded border border-current/20 p-3 text-sm" data-testid="store-option" data-retailer={c.retailer}>
            {/* Plain text from the web search; the link passed the retailer allowlist on the server. */}
            <label className="flex min-h-11 grow cursor-pointer items-center gap-3">
              <input type="radio" name="url" value={c.url} checked={c.url === chosen.url} onChange={() => setUrl(c.url)} className="size-5" />
              <span>
                <span className="font-semibold">{retailerName(c.retailer)}</span>
                {" · "}
                {c.priceCents ? formatCents(c.priceCents) : t("candidateNoPrice")}
                {c.inStock !== null && <> · {c.inStock ? t("inStock") : t("outOfStock")}</>}
                <span className="block">{c.title}</span>
              </span>
            </label>
            <a href={c.url} target="_blank" rel="noreferrer noopener" className="inline-flex min-h-11 items-center underline" data-testid="candidate-url">
              {t("openPage")}
            </a>
          </div>
        ))}
      </fieldset>
      {/* Keyed by the store + the answer: another store brings its own price; React 19 resets a form after its action. */}
      <div key={`${chosen.url}-${state.nonce ?? "first"}`} className="flex flex-col gap-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <TextField label={t("listPrice")} name="listPrice" required inputMode="decimal" autoComplete="off" defaultValue={typed?.listPrice ?? (chosen.priceCents ? (chosen.priceCents / 100).toFixed(2) : "")} hint={t(chosen.priceCents ? "priceFilled" : "priceMissing")} />
          <TextField label={t("taxShipOptional")} name="taxShip" inputMode="decimal" autoComplete="off" defaultValue={typed?.taxShip ?? ""} />
        </div>
        {/* One tick, never pre-ticked: it is the admin's own statement (age, allowed, no recall, exact product). */}
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" name="checked" value="yes" required defaultChecked={typed?.checked ?? false} className="mt-1 size-5 shrink-0" />
          <span>
            {t("oneCheck")} {hasBarcode && t("oneCheckBarcode")}{" "}
            <a href="https://www.cpsc.gov/Recalls" target="_blank" rel="noreferrer noopener" className="underline">
              cpsc.gov/Recalls
            </a>
          </span>
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" pending={pending} disabled={!hydrated}>
          {t("buyFrom", { store: retailerName(chosen.retailer) })}
        </Button>
        <Button type="button" variant="secondary" disabled={!hydrated} onClick={() => onEdit(chosen)}>
          {t("notExact")}
        </Button>
      </div>
    </form>
  );
}

/** What the last search said when it found nothing, and the button to run it again. New results arrive with the page. */
function SearchAgain({ id, search }: { id: string; search: SearchView }) {
  const t = useTranslations("PhotoGifts");
  const [state, action, pending] = useActionState(findAction, FIND_IDLE);
  const hydrated = useHydrated();
  const error = state.status === "error" ? state.error : search.outcome && search.outcome !== "ok" ? search.outcome : undefined;
  return (
    <form action={action} className="flex flex-col items-start gap-2" data-testid="find-panel">
      <input type="hidden" name="id" value={id} />
      {error ? <Alert tone="error">{t(`errors.${error}`, { detail: "" })}</Alert> : search.candidates.length === 0 && <p className="text-sm">{t("findNone")}</p>}
      <Button type="submit" size="sm" variant="secondary" pending={pending} disabled={!hydrated}>
        {t("searchAgain")}
      </Button>
    </form>
  );
}

/** While a search is running somewhere, load the page's data again every 10 seconds (what was typed stays). */
export function RefreshWhileSearching() {
  const router = useRouter();
  useEffect(() => {
    const timer = setInterval(() => router.refresh(), 10_000);
    return () => clearInterval(timer);
  }, [router]);
  return null;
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
