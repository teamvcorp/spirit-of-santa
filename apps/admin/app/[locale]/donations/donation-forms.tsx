"use client";
/** "Split now" (needs an explicit tick) and "Retry failed receipts". Rules live on the server. */
import { useActionState } from "react";
import { useTranslations } from "next-intl";
import { formatCents } from "@repo/lib/format";
import { Alert } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { useHydrated } from "@repo/ui/use-hydrated";
import { clearResetAttentionAction, decideReviewAction, retryReceiptsAction, runSplitAction, type DonationsFormState } from "./actions";

const INITIAL: DonationsFormState = { status: "idle" };

export function SplitForm({ enabled }: { enabled: boolean }) {
  const t = useTranslations("Donations");
  const [state, action, pending] = useActionState(runSplitAction, INITIAL);
  const hydrated = useHydrated();
  const i = state.info;
  return (
    <form key={state.nonce ?? "initial"} action={action} className="flex flex-col gap-3">
      {state.status === "done" && i && (
        <Alert>{i.kids ? t("splitDone", { kids: i.kids, amount: formatCents(i.cents ?? 0), fee: formatCents(i.fee ?? 0) }) : t("splitNothing")}</Alert>
      )}
      {state.status === "error" && state.error && <Alert tone="error">{t(`errors.${state.error}` as never)}</Alert>}
      <label className="flex items-start gap-2">
        <input type="checkbox" name="confirm" value="yes" disabled={!enabled} className="mt-1 size-4" />
        <span className="text-sm">{t("confirm")}</span>
      </label>
      <Button type="submit" pending={pending} disabled={!hydrated || !enabled} className="self-start">
        {t("splitNow")}
      </Button>
    </form>
  );
}

export function RetryReceiptsForm() {
  const t = useTranslations("Donations");
  const [state, action, pending] = useActionState(retryReceiptsAction, INITIAL);
  const hydrated = useHydrated();
  return (
    <form key={state.nonce ?? "initial"} action={action} className="flex flex-col gap-3">
      {/* Both numbers, always: rows queued to send now, and rows the family daily job will look up in Stripe. */}
      {state.status === "done" && state.info && (
        <Alert>{t("retried", { requeued: state.info.requeued ?? 0, sent: state.info.sent ?? 0, lookups: state.info.lookups ?? 0 })}</Alert>
      )}
      <Button type="submit" variant="secondary" pending={pending} disabled={!hydrated} className="self-start">
        {t("retry")}
      </Button>
    </form>
  );
}

/** A season reset flagged kids for an admin: confirm they've been handled (stops the daily alarm). */
export function ClearResetAttentionForm({ seasonYear }: { seasonYear: number }) {
  const t = useTranslations("Donations");
  const [state, action, pending] = useActionState(clearResetAttentionAction, { status: "idle" } as DonationsFormState);
  const hydrated = useHydrated();
  return (
    <form key={state.nonce ?? "initial"} action={action} className="mt-2 flex flex-col gap-2">
      {state.status === "error" && state.error && <Alert tone="error">{t(`errors.${state.error}` as never)}</Alert>}
      <input type="hidden" name="seasonYear" value={seasonYear} />
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" name="confirm" value="yes" required className="mt-1 size-4" />
        {t("attentionConfirm")}
      </label>
      <Button type="submit" variant="secondary" pending={pending} disabled={!hydrated} className="self-start">
        {t("attentionClear")}
      </Button>
    </form>
  );
}

/**
 * One gift held for a check (review 2026-12-12, M1): the admin picks what to do. Only the choices the server allows
 * for THIS gift are shown (`choices`, same pure rule the server re-checks); `seenFulfilment` is the state on screen,
 * so the server's compare-and-set refuses if the gift changed meanwhile (e.g. a refund webhook). Needs a tick.
 */
export function ReviewDecisionForm({
  paymentId,
  seenFulfilment,
  seenAt,
  choices,
  releaseTo,
  zip,
}: {
  paymentId: string;
  seenFulfilment: string;
  seenAt: number;
  choices: readonly ("pool" | "general" | "keep")[];
  releaseTo: "general" | "zip" | "allKids";
  zip: string | null;
}) {
  const t = useTranslations("Donations");
  const [state, action, pending] = useActionState(decideReviewAction, INITIAL);
  const hydrated = useHydrated();
  if (state.status === "done" && state.review) {
    const r = state.review;
    return (
      <Alert>
        {t("reviewDone", { choice: r.choice, year: state.info?.year ?? 0, fromYear: state.info?.fromYear ?? 0, moved: r.moved ? "yes" : "no", receipt: r.receipt })}
      </Alert>
    );
  }
  const used = seenFulfilment === "credited" || seenFulfilment === "retained";
  const label = (c: "pool" | "general" | "keep") =>
    c === "pool" ? t("choicePool", { to: releaseTo === "zip" ? "zip" : "all", zip: zip ?? "" }) : c === "general" ? t("choiceGeneral") : used ? t("choiceKeepUsed") : t("choiceKeep");
  return (
    <form key={state.nonce ?? "initial"} action={action} className="mt-2 flex flex-col gap-2" data-testid="review-form">
      {state.status === "error" && state.error && <Alert tone="error">{t(`errors.${state.error}` as never)}</Alert>}
      <input type="hidden" name="paymentId" value={paymentId} />
      <input type="hidden" name="seenFulfilment" value={seenFulfilment} />
      <input type="hidden" name="seenAt" value={seenAt} />
      <fieldset className="flex flex-col gap-1">
        <legend className="sr-only">{t("reviewApply")}</legend>
        {choices.map((c) => (
          <label key={c} className="flex items-start gap-2 text-sm">
            <input type="radio" name="choice" value={c} required className="mt-1 size-4" data-testid={`review-${c}`} />
            <span>{label(c)}</span>
          </label>
        ))}
      </fieldset>
      {choices.includes("general") && releaseTo !== "general" && <p className="text-xs text-muted">{t("generalWarn")}</p>}
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" name="confirm" value="yes" required className="mt-1 size-4" data-testid="review-confirm" />
        {t("reviewConfirm")}
      </label>
      <Button type="submit" variant="secondary" pending={pending} disabled={!hydrated} className="self-start">
        {t("reviewApply")}
      </Button>
    </form>
  );
}
