"use client";
/**
 * The camera button (Snap a Gift S4). No camera library (owner rule): a plain <input type=file capture> opens the
 * phone's own camera app, and a <canvas> in the browser:
 *  - applies the photo's rotation, shrinks it to ≤ PHOTO_GIFT_MAX_EDGE_PX on the long edge,
 *  - re-encodes it as JPEG, which drops EXIF (GPS location, camera, time) BEFORE it leaves the device.
 * The server re-encodes it again and checks everything; this only makes uploads small and private by default.
 * The barcode button opens the LIVE SCANNER (barcode-scanner.tsx) where the browser allows it; the file button stays as
 * the backup.
 * Nothing is shown back (no preview): the picture is never kept, here or on the server.
 */
import { startTransition, useActionState, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { PHOTO_GIFT_MAX_EDGE_PX } from "@repo/lib/limits";
import type { SnapMode } from "@repo/lib/photo-gifts";
import { Alert } from "@repo/ui/alert";
import { buttonClass } from "@repo/ui/button";
import { useHydrated } from "@repo/ui/use-hydrated";
import { Link } from "@/i18n/navigation";
import { snapAction, type SnapState } from "./actions";
import { BarcodeScanner } from "./barcode-scanner";

const INITIAL: SnapState = { status: "idle" };

/** Rotate, shrink and re-encode in the browser (EXIF dropped). Throws if the browser can't read the file. */
async function shrinkToJpeg(file: File): Promise<Blob> {
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  try {
    const scale = Math.min(1, PHOTO_GIFT_MAX_EDGE_PX / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("no canvas");
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("encode"))), "image/jpeg", 0.85));
  } finally {
    bitmap.close();
  }
}

/**
 * `paused` (UX test 2026-12-25): the child can't send another picture right now, for a reason that is NOT a mistake:
 * "tooMany" = the elves are checking 2 pictures, "full" = no free place on the list, "limit" = today's pictures are
 * used up (the child's own 3 or the family's 10). The form stays mounted so the
 * answer to the picture just sent stays on screen; the camera button is replaced by one friendly line.
 * `leftToday` is display only (the server enforces the limit in submitSnap).
 *
 * Barcode first (owner 2026-12-25): TWO camera buttons. The big one asks for the barcode on the box (one number = one
 * exact product, so the grown-ups at Spirit of Santa can verify the present); the smaller one is for a present with no
 * box. Both send the same kind of picture through the same action; `mode` says which button was used.
 *
 * Barcode match (docs/plans/upc-match.md Part B): the answer to a BARCODE picture may be `state.match` instead of
 * "the elves are checking": the toy is already in the Elf Shop, so it went straight onto the wish list ("added"), was
 * there already ("listed"), or can't go on right now ("inShop": a link to the toy's own gift page, which says why and
 * has the Add button). Fixed words + the shop item's public name; `data-match` lets the tests tell the answers apart.
 */
export function SnapForm({ kidId, leftToday, paused }: { kidId: string; leftToday: number; paused: "tooMany" | "full" | "limit" | null }) {
  const t = useTranslations("Snap");
  const [state, action, pending] = useActionState(snapAction, INITIAL);
  const [unreadable, setUnreadable] = useState(false);
  // Which button sent the LAST picture: picks the retake words when a barcode picture could not be read.
  const [lastMode, setLastMode] = useState<SnapMode>("product");
  const [scanning, setScanning] = useState(false);
  const [noCamera, setNoCamera] = useState(false);
  // "Scan another barcode" on the "take a picture now" screen: forget the answer with this nonce.
  const [dropped, setDropped] = useState<string>();
  /** The barcode nobody knows: every picture sent now carries it, until one is accepted. */
  const need = state.status === "error" && state.nonce !== dropped ? state.upc : undefined;
  const hydrated = useHydrated();
  const busy = pending || !hydrated;

  async function onPick(e: React.ChangeEvent<HTMLInputElement>, mode: SnapMode) {
    const file = e.target.files?.[0];
    e.target.value = ""; // the same picture can be picked again after a "try again"
    if (!file) return;
    setUnreadable(false);
    let jpeg: Blob;
    try {
      jpeg = await shrinkToJpeg(file);
    } catch {
      setUnreadable(true);
      return;
    }
    const fd = new FormData();
    fd.set("kidId", kidId);
    fd.set("photo", jpeg, "snap.jpg");
    fd.set("mode", mode);
    if (need) fd.set("upc", need);
    // Set together with the send, so the PREVIOUS answer keeps its own words while the picture is being shrunk.
    startTransition(() => {
      setLastMode(mode);
      action(fd);
    });
  }

  /** The live scanner read a number: send just the digits. */
  function onScan(upc: string) {
    setScanning(false);
    const fd = new FormData();
    fd.set("kidId", kidId);
    fd.set("upc", upc);
    startTransition(() => {
      setLastMode("barcode");
      action(fd);
    });
  }

  const locale = useLocale();
  const match = state.status === "done" ? state.match : undefined;
  // The Elf Shop item's own public name, in this page's language (Spanish only if the admin typed one).
  const matchName = (locale === "es" && match?.nameEs) || match?.name || "";
  const error = unreadable ? t("errors.badPhoto") : state.status === "error" && state.error && state.error !== "needPicture" ? (state.error === "reject" ? state.hint ? t(`errors.hints.${state.hint}`) : t(`errors.reject.${state.reason === "unsure" && lastMode === "barcode" ? "barcode" : (state.reason ?? "unsure")}` as never) : t(`errors.${state.error}` as never)) : null;
  return (
    // data-nonce changes with every answer (tests wait for a NEW answer instead of reading the previous one).
    <div className="flex flex-col gap-4" data-testid="snap-form" data-nonce={state.nonce ?? ""}>
      {state.status === "done" && !pending && (
        <Alert>
          <span data-testid="snap-sent" data-match={match?.kind ?? ""}>
            {!match
              ? t("sent")
              : match.kind === "listed"
                ? t("matchListed")
                : match.kind === "inShop"
                  ? t("matchInShop", { name: matchName })
                  : t(match.waitingForPrice ? "matchAddedPrice" : "matchAdded", { name: matchName })}
          </span>{" "}
          {match?.kind === "inShop" && match.itemId ? (
            <Link href={`/kids/${kidId}/gifts/${match.itemId}`} className="font-semibold underline underline-offset-4" data-testid="snap-match-link">
              {t("matchSee")}
            </Link>
          ) : (
            <Link href={`/kids/${kidId}#wishlist`} className="font-semibold underline underline-offset-4">
              {t("back")}
            </Link>
          )}
        </Alert>
      )}
      {/* A "tooMany" / "limit" answer is already said by the friendly `paused` line below: not twice, not in red. */}
      {need && (
        <Alert>
          <span className="font-semibold" data-testid="snap-need-picture" data-upc={need}>
            {t("needPicture")}
          </span>
        </Alert>
      )}
      {error && !pending && !(paused && state.error === paused && !unreadable) && (
        <Alert tone="error">
          <span data-testid="snap-error" data-error={unreadable ? "badPhoto" : state.error} data-reason={state.reason} data-hint={state.hint}>
            {error}
          </span>
        </Alert>
      )}
      {pending && <p role="status">{t(lastMode === "barcode" ? "checkingBarcode" : "sending")}</p>}
      {/* A label styled as a button opens the camera / photo picker; the input itself is visually hidden but focusable. */}
      {paused ? (
        !pending && (
          <p role="status" className="font-semibold" data-testid="snap-paused" data-paused={paused}>
            {t(`paused.${paused}`)}
          </p>
        )
      ) : (
        <>
          {/* 1. The preferred way: the barcode. Live scanner first (it finds the stripes by itself). */}
          {need ? null : scanning ? (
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
                setUnreadable(false);
                // Very old browsers have no camera access for pages: say so and leave the picture way.
                if (typeof navigator.mediaDevices?.getUserMedia === "function") {
                  setNoCamera(false);
                  setScanning(true);
                } else setNoCamera(true);
              }}
              data-testid="snap-scan-open"
            >
              {t("scan.open")}
            </button>
          )}
          {noCamera && !need && (
            <p role="status" className="text-sm font-semibold" data-testid="snap-scan-no-camera">
              {t("scan.noCamera")}
            </p>
          )}
          {/* 2. No box, no barcode: a picture of the present itself still works. */}
          <label className={buttonClass(need ? "festive" : "secondary", busy ? "pointer-events-none self-start opacity-60" : "self-start cursor-pointer")}>
            {t(need ? "needPictureButton" : "choosePresent")}
            <input type="file" name="photo" accept="image/*" capture="environment" className="sr-only" disabled={busy} onChange={(e) => onPick(e, "product")} data-testid="snap-input" />
          </label>
          {/* 3. A saved picture or a screenshot of something found online (owner 2026-12-26, kids' feedback). Same as 2, but
              WITHOUT `capture`: that attribute is what forces the phone's camera open instead of the photo gallery. */}
          <label className={buttonClass("secondary", busy ? "pointer-events-none self-start opacity-60" : "self-start cursor-pointer")}>
            {t("chooseGallery")}
            <input type="file" name="photo" accept="image/*" className="sr-only" disabled={busy} onChange={(e) => onPick(e, "product")} data-testid="snap-input-gallery" />
          </label>
          {/* 4. Backup for the scanner: one still picture of the barcode, read by the AI. While a picture of the present
              is asked for, this place holds the way back instead. */}
          {need ? (
            <button type="button" className="self-start py-2 underline underline-offset-4" disabled={busy} onClick={() => setDropped(state.nonce)} data-testid="snap-need-other">
              {t("needOther")}
            </button>
          ) : (
            <label className={busy ? "pointer-events-none self-start py-2 underline underline-offset-4 opacity-60" : "cursor-pointer self-start py-2 underline underline-offset-4"}>
              {t("chooseBarcode")}
              <input type="file" name="photo" accept="image/*" capture="environment" className="sr-only" disabled={busy} onChange={(e) => onPick(e, "barcode")} data-testid="snap-input-barcode" />
            </label>
          )}
          {/* The words come after ALL the buttons: on a phone the third button was hidden behind the bottom menu. */}
          <p className="text-sm" data-testid="snap-barcode-hint">
            {t("barcodeHint")}
          </p>
          <p className="text-sm" data-testid="snap-gallery-hint">
            {t("galleryHint")}
          </p>
          <p className="text-sm text-muted" data-testid="snap-left" data-left={leftToday}>
            {t("left", { count: leftToday })}
          </p>
        </>
      )}
    </div>
  );
}
