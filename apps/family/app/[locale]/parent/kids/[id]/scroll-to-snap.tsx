"use client";
/**
 * Scrolls the Snap a Gift card into view when the page was opened with "#snap" (the parent dashboard's
 * "Snap a Gift: off (turn on)" link). Why a component (teaching): the card is rendered late, inside <Suspense>, so
 * it is not on the page yet at the moment the browser / Next.js looks for the "#snap" anchor, and they don't look
 * again. This runs once, when the card itself appears. It renders nothing and reads only the address bar.
 */
import { useEffect } from "react";

export function ScrollToSnap() {
  useEffect(() => {
    if (window.location.hash === "#snap") document.getElementById("snap")?.scrollIntoView({ block: "start" });
  }, []);
  return null;
}
