"use client";
/**
 * Snap a Gift, steps 2 and 3 (step 1, the search box, is plain HTML on the page itself):
 *  2. the barcode: the LIVE SCANNER (barcode-scanner.tsx, reads on the phone), or the digits typed by hand;
 *  3. a link to the present's page. When nobody knows a scanned barcode, this step says so and sends the number along.
 *
 * `paused` = the child can't send a barcode right now, for a reason that is NOT a mistake: "tooMany" = the elves are
 * checking 2 presents, "full" = no free place on the list, "limit" = today's scans are used up. Said in one friendly line;
 * the answer to the last send stays on screen. A link still works then (it waits for a grown-up first), except when full.
 */
import { startTransition, useActionState, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { BARCODE_INPUT_MAX } from "@repo/lib/photo-gifts";
import { Alert } from "@repo/ui/alert";
import { Button, buttonClass } from "@repo/ui/button";
import { TextField } from "@repo/ui/text-field";
import { useHydrated } from "@repo/ui/use-hydrated";
import { Link } from "@/i18n/navigation";
import { snapAction, type SnapState } from "./actions";
import { BarcodeScanner } from "./barcode-scanner";

const INITIAL: SnapState = { status: "idle" };

export function SnapForm({ kidId, leftToday, paused }: { kidId: string; leftToday: number; paused: "tooMany" | "full" | "limit" | null }) {
  const t = useTranslations("Snap");
  const locale = useLocale();
  const [state, action, pending] = useActionState(snapAction, INITIAL);
  const [scanning, setScanning] = useState(false);
  const [noCamera, setNoCamera] = useState(false);
  // "Scan a different barcode": forget the unknown number of the answer with this nonce.
  const [dropped, setDropped] = useState<string>();
  const need = state.status === "error" && state.nonce !== dropped ? state.upc : undefined;
  const hydrated = useHydrated();
  const busy = pending || !hydrated;

  /** The live scanner read a number: send just the digits. */
  function onScan(upc: string) {
    setScanning(false);
    const fd = new FormData();
    fd.set("kidId", kidId);
    fd.set("upc", upc);
    startTransition(() => action(fd));
  }

  const match = state.status === "done" ? state.match : undefined;
  // The Elf Shop item's own public name, in this page's language (Spanish only if the admin typed one).
  const matchName = (locale === "es" && match?.nameEs) || match?.name || "";
  const error = state.status === "error" && state.error !== "needLink" ? state.error : undefined;
  return (
    // data-nonce changes with every answer (tests wait for a NEW answer instead of reading the previous one).
    <div className="flex flex-col gap-6" data-testid="snap-form" data-nonce={state.nonce ?? ""}>
      {state.status === "done" && !pending && (
        <Alert>
          <span data-testid="snap-sent" data-match={match?.kind ?? ""} data-via={state.via}>
            {!match
              ? t(state.via === "link" ? "sentLink" : "sent")
              : match.kind === "listed"
                ? t("matchListed")
                : match.kind === "inShop"
                  ? t(state.via === "link" ? "linkInShop" : "matchInShop", { name: matchName })
                  : t(match.waitingForPrice ? "matchAddedPrice" : "matchAdded", { name: matchName })}
          </span>{" "}
          {match?.kind === "inShop" && match.itemId ? (
            <Link href={`/kids/${kidId}/gifts/${match.itemId}`} className="font-semibold underline underline-offset-4" data-testid="snap-match-link">
              {t(state.via === "link" ? "linkSee" : "matchSee")}
            </Link>
          ) : (
            <Link href={`/kids/${kidId}#wishlist`} className="font-semibold underline underline-offset-4">
              {t("back")}
            </Link>
          )}
        </Alert>
      )}
      {/* A "tooMany" / "limit" answer is already said by the friendly `paused` line below: not twice, not in red. */}
      {error && !pending && error !== paused && (
        <Alert tone="error">
          <span data-testid="snap-error" data-error={error}>
            {t(`errors.${error}`)}
          </span>
        </Alert>
      )}
      {pending && <p role="status">{t("sending")}</p>}

      {!need && (
        <section className="flex flex-col gap-3" aria-labelledby="snap-barcode">
          <h2 id="snap-barcode" className="text-lg font-semibold">
            {t("barcodeTitle")}
          </h2>
          {paused ? (
            <p role="status" className="font-semibold" data-testid="snap-paused" data-paused={paused}>
              {t(`paused.${paused}`)}
            </p>
          ) : (
            <>
              {scanning ? (
                <BarcodeScanner
                  onScan={onScan}
                  onClose={(why) => {
                    setScanning(false);
                    setNoCamera(why === "noCamera");
                  }}
                />
              ) : (
                <button
                  type="button"
                  className={buttonClass("festive", "self-start")}
                  disabled={busy}
                  onClick={() => {
                    // Very old browsers have no camera access for pages: say so; the digits can be typed.
                    const can = typeof navigator.mediaDevices?.getUserMedia === "function";
                    setNoCamera(!can);
                    setScanning(can);
                  }}
                  data-testid="snap-scan-open"
                >
                  {t("scan.open")}
                </button>
              )}
              {noCamera && (
                <p role="status" className="text-sm font-semibold" data-testid="snap-scan-no-camera">
                  {t("scan.noCamera")}
                </p>
              )}
              <form action={action} className="flex flex-wrap items-end gap-3" data-testid="snap-digits">
                <input type="hidden" name="kidId" value={kidId} />
                <TextField label={t("digits")} hint={t("barcodeHint")} name="upc" required inputMode="numeric" autoComplete="off" maxLength={BARCODE_INPUT_MAX} className="max-w-md grow" />
                <Button type="submit" variant="secondary" disabled={busy}>
                  {t("digitsSend")}
                </Button>
              </form>
              <p className="text-sm text-muted" data-testid="snap-left" data-left={leftToday}>
                {t("left", { count: leftToday })}
              </p>
            </>
          )}
        </section>
      )}

      {paused !== "full" && (
        <section className="flex flex-col gap-3" aria-labelledby="snap-link">
          <h2 id="snap-link" className="text-lg font-semibold">
            {t("linkTitle")}
          </h2>
          {need ? (
            <Alert>
              <span className="font-semibold" data-testid="snap-need-link" data-upc={need}>
                {t("needLink")}
              </span>
            </Alert>
          ) : (
            <p className="text-sm">{t("linkIntro")}</p>
          )}
          {/* Keyed by the answer: React 19 empties a form after its action, so after an error the typed values come back. */}
          <form key={state.nonce ?? "first"} action={action} className="flex flex-col items-start gap-3" data-testid="snap-link-form">
            <input type="hidden" name="kidId" value={kidId} />
            {need && <input type="hidden" name="barcode" value={need} />}
            <TextField label={t("linkUrl")} name="url" required inputMode="url" autoComplete="off" autoCapitalize="none" maxLength={4000} defaultValue={state.values?.url ?? ""} className="w-full max-w-xl" />
            <TextField label={t("linkName")} hint={t("linkNameHint")} name="title" autoComplete="off" maxLength={200} defaultValue={state.values?.title ?? ""} className="w-full max-w-xl" />
            <Button type="submit" variant={need ? "festive" : "secondary"} disabled={busy}>
              {t("linkSend")}
            </Button>
          </form>
          {need && (
            <button type="button" className="self-start py-2 underline underline-offset-4" disabled={busy} onClick={() => setDropped(state.nonce)} data-testid="snap-need-other">
              {t("needOther")}
            </button>
          )}
        </section>
      )}
    </div>
  );
}
