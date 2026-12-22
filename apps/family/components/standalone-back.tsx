"use client";
/**
 * "← Back" in the header, shown ONLY when the family site runs as a Home Screen app (manifest `display: "standalone"`,
 * owner 2026-12-21 for good-deed reminders). In app mode there is no browser bar, so without this a parent who opened
 * a page from a notification would have no way back. In a normal browser tab it renders nothing (the browser's own
 * Back button is there).
 *
 * Teaching note: `(display-mode: standalone)` is the CSS media feature for "opened from the Home Screen icon"; older
 * iPhones also expose `navigator.standalone`. Read with useSyncExternalStore so the server render (and hydration) say
 * "not standalone" and the button appears right after, with no hydration mismatch.
 */
import { useSyncExternalStore } from "react";
import { useRouter } from "@/i18n/navigation";

const QUERY = "(display-mode: standalone)";

function subscribe(onChange: () => void) {
  const mq = window.matchMedia(QUERY);
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}
const isStandalone = () => window.matchMedia(QUERY).matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;

export function StandaloneBack({ label }: { label: string }) {
  const standalone = useSyncExternalStore(subscribe, isStandalone, () => false);
  const router = useRouter();
  if (!standalone) return null;
  return (
    <button
      type="button"
      data-testid="standalone-back"
      className="font-semibold underline-offset-4 hover:underline"
      // Opened straight from a notification there may be no page to go back to: go home instead.
      onClick={() => (window.history.length > 1 ? router.back() : router.push("/"))}
    >
      ← {label}
    </button>
  );
}
