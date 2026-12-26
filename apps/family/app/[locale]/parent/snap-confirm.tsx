"use client";
/**
 * Snap a Gift S5: "Is this the right gift?" for ONE close match the elves found (parent area, behind the PIN).
 * Two tiny forms (Yes / No) posting to snapConfirmAction; every rule is re-checked on the server. The text values
 * (child name, admin-typed title, AI-named product) arrive as props and are rendered as plain text (React escapes).
 */
import { useActionState } from "react";
import { useTranslations } from "next-intl";
import { Alert } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { TextField } from "@repo/ui/text-field";
import { useHydrated } from "@repo/ui/use-hydrated";
import { snapConfirmAction, snapLinkAction, type SnapParentState } from "./snap-actions";

const INITIAL: SnapParentState = { status: "idle" };

export function SnapConfirmRow({ id, kidName, title, product, magic }: { id: string; kidName: string; title: string; product: string; magic: string }) {
  const t = useTranslations("Snap.parent");
  const [state, action, pending] = useActionState(snapConfirmAction, INITIAL);
  const hydrated = useHydrated();
  return (
    <li className="flex flex-col gap-2" data-testid="snap-confirm" data-id={id}>
      <p className="text-sm">{t("confirmItem", { name: kidName, title, product, magic })}</p>
      {state.status === "error" && state.error && <Alert tone="error">{t(`errors.${state.error}` as never)}</Alert>}
      <form key={state.nonce ?? "initial"} action={action} className="flex flex-wrap gap-2">
        <input type="hidden" name="id" value={id} />
        <Button type="submit" name="answer" value="yes" variant="primary" pending={pending} disabled={!hydrated} data-testid="snap-yes">
          {t("confirmYes")}
        </Button>
        <Button type="submit" name="answer" value="no" variant="secondary" pending={pending} disabled={!hydrated} data-testid="snap-no">
          {t("confirmNo")}
        </Button>
      </form>
    </li>
  );
}

/**
 * One LINK the child sent: which shop, the page's price (a hint) and the present's name, which the parent may correct.
 * The link can go to ANY website, so its site is spelled out, and the opened page learns nothing about us (noreferrer).
 */
export function SnapLinkRow({ id, kidName, title, url, host, price }: { id: string; kidName: string; title: string; url: string; host: string; price: string }) {
  const t = useTranslations("Snap.parent");
  const [state, action, pending] = useActionState(snapLinkAction, INITIAL);
  const hydrated = useHydrated();
  return (
    <li className="flex flex-col gap-2" data-testid="snap-link-row" data-id={id}>
      <p className="text-sm">
        {t("linkItem", { name: kidName, host })} {price && t("linkPrice", { price })}{" "}
        <a href={url} target="_blank" rel="noopener noreferrer nofollow" className="break-all underline underline-offset-4">
          {t("linkOpen")}
        </a>
      </p>
      {state.status === "error" && state.error && <Alert tone="error">{t(`errors.${state.error}` as never)}</Alert>}
      <form key={state.nonce ?? "initial"} action={action} className="flex flex-col gap-2">
        <input type="hidden" name="id" value={id} />
        <TextField label={t("linkName")} name="title" maxLength={200} autoComplete="off" defaultValue={state.values?.title ?? title} className="max-w-xl" />
        <div className="flex flex-wrap gap-2">
          <Button type="submit" name="answer" value="yes" variant="primary" pending={pending} disabled={!hydrated} data-testid="snap-link-yes">
            {t("linkYes")}
          </Button>
          <Button type="submit" name="answer" value="no" variant="secondary" pending={pending} disabled={!hydrated} data-testid="snap-link-no">
            {t("confirmNo")}
          </Button>
        </div>
      </form>
    </li>
  );
}
