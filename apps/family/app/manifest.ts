// /manifest.webmanifest: the family home-screen icon opens AS AN APP (display "standalone", owner 2026-12-21): iPhones
// show web notifications (good-deed reminders) only for a Home Screen web app in this mode. Store + admin stay "browser".
import { appManifest, APP_ICON_THEMES } from "@repo/ui/app-icon";

export default function manifest() {
  return appManifest({ name: "Spirit of Santa", shortName: "Spirit of Santa", theme: APP_ICON_THEMES.family, display: "standalone" });
}
