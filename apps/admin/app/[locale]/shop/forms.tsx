"use client";
/**
 * Snap a Gift S6 Elf Shop forms (/shop): "Find it" for a product (admin's own words) + the "Add to shop" form it
 * prefills, the share on/off button and the re-price form. Every value is re-checked on the server (actions.ts →
 * @repo/families/elf-shop). Forms are keyed by the action's nonce (+ the prefill) so echoed or prefilled values come
 * back as defaults after React 19 resets a form.
 *
 * Same trust rule as the photo-gift queue: "Use this" NEVER fills the price (the page price is web text the AI read);
 * it shows as a hint and the admin types the price after checking the retailer page. The ticks are never pre-ticked.
 */
import { useActionState, useState } from "react";
import { useTranslations } from "next-intl";
import { formatCents } from "@repo/lib/format";
import { SOFT_PRICE_MAX_OFFERS } from "@repo/lib/limits";
import { BARCODE_INPUT_MAX, PHOTO_AI_AGE_GRADES, PHOTO_GIFT_RETAILERS, type FindCandidate } from "@repo/lib/photo-gifts";
import { Alert } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { Card } from "@repo/ui/card";
import { SelectField } from "@repo/ui/select-field";
import { TextField } from "@repo/ui/text-field";
import { useHydrated } from "@repo/ui/use-hydrated";
import { CandidateList } from "../photo-gifts/forms";
import {
  addOfferAction,
  addToShopAction,
  carryOverAction,
  checkNowAction,
  listPicturesAction,
  removeOfferAction,
  repriceAction,
  reviewPriceAction,
  setDetailsAction,
  setPictureAction,
  setShopBarcodeAction,
  shareAction,
  shopFindAction,
  type AddShopState,
  type AddShopValues,
  type BarcodeState,
  type CarryOverState,
  type CheckNowState,
  type DetailsState,
  type OfferState,
  type PictureState,
  type ReviewState,
  type ShopFindState,
  type ShopRowState,
} from "./actions";

const DETAILS_IDLE: DetailsState = { status: "idle" };
const PICTURE_IDLE: PictureState = { status: "idle" };
const FIND_IDLE: ShopFindState = { status: "idle" };
const ADD_IDLE: AddShopState = { status: "idle" };
const ROW_IDLE: ShopRowState = { status: "idle" };

type Prefill = Partial<AddShopValues> & { priceHint?: number | null };

/** Find it + the Add to shop form. */
export function AddToShopTools({ today }: { today: string }) {
  const [prefill, setPrefill] = useState<{ n: number; values: Prefill }>({ n: 0, values: {} });
  return (
    <div className="flex flex-col gap-4">
      <ShopFindPanel onUse={(c) => setPrefill((p) => ({ n: p.n + 1, values: { retailer: c.retailer, productUrl: c.url, title: c.title, listPrice: "", priceHint: c.priceCents, imageUrl: c.imageUrl ?? "" } }))} />
      <AddForm prefill={prefill.values} prefillKey={prefill.n} today={today} />
    </div>
  );
}

function ShopFindPanel({ onUse }: { onUse: (c: FindCandidate) => void }) {
  const t = useTranslations("Shop");
  const [state, action, pending] = useActionState(shopFindAction, FIND_IDLE);
  const hydrated = useHydrated();
  return (
    <div className="flex flex-col gap-2" data-testid="shop-find">
      <form key={state.nonce ?? "first"} action={action} className="flex flex-wrap items-end gap-3">
        <TextField label={t("query")} name="query" required minLength={2} maxLength={80} autoComplete="off" defaultValue={state.query ?? ""} hint={t("queryHint")} className="min-w-64 flex-1" />
        <Button type="submit" variant="secondary" pending={pending} disabled={!hydrated}>
          {t("findIt")}
        </Button>
      </form>
      {state.status === "error" && state.error && <Alert tone="error">{t(`errors.${state.error}`)}</Alert>}
      {state.status === "done" && <CandidateList candidates={state.candidates ?? []} onUse={onUse} />}
    </div>
  );
}

function AddForm({ prefill, prefillKey, today }: { prefill: Prefill; prefillKey: number; today: string }) {
  const t = useTranslations("Shop");
  const tp = useTranslations("PhotoGifts");
  const [state, action, pending] = useActionState(addToShopAction, ADD_IDLE);
  const hydrated = useHydrated();
  const v: Prefill = state.status === "error" && state.values ? state.values : prefill;
  const hint = prefill.priceHint ? tp("pageSaid", { price: formatCents(prefill.priceHint) }) : undefined;
  return (
    <form key={`${state.nonce ?? "first"}-${prefillKey}`} action={action} className="flex flex-col gap-3" data-testid="shop-add-form" aria-label={t("addTitle")}>
      <h3 className="font-semibold">{t("addTitle")}</h3>
      {state.status === "error" && state.error && (
        <Alert tone="error">
          {/* `name` = the item that already has the barcode (barcodeTaken only; plain text, React escapes it). */}
          <span data-testid="shop-add-error" data-error={state.error}>
            {t(`errors.${state.error}`, { detail: state.detail ?? "", name: state.holder ?? "" })}
          </span>
        </Alert>
      )}
      {state.status === "done" && state.priceCents && <Alert>{t("added", { price: formatCents(state.priceCents) })}</Alert>}
      <div className="grid gap-3 sm:grid-cols-2">
        <SelectField label={tp("retailer")} name="retailer" required defaultValue={v.retailer ?? ""}>
          <option value="">{tp("retailerChoose")}</option>
          {PHOTO_GIFT_RETAILERS.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </SelectField>
        <TextField label={tp("productUrl")} name="productUrl" type="url" required maxLength={500} autoComplete="off" defaultValue={v.productUrl ?? ""} hint={tp("productUrlHint")} />
        <TextField label={tp("titleEn")} name="title" required minLength={2} maxLength={120} autoComplete="off" defaultValue={v.title ?? ""} />
        <TextField label={tp("titleEs")} name="titleEs" maxLength={120} autoComplete="off" defaultValue={v.titleEs ?? ""} />
        <TextField label={tp("listPrice")} name="listPrice" required inputMode="decimal" autoComplete="off" defaultValue={v.listPrice ?? ""} hint={hint} />
        <TextField label={tp("taxShip")} name="taxShip" inputMode="decimal" autoComplete="off" defaultValue={v.taxShip ?? ""} />
        <SelectField label={t("ageGrade")} name="ageGrade" required defaultValue={v.ageGrade ?? ""} hint={t("ageGradeHint")}>
          <option value="">{tp("retailerChoose")}</option>
          {PHOTO_AI_AGE_GRADES.map((a) => (
            <option key={a} value={a}>
              {t(`ages.${a}`)}
            </option>
          ))}
        </SelectField>
        <TextField label={tp("imageUrl")} name="imageUrl" type="url" maxLength={1000} autoComplete="off" defaultValue={v.imageUrl ?? ""} hint={tp("imageUrlHint")} />
        {/* Optional. "Use this" never fills it: the number must come from the admin's own look at the box or page. */}
        <TextField label={t("barcode")} name="upc" inputMode="numeric" maxLength={BARCODE_INPUT_MAX} autoComplete="off" defaultValue={v.upc ?? ""} hint={t("barcodeHint")} />
      </div>
      <fieldset className="flex flex-col gap-2 rounded border border-current/20 p-3">
        <legend className="px-1 text-sm font-semibold">{tp("checksTitle")}</legend>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" name="notBlocked" value="yes" required defaultChecked={v.notBlocked ?? false} className="mt-1 size-4" />
          <span>{tp("notBlocked")}</span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" name="inStock" value="yes" required defaultChecked={v.inStock ?? false} className="mt-1 size-4" />
          <span>{t("inStock")}</span>
        </label>
        <TextField label={tp("recallCheckedOn")} name="recallCheckedOn" type="date" required max={today} defaultValue={v.recallCheckedOn ?? ""} hint={tp("recallHint")} />
      </fieldset>
      <Button type="submit" pending={pending} disabled={!hydrated} className="self-start">
        {t("add")}
      </Button>
    </form>
  );
}

const CARRY_IDLE: CarryOverState = { status: "idle" };

/**
 * "Copy last season's Elf Shop items now". `waiting` = how many of last season's items are not copied yet (0 once the
 * year is done). ALWAYS mounted by the page: after a successful copy the page refreshes with waiting = 0, and this
 * component must still be there to say "Done" (a component the page stops rendering loses its action state). With
 * nothing waiting and nothing to report it renders nothing.
 */
export function CarryOverPanel({ waiting }: { waiting: number }) {
  const t = useTranslations("Shop");
  const [state, action, pending] = useActionState(carryOverAction, CARRY_IDLE);
  const hydrated = useHydrated();
  if (waiting <= 0 && state.status === "idle") return null;
  return (
    <Card data-testid="shop-carry">
      <h2 className="mb-1 text-lg font-semibold">{t("carryTitle")}</h2>
      <form action={action} className="flex flex-col gap-2" data-testid="carry-form">
        {state.status === "error" && <Alert tone="error">{t("carryError")}</Alert>}
        {state.status === "done" && <Alert>{t("carryDone", { copied: state.copied ?? 0, skipped: state.skipped ?? 0 })}</Alert>}
        {state.status === "partly" && <Alert>{t("carryPartly", { copied: state.copied ?? 0 })}</Alert>}
        {waiting > 0 && (
          <>
            <p className="text-sm text-muted">{t("carryIntro", { count: waiting })}</p>
            <Button type="submit" variant="secondary" pending={pending} disabled={!hydrated} className="self-start">
              {t("carryButton")}
            </Button>
          </>
        )}
      </form>
    </Card>
  );
}

/** Share on/off for one public item. `status` = what this page showed (compare-and-set on the server). */
export function ShareButton({ id, status }: { id: string; status: "active" | "hidden" | "archived" }) {
  const t = useTranslations("Shop");
  const [state, action, pending] = useActionState(shareAction, ROW_IDLE);
  const hydrated = useHydrated();
  const on = status === "archived";
  return (
    <form action={action} className="flex flex-col gap-2" data-testid="share-form">
      {state.status === "error" && state.error && <Alert tone="error">{t(`rowErrors.${state.error}`)}</Alert>}
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="on" value={on ? "yes" : "no"} />
      <input type="hidden" name="seen" value={status} />
      <Button type="submit" size="sm" variant="secondary" pending={pending} disabled={!hydrated} className="self-start">
        {t(on ? "share" : "unshare")}
      </Button>
    </form>
  );
}

const BARCODE_IDLE: BarcodeState = { status: "idle" };

/**
 * The barcode of one public item (docs/plans/upc-match.md): shows the saved number, a box to set or change it, and
 * "Remove barcode" when there is one. Both forms send `seenUpc` = the number THIS page showed, so the server refuses
 * a stale tab instead of overwriting another admin's change. Clearing is its own form with an empty `upc` (a hidden
 * field), so the button pressed can never be mistaken for a save. Keyed by the nonce + the saved number, so the box
 * shows the fresh value after React 19 resets the form; after a REFUSED save it shows what the admin typed
 * (`state.typed`, echoed by the action) so a typo can be fixed in place.
 */
export function BarcodeForm({ id, upc }: { id: string; upc: string | null }) {
  const t = useTranslations("Shop");
  const [state, action, pending] = useActionState(setShopBarcodeAction, BARCODE_IDLE);
  const hydrated = useHydrated();
  // A refused save keeps what the admin typed in the box (fix the one wrong digit, don't retype twelve).
  const typed = state.status === "error" ? state.typed : undefined;
  return (
    <div className="flex flex-col gap-2 text-sm" data-testid="barcode-tools">
      <p data-testid="shop-barcode" data-upc={upc ?? ""}>
        {upc ? t("barcodeNow", { upc }) : t("barcodeNone")}
      </p>
      {state.status === "error" && state.error && (
        <Alert tone="error">
          <span data-testid="barcode-error" data-error={state.error}>
            {t(`rowErrors.${state.error}`, { name: state.holder ?? "" })}
          </span>
        </Alert>
      )}
      <form key={`${state.nonce ?? "first"}-${upc ?? ""}`} action={action} className="flex flex-wrap items-end gap-3" data-testid="barcode-form" aria-label={t("barcode")}>
        <input type="hidden" name="id" value={id} />
        <input type="hidden" name="seenUpc" value={upc ?? ""} />
        <TextField label={t("barcode")} name="upc" required inputMode="numeric" maxLength={BARCODE_INPUT_MAX} autoComplete="off" defaultValue={typed ?? upc ?? ""} hint={t("barcodeRowHint")} />
        <Button type="submit" size="sm" variant="secondary" pending={pending} disabled={!hydrated}>
          {t("barcodeSet")}
        </Button>
      </form>
      {upc && (
        <form action={action} data-testid="barcode-clear-form">
          <input type="hidden" name="id" value={id} />
          <input type="hidden" name="seenUpc" value={upc} />
          <input type="hidden" name="upc" value="" />
          <Button type="submit" size="sm" variant="secondary" pending={pending} disabled={!hydrated}>
            {t("barcodeClear")}
          </Button>
        </form>
      )}
    </div>
  );
}

function AllowedTick() {
  const t = useTranslations("Shop.picture");
  return (
    <label className="flex items-start gap-2">
      <input type="checkbox" name="allowed" value="yes" required className="mt-1 size-4" />
      <span>{t("allowed")}</span>
    </label>
  );
}

/** Edit what families read: name (English, Spanish) and age. */
export function DetailsForm({ id, name, nameEs, ageGrade }: { id: string; name: string; nameEs: string; ageGrade: string | null }) {
  const t = useTranslations("Shop");
  const tp = useTranslations("PhotoGifts");
  const [state, action, pending] = useActionState(setDetailsAction, DETAILS_IDLE);
  const hydrated = useHydrated();
  const v = state.values ?? { title: name, titleEs: nameEs, ageGrade: ageGrade ?? "unknown" };
  return (
    <form key={state.nonce ?? "first"} action={action} className="flex flex-col gap-3 text-sm" data-testid="details-form">
      {state.status === "error" && state.error && <Alert tone="error">{t(`edit.errors.${state.error}`)}</Alert>}
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="seenName" value={name} />
      <TextField label={tp("titleEn")} name="title" required minLength={2} maxLength={120} autoComplete="off" defaultValue={v.title} hint={t("edit.hint")} />
      <TextField label={tp("titleEs")} name="titleEs" maxLength={120} autoComplete="off" defaultValue={v.titleEs} />
      <SelectField label={t("ageGrade")} name="ageGrade" defaultValue={v.ageGrade}>
        {PHOTO_AI_AGE_GRADES.map((a) => (
          <option key={a} value={a}>
            {t(`ages.${a}`)}
          </option>
        ))}
      </SelectField>
      <Button type="submit" size="sm" variant="secondary" pending={pending} disabled={!hydrated} className="self-start">
        {t("edit.save")}
      </Button>
    </form>
  );
}

/** Add or change one gift's picture. A blank link = the picture named in the uploaded toy list (when there is one). */
export function PictureForm({ id, listPicture }: { id: string; listPicture: boolean }) {
  const t = useTranslations("Shop.picture");
  const [state, action, pending] = useActionState(setPictureAction, PICTURE_IDLE);
  const hydrated = useHydrated();
  return (
    <form key={state.nonce ?? "first"} action={action} className="flex flex-col gap-3 text-sm" data-testid="picture-form">
      {state.status === "error" && state.error && <Alert tone="error">{t(`errors.${state.error}`)}</Alert>}
      <input type="hidden" name="id" value={id} />
      <TextField label={t("link")} name="imageUrl" type="url" maxLength={1000} required={!listPicture} autoComplete="off" hint={t(listPicture ? "linkOrList" : "linkHint")} />
      <AllowedTick />
      <Button type="submit" size="sm" variant="secondary" pending={pending} disabled={!hydrated} className="self-start">
        {t("save")}
      </Button>
    </form>
  );
}

/** "No picture" page: use the list's pictures for all of these at once. */
export function ListPicturesForm({ ids }: { ids: string[] }) {
  const t = useTranslations("Shop.picture");
  const [state, action, pending] = useActionState(listPicturesAction, PICTURE_IDLE);
  const hydrated = useHydrated();
  if (ids.length === 0 && state.status !== "done") return null;
  return (
    <form key={state.nonce ?? "first"} action={action} className="mb-4 flex flex-col gap-3 text-sm" data-testid="list-pictures">
      {state.status === "error" && <Alert tone="error">{t("errors.invalid")}</Alert>}
      {state.status === "done" && (
        <Alert>
          <span data-testid="list-pictures-done">{t("done", { added: state.added ?? 0, failed: state.failed ?? 0 })}</span>
        </Alert>
      )}
      {ids.length > 0 && (
        <>
          {ids.map((id) => (
            <input key={id} type="hidden" name="id" value={id} />
          ))}
          <AllowedTick />
          <Button type="submit" pending={pending} disabled={!hydrated} className="self-start">
            {t("useList", { count: ids.length })}
          </Button>
        </>
      )}
    </form>
  );
}

/** Re-price after checking the retailer page (needed when the daily re-check flagged it). */
export function RepriceForm({ id, seenPriceCents, today }: { id: string; seenPriceCents: number; today: string }) {
  const t = useTranslations("Shop");
  const tp = useTranslations("PhotoGifts");
  const [state, action, pending] = useActionState(repriceAction, ROW_IDLE);
  const hydrated = useHydrated();
  return (
    <form key={state.nonce ?? "first"} action={action} className="flex flex-col gap-2" data-testid="reprice-form" aria-label={t("repriceTitle")}>
      {state.status === "error" && state.error && <Alert tone="error">{t(`rowErrors.${state.error}`)}</Alert>}
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="seenPriceCents" value={seenPriceCents} />
      <div className="grid gap-3 sm:grid-cols-3">
        <TextField label={tp("listPrice")} name="listPrice" required inputMode="decimal" autoComplete="off" />
        <TextField label={tp("taxShip")} name="taxShip" inputMode="decimal" autoComplete="off" />
        <TextField label={tp("recallCheckedOn")} name="recallCheckedOn" type="date" required max={today} />
      </div>
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" name="inStock" value="yes" required className="mt-1 size-4" />
        <span>{t("inStock")}</span>
      </label>
      <Button type="submit" size="sm" pending={pending} disabled={!hydrated} className="self-start">
        {t("reprice")}
      </Button>
    </form>
  );
}

// ── Soft prices (docs/plans/soft-prices.md): offers, flagged-price review, check now ─────────────────────────────────
// Every form sends the price the admin SAW (seenPriceCents): the server compare-and-sets on it, so a stale tab never
// overwrites a newer price. No form ever sends a price to charge: the server computes it from the offers.

const OFFER_IDLE: OfferState = { status: "idle" };

export function RemoveOfferButton({ id, offerKey, seenPriceCents }: { id: string; offerKey: string; seenPriceCents: number }) {
  const t = useTranslations("Shop");
  const [state, action, pending] = useActionState(removeOfferAction, OFFER_IDLE);
  const hydrated = useHydrated();
  return (
    <form action={action} className="flex flex-col gap-1" data-testid="offer-remove-form">
      {state.status === "error" && state.error && <Alert tone="error">{t(`rowErrors.${state.error}`, { max: SOFT_PRICE_MAX_OFFERS })}</Alert>}
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="key" value={offerKey} />
      <input type="hidden" name="seenPriceCents" value={seenPriceCents} />
      <Button type="submit" size="sm" variant="secondary" pending={pending} disabled={!hydrated} className="self-start">
        {t("offerRemove")}
      </Button>
    </form>
  );
}

export function AddOfferForm({ id, seenPriceCents }: { id: string; seenPriceCents: number }) {
  const t = useTranslations("Shop");
  const tp = useTranslations("PhotoGifts");
  const [state, action, pending] = useActionState(addOfferAction, OFFER_IDLE);
  const hydrated = useHydrated();
  return (
    <form key={state.nonce ?? "first"} action={action} className="flex flex-col gap-2" data-testid="offer-add-form" aria-label={t("offerAddTitle")}>
      <p className="text-muted">{t("offerAddIntro")}</p>
      {state.status === "error" && state.error && <Alert tone="error">{t(`rowErrors.${state.error}`, { max: SOFT_PRICE_MAX_OFFERS })}</Alert>}
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="seenPriceCents" value={seenPriceCents} />
      <div className="grid gap-3 sm:grid-cols-2">
        <SelectField label={t("offerRetailer")} name="retailer" required defaultValue="">
          <option value="" disabled>
            …
          </option>
          {PHOTO_GIFT_RETAILERS.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </SelectField>
        <TextField label={t("offerUrl")} name="productUrl" type="url" required maxLength={500} autoComplete="off" />
        <TextField label={tp("listPrice")} name="listPrice" required inputMode="decimal" autoComplete="off" />
        <TextField label={tp("taxShip")} name="taxShip" inputMode="decimal" autoComplete="off" />
      </div>
      <label className="flex items-start gap-2">
        <input type="checkbox" name="sameProduct" value="yes" required className="mt-1 size-4" />
        <span>{t("offerSameProduct")}</span>
      </label>
      <label className="flex items-start gap-2">
        <input type="checkbox" name="inStock" value="yes" required className="mt-1 size-4" />
        <span>{t("inStock")}</span>
      </label>
      <Button type="submit" size="sm" pending={pending} disabled={!hydrated} className="self-start">
        {t("offerAdd")}
      </Button>
    </form>
  );
}

const REVIEW_IDLE: ReviewState = { status: "idle" };

/** Two buttons, one form each (the decision is a hidden field, so the button pressed can never be mistaken). */
export function ReviewPriceButtons({ id, priceCents, pendingCents }: { id: string; priceCents: number; pendingCents: number }) {
  const t = useTranslations("Shop");
  const [state, action, pending] = useActionState(reviewPriceAction, REVIEW_IDLE);
  const hydrated = useHydrated();
  return (
    <div className="flex flex-col gap-2" data-testid="price-review">
      <p className="font-semibold">{t("reviewTitle")}</p>
      {state.status === "error" && state.error && <Alert tone="error">{t(`rowErrors.${state.error}`)}</Alert>}
      <div className="flex flex-wrap gap-3">
        {/* "Accept" needs a found price: only a price_jump flag has one. "Keep" works for every flag reason. */}
        {(pendingCents > 0 ? (["accept", "keep"] as const) : (["keep"] as const)).map((decision) => (
          <form key={decision} action={action} data-testid={`review-${decision}`}>
            <input type="hidden" name="id" value={id} />
            <input type="hidden" name="decision" value={decision} />
            <input type="hidden" name="seenPriceCents" value={priceCents} />
            <input type="hidden" name="seenPendingCents" value={pendingCents} />
            <Button type="submit" size="sm" variant={decision === "accept" ? "primary" : "secondary"} pending={pending} disabled={!hydrated}>
              {decision === "accept" ? t("reviewAccept", { pending: formatCents(pendingCents) }) : t("reviewKeep", { price: formatCents(priceCents) })}
            </Button>
          </form>
        ))}
      </div>
      <p className="text-sm text-muted">{t("reviewNote")}</p>
    </div>
  );
}

const CHECK_IDLE: CheckNowState = { status: "idle" };

export function CheckNowButton({ id }: { id: string }) {
  const t = useTranslations("Shop");
  const [state, action, pending] = useActionState(checkNowAction, CHECK_IDLE);
  const hydrated = useHydrated();
  return (
    <form action={action} className="flex flex-col gap-2" data-testid="check-now-form">
      {state.status === "error" && state.error && <Alert tone="error">{t(`rowErrors.${state.error}`)}</Alert>}
      {state.status === "done" && state.outcome && (
        <Alert>
          <span data-testid="check-now-result" data-outcome={state.outcome}>
            {t(`checkNowDone.${state.outcome}`, { price: formatCents(state.priceCents ?? 0) })}
          </span>
        </Alert>
      )}
      <input type="hidden" name="id" value={id} />
      <Button type="submit" size="sm" variant="secondary" pending={pending} disabled={!hydrated} className="self-start">
        {t("checkNow")}
      </Button>
    </form>
  );
}
