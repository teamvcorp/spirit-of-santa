"use client";
/**
 * Deed helpers H2, parent side (behind the PIN): the invite form, one row per helper, and the "send this link" panel.
 *
 * "Invite by text" opens the parent's OWN Messages app with an `sms:` link (prefilled message + the invite link), or
 * the phone's share sheet (Web Share API). The text goes from the parent's phone, never from our number: our toll-free
 * number is registered for the pay-later text only, and a text to a number the parent typed has no consent from the
 * person receiving it (plan "Invite by text").
 */
import { useActionState, useState } from "react";
import { useTranslations } from "next-intl";
import { LocaleField } from "@repo/auth/forms";
import { Alert } from "@repo/ui/alert";
import { Button, buttonClass } from "@repo/ui/button";
import { TextField } from "@repo/ui/text-field";
import { useHydrated } from "@repo/ui/use-hydrated";
import { HELPER_NAME_MAX, MAX_HELPERS_PER_FAMILY } from "@repo/lib/limits";
import { helperAction, inviteHelperAction, type HelperActionState, type InviteState } from "./actions";

type Kid = { id: string; name: string };

/**
 * The prefilled text message. `sms:?&body=` is the form both iPhone and Android Messages understand (iOS reads "&body",
 * Android "?body"). The body is URL-encoded, so nothing in it can change the link itself.
 */
const smsHref = (body: string) => `sms:?&body=${encodeURIComponent(body)}`;

export function SharePanel({ link, body, title, note }: { link: string; body: string; title: string; note?: string }) {
  const t = useTranslations("Helpers.parent");
  const hydrated = useHydrated();
  const [copied, setCopied] = useState(false);
  const canShare = hydrated && typeof navigator !== "undefined" && typeof navigator.share === "function";
  return (
    <div className="flex flex-col gap-3 rounded-xl border border-foreground/15 p-4" data-testid="share-panel">
      <p className="font-semibold">{title}</p>
      <input readOnly value={link} className="w-full min-w-0 rounded-lg border border-input bg-surface px-3 py-2 text-sm" data-testid="share-link" onFocus={(e) => e.currentTarget.select()} />
      <div className="flex flex-wrap gap-2">
        <a href={smsHref(body)} className={buttonClass("primary")} data-testid="invite-sms">
          {t("smsButton")}
        </a>
        {canShare && (
          <Button variant="secondary" onClick={() => navigator.share({ text: body }).catch(() => {})}>
            {t("shareButton")}
          </Button>
        )}
        <Button
          variant="secondary"
          disabled={!hydrated}
          onClick={() =>
            navigator.clipboard
              ?.writeText(link)
              .then(() => setCopied(true))
              .catch(() => {})
          }
        >
          {copied ? t("copied") : t("copyButton")}
        </Button>
      </div>
      {note && <p className="text-sm text-muted">{note}</p>}
    </div>
  );
}

function KidBoxes({ kids, checked }: { kids: Kid[]; checked: (id: string) => boolean }) {
  return (
    <div className="flex flex-wrap gap-x-5 gap-y-2">
      {kids.map((k) => (
        <label key={k.id} className="flex items-center gap-2">
          <input type="checkbox" name="kidIds" value={k.id} defaultChecked={checked(k.id)} className="size-5" />
          <span>{k.name}</span>
        </label>
      ))}
    </div>
  );
}

export function InviteForm({ kids }: { kids: Kid[] }) {
  const t = useTranslations("Helpers.parent");
  const [state, action, pending] = useActionState(inviteHelperAction, { status: "idle" } as InviteState);
  const hydrated = useHydrated();
  const v = state.values;
  return (
    <div className="flex flex-col gap-4">
      {state.status === "done" && state.emailed && <Alert>{t("invitedEmail", { email: state.email ?? "" })}</Alert>}
      {state.status === "done" && state.email && !state.emailed && <Alert tone="error">{t("emailFailed")}</Alert>}
      {state.status === "done" && state.link && !state.email && (
        <>
          <Alert>{t("invitedText")}</Alert>
          <SharePanel link={state.link} body={t("smsBody", { link: state.link })} title={t("shareTitle")} note={t("shareNote", { name: state.name ?? "" })} />
        </>
      )}
      {state.status === "error" && state.error && <Alert tone="error">{t(`errors.${state.error}`, { max: MAX_HELPERS_PER_FAMILY })}</Alert>}
      {/* key: a fresh form after each answer (React 19 resets forms; on error it comes back with what was typed). */}
      <form key={state.nonce ?? "initial"} action={action} className="flex flex-col gap-4" data-testid="invite-form">
        <LocaleField />
        <TextField label={t("name")} hint={t("nameHint")} name="displayName" required maxLength={HELPER_NAME_MAX} defaultValue={v?.displayName ?? ""} autoComplete="off" />
        <TextField label={t("email")} hint={t("emailHint")} name="email" type="email" maxLength={254} defaultValue={v?.email ?? ""} autoComplete="off" />
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-2 text-sm font-semibold">{t("kids")}</legend>
          {/* All ticked by default ("all my children"); the parent unticks to choose. */}
          <KidBoxes kids={kids} checked={(id) => (v ? v.kidIds.includes(id) : true)} />
        </fieldset>
        <Button type="submit" pending={pending} disabled={!hydrated} className="self-start">
          {t("invite")}
        </Button>
      </form>
    </div>
  );
}

export function HelperRow({
  helper,
  kids,
}: {
  helper: { id: string; displayName: string; email?: string; status: "invited" | "active" | "off"; invitedBy: "email" | "text"; kidIds: string[] };
  kids: Kid[];
}) {
  const t = useTranslations("Helpers.parent");
  const [state, action, pending] = useActionState(helperAction, { status: "idle" } as HelperActionState);
  const hydrated = useHydrated();
  const names = kids.filter((k) => helper.kidIds.includes(k.id)).map((k) => k.name);
  const off = helper.status === "off";
  return (
    <li className="flex flex-col gap-3 py-4" data-testid="helper-row" data-id={helper.id} data-status={helper.status}>
      <div>
        <p className="font-semibold">{helper.displayName}</p>
        <p className="text-sm text-muted">
          {t(`status.${helper.status}`)}
          {helper.email ? ` · ${helper.email}` : helper.invitedBy === "text" ? ` · ${t("viaText")}` : ""}
        </p>
        <p className="text-sm">{names.length ? t("kidsLine", { names: names.join(", ") }) : t("kidsNone")}</p>
      </div>
      {state.status === "error" && state.error && <Alert tone="error">{t(`errors.${state.error}`, { max: MAX_HELPERS_PER_FAMILY })}</Alert>}
      {state.status === "done" && state.op === "kids" && <Alert>{t("saved")}</Alert>}
      {state.status === "done" && state.link && state.mode === "active" && (
        <SharePanel link={state.link} body={t("newLinkSmsBody", { link: state.link })} title={t("newLinkTitle")} note={t("newLinkNote")} />
      )}
      {/* An EMAILED invite's link is never sent back to the parent (accepting it proves the helper's address). */}
      {state.status === "done" && !state.link && state.mode === "invited" && state.emailed && <Alert>{t("invitedEmail", { email: helper.email ?? "" })}</Alert>}
      {state.status === "done" && !state.link && state.mode === "invited" && !state.emailed && <Alert tone="error">{t("emailFailed")}</Alert>}
      {state.status === "done" && state.link && state.mode === "invited" && (
        <SharePanel link={state.link} body={t("smsBody", { link: state.link })} title={t("shareTitle")} note={t("shareNote", { name: helper.displayName })} />
      )}
      <form key={state.nonce ?? "initial"} action={action} className="flex flex-col gap-3">
        <LocaleField />
        <input type="hidden" name="id" value={helper.id} />
        <div className="flex flex-wrap gap-2">
          {off ? (
            <Button type="submit" name="op" value="on" variant="secondary" pending={pending} disabled={!hydrated} data-testid="helper-on">
              {t("switchOn")}
            </Button>
          ) : (
            <Button type="submit" name="op" value="off" variant="secondary" pending={pending} disabled={!hydrated} data-testid="helper-off" title={t("switchOffNote")}>
              {t("switchOff")}
            </Button>
          )}
          {helper.status === "invited" && (
            <Button type="submit" name="op" value="link" variant="secondary" pending={pending} disabled={!hydrated} data-testid="helper-link">
              {t("newInvite")}
            </Button>
          )}
        </div>
        {!off && <p className="text-sm text-muted">{t("switchOffNote")}</p>}
        {!off && (
          <details className="rounded-lg border border-foreground/15 p-3">
            <summary className="cursor-pointer text-sm font-semibold">{t("changeKids")}</summary>
            <div className="mt-3 flex flex-col gap-3">
              <KidBoxes kids={kids} checked={(id) => helper.kidIds.includes(id)} />
              <Button type="submit" name="op" value="kids" variant="secondary" size="sm" pending={pending} disabled={!hydrated} className="self-start" data-testid="helper-kids">
                {t("saveKids")}
              </Button>
            </div>
          </details>
        )}
      </form>
    </li>
  );
}
