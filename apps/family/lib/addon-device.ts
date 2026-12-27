/**
 * Can this device run our browser add-on? PURE (unit-tested). Only for choosing a helpful sentence, never for security.
 *  "ok"      Chrome, Edge or another Chromium browser on a computer
 *  "phone"   any phone or tablet. Not "get Chrome": Chrome on iPhone has no add-ons, and Edge there allows only a short
 *            list picked by Microsoft (checked 2026-12-26, docs/vendor/browser-extensions.md)
 *  "browser" Safari or Firefox on a computer: Chrome or Edge is the answer
 * An iPad says it is a Mac; a Mac has no touch screen, so touch points tell them apart.
 */
export function addonDevice(userAgent: string, touchPoints: number): "ok" | "phone" | "browser" {
  if (/iPhone|iPad|iPod|Android|Mobile/i.test(userAgent) || (/Macintosh/.test(userAgent) && touchPoints > 1)) return "phone";
  return /Chrome\//.test(userAgent) ? "ok" : "browser";
}
