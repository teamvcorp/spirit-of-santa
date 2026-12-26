"use client";
/**
 * Live barcode scanner (owner 2026-12-26: "auto snap ... once we see the upc like door dash does"). The camera shows
 * in the page, our own reader (@repo/lib/barcode-scan) looks at a few frames a second ON THE PHONE, and the moment the
 * same number is read twice it is handed to `onScan`. No button to press, no picture made, nothing sent but digits.
 *
 * While it looks, it tells the child what to change (too dark / closer / glare) instead of failing.
 * The camera is stopped on success, on Close, when the page is hidden and when this component goes away: the phone's
 * camera light must never stay on. Needs `Permissions-Policy: camera=(self)` (family app only, security-headers.ts).
 */
import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { readBarcodeFrame } from "@repo/lib/barcode-scan";
import { buttonClass } from "@repo/ui/button";

/** The box the child sees and the part of the frame we read are the same shape: what you see is what is scanned. */
const SHAPE = 0.62;
const EVERY_MS = 120;
const DARK = 45;
/** Tips by turns while nothing is found: the usual reasons a barcode can't be read. */
const TIPS = ["aim", "closer", "farther", "glare", "steady"] as const;
type Tip = (typeof TIPS)[number] | "dark";

export function BarcodeScanner({ onScan, onClose }: { onScan: (upc: string) => void; onClose: (why: "closed" | "noCamera") => void }) {
  const t = useTranslations("Snap.scan");
  const video = useRef<HTMLVideoElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const [tip, setTip] = useState<Tip>("aim");
  // Always the newest callbacks, without restarting the camera when the parent re-renders.
  const calls = useRef({ onScan, onClose });
  useEffect(() => {
    calls.current = { onScan, onClose };
  });

  useEffect(() => {
    // To the top of the screen: the tips under the camera view would otherwise sit behind the bottom menu.
    root.current?.scrollIntoView({ block: "start" });
    let stopped = false;
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      stopped = true;
      clearTimeout(timer);
      stream?.getTracks().forEach((track) => track.stop());
    };
    const hidden = () => {
      if (document.visibilityState !== "hidden" || stopped) return;
      stop();
      calls.current.onClose("closed");
    };
    document.addEventListener("visibilitychange", hidden);

    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } } });
      } catch {
        // Not allowed, no camera, or in use: the form then offers the "take a picture" way.
        if (!stopped) calls.current.onClose("noCamera");
        return;
      }
      const el = video.current;
      if (stopped || !el) return stream.getTracks().forEach((track) => track.stop());
      el.srcObject = stream;
      await el.play().catch(() => undefined);
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      const started = Date.now();
      let last = "";
      const look = () => {
        if (stopped) return;
        if (ctx && el.videoWidth > 0) {
          const w = el.videoWidth;
          const h = Math.min(el.videoHeight, Math.round(w * SHAPE));
          canvas.width = Math.min(1280, w);
          canvas.height = Math.round((canvas.width * h) / w);
          ctx.drawImage(el, 0, (el.videoHeight - h) / 2, w, h, 0, 0, canvas.width, canvas.height);
          const seen = readBarcodeFrame(ctx.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height);
          if (seen.upc && seen.upc === last) {
            stop();
            navigator.vibrate?.(80);
            calls.current.onScan(seen.upc);
            return;
          }
          if (seen.upc) last = seen.upc;
          setTip(seen.light < DARK ? "dark" : TIPS[Math.floor((Date.now() - started) / 4000) % TIPS.length]!);
        }
        timer = setTimeout(look, EVERY_MS);
      };
      look();
    })();

    return () => {
      document.removeEventListener("visibilitychange", hidden);
      stop();
    };
  }, []);

  return (
    <div ref={root} className="flex scroll-mt-4 flex-col gap-3" data-testid="snap-scanner">
      <div className="relative w-full overflow-hidden rounded-2xl bg-black" style={{ aspectRatio: `1 / ${SHAPE}` }}>
        <video ref={video} playsInline muted autoPlay className="h-full w-full object-cover" aria-label={t("view")} />
        <div aria-hidden="true" className="pointer-events-none absolute inset-x-[8%] inset-y-[20%] rounded-xl border-4 border-white/80" />
      </div>
      <p role="status" className="font-semibold" data-testid="snap-scan-tip" data-tip={tip}>
        {t(`tips.${tip}`)}
      </p>
      <p className="text-sm text-muted">{t("private")}</p>
      <button type="button" className={buttonClass("secondary", "self-start")} onClick={() => onClose("closed")} data-testid="snap-scan-close">
        {t("close")}
      </button>
    </div>
  );
}
