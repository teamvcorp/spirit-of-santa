"use client";
/** Opens the browser's print dialog (the labels page is plain HTML with print CSS; nothing is generated server-side). */
import { Button } from "@repo/ui/button";
import { useHydrated } from "@repo/ui/use-hydrated";

export function PrintButton({ label }: { label: string }) {
  const hydrated = useHydrated();
  return (
    <Button type="button" disabled={!hydrated} onClick={() => window.print()} className="print:hidden">
      {label}
    </Button>
  );
}
