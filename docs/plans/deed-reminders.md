# Good-deed reminders on the phone (web push), owner 2026-12-21

**Status:** R1 + R2 + R3 built 2026-12-21 on the local branch `deed-reminders` (not pushed, not merged). E2E
`scripts/e2e/browser-deed-reminders.ts` 63/63. Cron decision: Vercel Hobby allows 100 cron jobs per project (once a
day each), so the family app got a second cron (`/api/cron/reminders`, `0 22 * * *`); the store cron stays.
Privacy + parent consent versions 2026-12-21: wording PENDING LAWYER REVIEW (lawyer-packet §5e).
Independent review fixes 2026-12-21 (one fix commit): PIN `?next=` allow-list regression fixed + unit test; failure
rules never delete a working phone (below); the job walks families WITH phones (cursor, pages, time budget,
`incomplete`); `renotify`; the approval push runs in `after()`; a moved phone gets a new row; Topic/tag = HMAC of the
child id; duplicate-key never logged; "turn reminders on again" help instead of `pushsubscriptionchange`; the tap
subscribes first (Safari gesture). E2E `browser-deed-reminders.ts` 71/71.

## What the owner asked
"Notification on the phone that has the app added to the home page, when a deed is requested and approved by parents,
that reminds kids to do the good deeds."

## Owner answers (2026-12-21)
| Question | Answer |
|---|---|
| Home-screen icon | **Opens as an app** (manifest `display: "standalone"`). iPhones only show web notifications for a Home-Screen app in this mode; Android works either way. |
| Wording (lock screen) | **Child's display name**: "Mia, a new good deed is waiting for you! 🎄". Never the deed text, the helper/requester, or where. |
| When | **Right away when the parent says Yes**, then **after school (~4 pm Central) every 2 days** until done, **at most 3 reminders**, plus **one the day before it expires**. |
| Who turns it on | **Parent, per phone, ticks which children** (parent area, PIN). Each phone can differ (a child's tablet = only that child). |

This CHANGES the Phase 7 decision "notifications: email only, parents only": push notifications now go to a family
device for children's deed reminders only. Everything else stays email-to-parents.

## How web push works (teaching notes)
1. The page registers a **service worker** (`/sw.js`), a small script the phone keeps even when the app is closed.
2. After the parent taps a button (browsers require a tap), the page asks for notification permission and calls
   `pushManager.subscribe({ applicationServerKey: <our VAPID public key> })`. The browser's push service (Apple, Google,
   Mozilla, Microsoft) returns a **subscription**: an endpoint URL + two keys (`p256dh`, `auth`).
3. We store it. To notify, our server POSTs to that endpoint with:
   - a **VAPID** JWT signed with our private key (RFC 8292) — proves the message is from us;
   - the message **encrypted** for that device (RFC 8291, aes128gcm) — the push service can't read it.
4. The push service wakes the service worker, which shows the notification. A tap opens the child's page.
No outside library: Node's built-in `crypto` does ECDH P-256, HKDF, AES-128-GCM and ES256 (owner rule: no new deps
except the Anthropic SDK). Specs saved locally in `docs/vendor/web-push.md`.

## Design
**Keys (owner pastes into Vercel family project, Production + Preview):** `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`,
`VAPID_SUBJECT` (`mailto:` the program's support address). `npm run push:keys` prints a NEW pair locally for the owner;
Claude never prints or reads the production values. Without keys the feature hides itself (no errors).

**Manifest + app mode:** family manifest `display: "standalone"` (admin/store unchanged). Because there is no browser
bar in app mode, the family header gets a Back button shown only when `display-mode: standalone`.

**Service worker `apps/family/public/sw.js`:** ONLY `push` and `notificationclick` handlers. No `fetch` handler and no
caching (pages always come fresh; nothing personal is stored on the phone). The click opens a same-origin path only
(the payload's URL is checked). Served `Cache-Control: no-cache`; CSP gets `worker-src 'self'`.

**Model `PushDevice`:** familyId, kidIds[] (the ticked children), endpoint (unique), keys (select: false), locale,
label ("iPhone", "Android"), createdAt, lastSentAt, failCount. Endpoint must be `https:` on an ALLOWED push host
(Apple `*.push.apple.com`, Google `fcm.googleapis.com`, Mozilla `updates.push.services.mozilla.com`, Microsoft
`*.notify.windows.com`): blocks SSRF (we never POST to an address someone typed in).

**Parent page `/parent/reminders` (PIN):** "Turn on reminders on this phone" → tick children → allow → saved.
Lists this family's phones (label + children + "Remove"). "Send a test" button. On an iPhone not opened from the
Home Screen: step-by-step "Add to Home Screen first" help. Linked from the parent dashboard and the kid's deed board.

**When a notification goes out:**
- `parentDecideOffer` Yes → it returns `approvedFor` (family + children); the server action sends the push in
  `after()` (next/server), so the parent's tap never waits for a push service (never blocks or fails the approval).
- Reminder job (new): approved offers not done yet → every 2 days after approval at ~4 pm Central, max 3, plus one
  the day before the offer expires. Stops when done/expired/cancelled. Idempotent (offer fields `remindersSent`,
  `lastReminderAt`, `expiryReminderAt`; compare-and-set).
- Cron: second family cron `/api/cron/reminders` at 22:00 UTC (4 pm CST / 5 pm CDT). R2 checks the Vercel cron limit
  for this plan from the docs (saved locally); if a third cron is not allowed, the store's `purge-signups` moves into
  the family money job to free the slot.

**Delivery rules:** TTL 12 h, `Urgency: normal`, `Topic` per child = HMAC of the child's id, never the id (a newer
reminder replaces an unread older one; `renotify` so it still alerts). 404/410 → delete the device. 401/403 (our
keys/config) → loud error log, never counted or deleted. 429/5xx/timeouts/network → counted at most once per Central
day; deleted after failures on 5 different days with no success between; a success resets. Never logs endpoint or keys.

**Privacy/legal:** Privacy page "Phone reminders" section EN+ES (what's stored, how to turn off); lawyer packet line
(notifications that a child sees, set up by the parent). Data export lists phones (label + date); deleting a child
removes it from every device; deleting the family deletes its devices.

## Slices
- **R1 push core + opt-in:** docs/vendor/web-push.md, `@repo/push` (VAPID JWT, RFC 8291 encryption, send, host
  allowlist), PushDevice model, keys script, manifest standalone + Back button, sw.js + CSP, `/parent/reminders`,
  test notification. Unit tests (encrypt → decrypt round trip, JWT verifies with the public key, allowlist).
- **R2 notifications:** approval push in parentDecideOffer, reminder job + cron, schedule as a pure function (tests),
  EN+ES copy (glossary + back-translation).
- **R3 compliance:** privacy section, export/erase, lawyer line, page audit, security review.

## Owner steps after deploy
1. `npm run push:keys` locally → paste the three values into Vercel **family** (Production + Preview) → redeploy.
2. On a phone: open spiritofsanta.com, Share → **Add to Home Screen**, open it from the icon, parent area →
   Phone reminders → tick children → Turn on reminders → "Send a test". (An icon added BEFORE this deploy opens the
   browser, not the app: remove it and add it again so iPhone notifications work.)
3. `npm run db:sync-indexes` with the production URI (docs/PRODUCTION-SETUP.md section 4) for the new PushDevice indexes.
