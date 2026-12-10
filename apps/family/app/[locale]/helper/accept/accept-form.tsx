"use client";
/**
 * The helper's "Accept" button + email + the PRE-TICKED news box (owner 2026-12-09: "We'll also send you Spirit of Santa
 * news. Unsubscribe any time with one click."). The box can be unticked and helping works the same (never bundled).
 * After accepting, the page shows the helper's personal link right away (also emailed to them).
 * H5 review fix: a REQUIRED (never pre-ticked) "I'm 18 or older and agree to the Terms and Privacy Policy" box, with
 * links. Helpers must be adults (Terms) and news is adults only (Privacy); the server re-checks it (acceptHelperInvite).
 */
import { useActionState } from "react";
import { useTranslations } from "next-intl";
import { Link } from "@/i18n/navigation";
import { LocaleField } from "@repo/auth/forms";
import { Alert } from "@repo/ui/alert";
import { Button, buttonClass } from "@repo/ui/button";
import { TextField } from "@repo/ui/text-field";
import { useHydrated } from "@repo/ui/use-hydrated";
import { acceptHelperAction, type AcceptState } from "./actions";

export function AcceptForm({ token, email }: { token: string; email: string | null }) {
  const t = useTranslations("Helpers.accept");
  const [state, action, pending] = useActionState(acceptHelperAction, { status: "idle" } as AcceptState);
  const hydrated = useHydrated();
  if (state.status === "done" && state.link) {
    return (
      <div className="flex flex-col gap-4" data-testid="helper-accepted">
        <Alert>{t("done")}</Alert>
        <p>{t("linkIntro")}</p>
        <input readOnly value={state.link} className="w-full min-w-0 rounded-lg border border-input bg-surface px-3 py-2 text-sm" data-testid="helper-link" onFocus={(e) => e.currentTarget.select()} />
        {/* A plain <a>: the link already carries the language prefix. */}
        <a href={state.link} className={buttonClass("primary", "self-start")}>
          {t("open")}
        </a>
        {state.newsConfirmSent && <p className="text-sm text-muted">{t("newsConfirm")}</p>}
      </div>
    );
  }
  return (
    <form key={state.nonce ?? "initial"} action={action} className="flex flex-col gap-4" data-testid="accept-form">
      {state.status === "error" && state.error && <Alert tone="error">{t(`errors.${state.error}`)}</Alert>}
      <LocaleField />
      <input type="hidden" name="token" value={token} />
      {email ? (
        // Invited by email: clicking the emailed link proved this address, so it isn't editable here.
        <p data-testid="invited-email">{t("yourEmail", { email })}</p>
      ) : (
        <TextField label={t("email")} hint={t("emailHint")} name="email" type="email" autoComplete="email" required maxLength={254} defaultValue={state.values?.email ?? ""} />
      )}
      <label className="flex items-start gap-3">
        <input type="checkbox" name="news" value="on" defaultChecked={state.values ? state.values.news : true} className="mt-1 size-5 shrink-0" data-testid="helper-news" />
        <span>
          <span>{t("news")}</span>
          <span className="block text-sm text-muted">{t("newsNote")}</span>
        </span>
      </label>
      <label className="flex items-start gap-3">
        <input type="checkbox" name="adult" value="on" required defaultChecked={state.values?.adult ?? false} className="mt-1 size-5 shrink-0" data-testid="helper-adult" />
        <span>
          {t.rich("adult", {
            terms: (chunks) => (
              <Link href="/terms" className="font-semibold underline underline-offset-4" target="_blank">
                {chunks}
              </Link>
            ),
            privacy: (chunks) => (
              <Link href="/privacy" className="font-semibold underline underline-offset-4" target="_blank">
                {chunks}
              </Link>
            ),
          })}
        </span>
      </label>
      <Button type="submit" pending={pending} disabled={!hydrated} className="self-start">
        {t("accept")}
      </Button>
    </form>
  );
}
