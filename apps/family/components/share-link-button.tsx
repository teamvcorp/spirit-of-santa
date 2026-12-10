"use client";
/**
 * "Share" for a child's donation link (/k/<token>, deed helpers H4). Uses the phone's own share sheet (Web Share API:
 * the family picks the app and the people) and falls back to copying the link where sharing isn't available (most
 * desktop browsers). Nothing is sent by Spirit of Santa, and no new dependency: both are built into the browser.
 *
 * The text names only the child's DISPLAY NAME (what the /k/ page itself shows). The link preview other apps build is
 * the site's generic brand card: the /k/ page sets no child-specific Open Graph tags (never a name or a picture).
 */
import { useState } from "react";
import { Button } from "@repo/ui/button";
import { useHydrated } from "@repo/ui/use-hydrated";

type Props = { url: string; title: string; text: string; shareLabel: string; copyLabel: string; copiedLabel: string };

export function ShareLinkButton({ url, title, text, shareLabel, copyLabel, copiedLabel }: Props) {
  const hydrated = useHydrated();
  const [copied, setCopied] = useState(false);
  // Decided after hydration only: the server can't know, and guessing would make the button flip on load.
  const canShare = hydrated && typeof navigator !== "undefined" && typeof navigator.share === "function";
  const copy = () =>
    navigator.clipboard
      ?.writeText(url)
      .then(() => setCopied(true))
      .catch(() => {});
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="share-kid-link">
      {canShare ? (
        // A cancelled share sheet rejects (AbortError): that is the person's choice, not an error to show.
        <Button type="button" variant="festive" onClick={() => navigator.share({ title, text, url }).catch(() => {})} data-testid="share-button">
          {shareLabel}
        </Button>
      ) : (
        <Button type="button" variant="festive" disabled={!hydrated} onClick={copy} data-testid="copy-link-button">
          {copied ? copiedLabel : copyLabel}
        </Button>
      )}
    </div>
  );
}
