"use client";
import { useActionState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@repo/ui/button";
import { useHydrated } from "@repo/ui/use-hydrated";
import { reviewAction, type ReviewState } from "./actions";

/**
 * hideOnly: an item already marked "Looks fine" (still public): only Hide is offered, so it can still come down.
 * gate: an older item saved before the parent-approval rule, NOT shown yet: the button says "Approve" because here it
 * really does publish it.
 * seen: (nicknames) the text on screen, sent back so the decision applies only to that text (compare-and-set).
 */
export function ReviewButtons({ id, kind = "deed", hideOnly = false, gate = false, seen }: { id: string; kind?: "deed" | "alias"; hideOnly?: boolean; gate?: boolean; seen?: string }) {
  const t = useTranslations("Moderation");
  const [state, action, pending] = useActionState(reviewAction, { status: "idle" } as ReviewState);
  const hydrated = useHydrated();
  const button = (decision: "approved" | "rejected", label: string, variant: "primary" | "secondary") => (
    <form action={action}>
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="decision" value={decision} />
      <input type="hidden" name="kind" value={kind} />
      {seen !== undefined && <input type="hidden" name="seen" value={seen} />}
      <Button type="submit" variant={variant} pending={pending} disabled={!hydrated} size="sm">
        {label}
      </Button>
    </form>
  );
  return (
    <div className="flex flex-wrap items-center gap-2">
      {/* Deed texts AND nicknames are already public (the parent approved them, owner 2026-12-09), so "approved" there
          only means "checked, fine": the button says so. Only an older item that isn't shown yet (gate) gets "Approve",
          because there it really publishes. Same action, same stored value: only the words differ. */}
      {!hideOnly && button("approved", t(gate ? "approve" : "looksFine"), "primary")}
      {button("rejected", t("hide"), "secondary")}
      {state.status === "error" && <span role="alert" className="text-sm text-danger">{t(state.error === "failed" ? "errors.failed" : "errors.notFound")}</span>}
    </div>
  );
}
