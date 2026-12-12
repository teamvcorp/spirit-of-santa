"use client";
/**
 * Community gift: "all children" or "children in one ZIP" + amount → Stripe's Embedded Checkout
 * IN this page (card details go straight to Stripe's iframe). Form keyed by nonce, defaults from
 * the echoed values (see lib/amount-form.ts: React 19 resets forms after an action).
 */
import { useActionState, useId, useState } from "react";
import { useTranslations } from "next-intl";
import { loadStripe } from "@stripe/stripe-js";
import { EmbeddedCheckout, EmbeddedCheckoutProvider } from "@stripe/react-stripe-js";
import { LocaleField } from "@repo/auth/forms";
import { formatCents } from "@repo/lib/format";
import { DONATION_PRESETS_CENTS, MAX_DONATION_CENTS, MAX_STORE_GIFT_CENTS, MIN_DONATION_CENTS, STORE_GIFT_PRESETS_CENTS } from "@repo/lib/limits";
import { Alert } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { TextField } from "@repo/ui/text-field";
import { useHydrated } from "@repo/ui/use-hydrated";
import { AmountPicker } from "../../../components/amount-picker";
import { NewsOptInBox } from "../../../components/news-opt-in-box";
import type { DonorAckKind } from "@repo/lib/donor-ack";
import { communityDonateAction, type CommunityState } from "./actions";

// Module scope: one Stripe.js load per page (Stripe's guidance).
const publishableKey = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
const stripePromise = publishableKey ? loadStripe(publishableKey) : null;

/**
 * Who the gift is for. Public page (owner 2026-12-12): "Give Christmas Magic to the whole program" (general,
 * unrestricted; the DEFAULT, so a gift is never quietly narrowed) or "... to kids near me" (one exact ZIP). A store's
 * gift link keeps the old "All children" / "Children in one ZIP code" choices (store gifts still go to kids).
 * The parent owns `scope` (the acknowledgment wording follows it). `suggestedZip` only pre-fills the ZIP box,
 * editable, and is sent only if the donor picks "near me" and keeps it.
 */
function ScopeFields({ scope, setScope, zip, suggestedZip, store }: { scope: "all" | "zip"; setScope: (s: "all" | "zip") => void; zip?: string; suggestedZip?: string; store: boolean }) {
  const t = useTranslations("Community");
  const uid = useId();
  return (
    <>
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-2 font-semibold">{t("who")}</legend>
        {(["all", "zip"] as const).map((s) => {
          // The hint sits OUTSIDE the <label> (a11y review): inside it, screen readers read the whole hint as the
          // radio's name. aria-describedby makes it the radio's description instead (read after the name).
          const hintId = !store && s === "all" ? `${uid}-all-hint` : undefined;
          return (
            <div key={s} className="flex flex-col gap-1">
              <label className="flex items-start gap-2">
                <input type="radio" name="scope" value={s} checked={scope === s} onChange={() => setScope(s)} aria-describedby={hintId} className="mt-0.5 size-5 shrink-0" data-testid={`scope-${s}`} />
                <span>{store ? t(s === "all" ? "all" : "zipChoice") : t(s === "all" ? "generalChoice" : "nearMeChoice")}</span>
              </label>
              {hintId && (
                <p id={hintId} className="ml-7 text-sm text-muted">
                  {t("generalHint")}
                </p>
              )}
            </div>
          );
        })}
      </fieldset>
      {scope === "zip" && (
        <TextField
          label={t("zipLabel")}
          hint={t(store ? "zipNote" : "nearMeZipNote")}
          name="zip"
          inputMode="numeric"
          autoComplete="postal-code"
          pattern="\d{5}"
          maxLength={5}
          required
          defaultValue={zip || suggestedZip || ""}
        />
      )}
    </>
  );
}

/**
 * The donor acknowledgment (owner 2026-11-18, wording version @repo/lib/donor-ack). Real checkbox + label, never
 * pre-ticked (it remembers a tick only across a refused try). The server action re-checks it.
 */
function AckBox({ orgName, kind, checked, onChange }: { orgName: string; kind: DonorAckKind; checked: boolean; onChange: (v: boolean) => void }) {
  const t = useTranslations("Community");
  return (
    <>
      {/* WHICH wording was on screen when the box was ticked (review 2026-12-12). The server re-derives the kind from
          the gift (ZIP? store link?) and refuses a mismatch, then records the matching version (@repo/lib/donor-ack). */}
      <input type="hidden" name="ackKind" value={kind} />
      <label className="flex items-start gap-3 rounded-xl border border-input p-3 text-sm">
        <input type="checkbox" name="ack" value="on" required checked={checked} onChange={(e) => onChange(e.target.checked)} className="mt-0.5 size-5 shrink-0" data-testid="donor-ack" />
        <span>{t("ack", { orgName, kind })}</span>
      </label>
    </>
  );
}

/** storeToken = a store's gift link (store mode: store presets, $50,000 suggested, the store-gift limit). */
export function CommunityDonateForm({ orgName, storeToken, suggestedZip }: { orgName: string; storeToken?: string; suggestedZip?: string }) {
  const t = useTranslations("Community");
  const [state, action, pending] = useActionState(communityDonateAction, { status: "idle" } as CommunityState);
  const hydrated = useHydrated();
  // "all" (whole program / store: all children) is the default; a refused try comes back with the echoed choice.
  const [scope, setScope] = useState<"all" | "zip">("all");
  const [scopeFor, setScopeFor] = useState(state.nonce);
  if (scopeFor !== state.nonce) {
    setScopeFor(state.nonce);
    setScope(state.scope === "zip" ? "zip" : "all");
  }
  // Seeded from the echoed value; the form remounts (key) per result, and so does this state's owner below.
  const [ack, setAck] = useState(state.ack === true);
  const [ackFor, setAckFor] = useState(state.nonce);
  if (ackFor !== state.nonce) {
    // A new server result: take its echoed tick (React's "adjust state while rendering" pattern, no effect).
    setAckFor(state.nonce);
    setAck(state.ack === true);
  }
  // Switching "whole program" <-> "kids near me" CHANGES the acknowledgment's wording, so a tick given to the old
  // wording must not carry over (review 2026-12-12): the donor ticks again under the text now on screen.
  const chooseScope = (s: "all" | "zip") => {
    if (s !== scope) setAck(false);
    setScope(s);
  };

  if ("ok" in state && state.ok) {
    if (!stripePromise) return <Alert tone="error">{t("errors.stripe")}</Alert>;
    return (
      <div className="flex flex-col gap-3">
        <p className="font-semibold">{t("total", { amount: formatCents(state.amountCents) })}</p>
        <div data-testid="stripe-checkout">
          <EmbeddedCheckoutProvider stripe={stripePromise} options={{ clientSecret: state.clientSecret }}>
            <EmbeddedCheckout />
          </EmbeddedCheckoutProvider>
        </div>
      </div>
    );
  }
  const error = "ok" in state && !state.ok ? state.error : null;
  return (
    <form key={state.nonce ?? "initial"} action={action} className="flex flex-col gap-4">
      {error && (
        <Alert tone="error">
          {error === "amount"
            ? t("errors.amount", { min: formatCents(MIN_DONATION_CENTS), max: formatCents(storeToken ? MAX_STORE_GIFT_CENTS : MAX_DONATION_CENTS) })
            : t(`errors.${error}` as never)}
        </Alert>
      )}
      <LocaleField />
      {storeToken && <input type="hidden" name="store" value={storeToken} />}
      <ScopeFields scope={scope} setScope={chooseScope} zip={state.zip} {...(suggestedZip ? { suggestedZip } : {})} store={!!storeToken} />
      <AmountPicker
        values={state.values}
        initial={storeToken ? STORE_GIFT_PRESETS_CENTS[0] : DONATION_PRESETS_CENTS[1]}
        presets={storeToken ? STORE_GIFT_PRESETS_CENTS : DONATION_PRESETS_CENTS}
        legend={t("amount")}
        otherLabel={t("other")}
        otherAmountLabel={t("otherAmount")}
      />
      <NewsOptInBox />
      {/* The wording follows the choice: whole program = unrestricted, otherwise for children (one version each). */}
      <AckBox orgName={orgName} kind={!storeToken && scope === "all" ? "general" : "kids"} checked={ack} onChange={setAck} />
      {/* Disabled until the box is ticked (owner): a convenience only, the server action refuses without it. */}
      <Button type="submit" pending={pending} disabled={!hydrated || !ack} className="self-start">
        {t("button")}
      </Button>
      <p className="text-xs text-muted">{t("final")}</p>
    </form>
  );
}
