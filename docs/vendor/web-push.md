# Web push (good-deed reminders) — local spec notes

Saved 2026-12-21 for the deed-reminders feature (plan: `docs/plans/deed-reminders.md`, code: `packages/push`).
We implement the protocol ourselves with `node:crypto` (owner rule: no new npm dependencies). Everything below was
copied from the official pages named in each heading (fetched 2026-12-21). Quotes are verbatim; the rest are short
summaries of what the page says. If a browser/push service starts refusing our requests, re-read these pages first.

## 1. The pieces (RFC 8030 + Push API)

1. Browser (user agent) subscribes with our VAPID public key → gets a subscription: `endpoint` (an https URL on the
   browser vendor's push service) + `keys.p256dh` (P-256 public key, 65 bytes uncompressed, base64url) + `keys.auth`
   (16 random bytes, base64url).
2. Our server POSTs an ENCRYPTED body to `endpoint` with a VAPID `Authorization` header.
3. The push service wakes the site's service worker (`push` event), which must show a notification.

### RFC 8030 headers we send (https://www.rfc-editor.org/rfc/rfc8030)
- `TTL` (seconds, REQUIRED): "An application server MUST include the TTL (Time-To-Live) header field in its request
  for push message delivery." After TTL the push service drops an undelivered message. We use 12 h (43200).
- `Urgency`: one of `very-low | low | normal | high`. We use `normal`.
- `Topic`: "the Topic header field MUST be restricted to no more than 32 characters from the URL and a filename-safe
  Base 64 alphabet". "A push message with a topic replaces any outstanding push message with an identical topic."
  We use one topic per child, so an unread older reminder is replaced. The topic is NOT the child's id (push services
  see it): `pushTopic(kidId)` = base64url(HMAC-SHA256(purpose key "sos/push-topic/v1", kidId)) cut to 32 chars, the
  purpose key derived from NEXTAUTH_SECRET by `@repo/auth/purpose-key` (no new env var). The notification `tag` in
  the payload is the same value, so the phone also replaces the older notification.
- Status codes: 201 Created = accepted. "A push service MUST return a 404 (Not Found) status code if an application
  server attempts to send a push message to an expired push message subscription." 410 (Gone) is the push service
  giving up on a message; Apple uses 410 for "The device token has expired" (§5). We delete the device on 404 or 410.
  413 payload too large, 429 too many requests.
- **Our failure rules (review fix 2026-12-21; `packages/push/src/send.ts` + `settle` in `packages/deeds/src/push-devices.ts`):**
  the mistake to avoid is deleting a WORKING phone. 404/410 (`gone`) → delete at once. 401/403 and other 4xx we built
  wrong (`config`) → logged loudly as an error, never counted, never deleted: the fix is ours (VAPID keys, code).
  429, 5xx, 3xx, timeouts, network errors (`failed`) → counted at most ONCE per phone per Central calendar day
  (`lastFailDay`); deleted only after failures on 5 different days with no success in between (reminders go every 2
  days, so "in a row" means 5 sending days, not 5 calendar days). A success resets the count.

## 2. VAPID (RFC 8292, https://www.rfc-editor.org/rfc/rfc8292)

- Signing key: ECDSA P-256. JWT signed with ES256 (JWS, RFC 7515/7518).
- Claims:
  - `aud` "MUST include the Unicode serialization of the origin … of the push resource URL" → `https://host` of the
    endpoint (no path).
  - `exp` "MUST be included … An "exp" claim MUST NOT be more than 24 hours from the time of the request." We use 12 h.
  - `sub` (contact) "SHOULD include a contact URI for the application server as either a "mailto:" (email) … or an
    "https:" … URI." Apple REQUIRES it (see §5: BadJwtToken "The JWT subject claim isn't a URL or mailto:").
- Header: `Authorization: vapid t=<JWT>, k=<base64url of the 65-byte uncompressed public key>`.
- JWT header `{ "typ": "JWT", "alg": "ES256" }`. ES256 signature = raw `r || s` (64 bytes), NOT DER → in Node:
  `crypto.sign("sha256", data, { key, dsaEncoding: "ieee-p1363" })`.
- "An application server MUST select a different private key for the key exchange [RFC8291] and signing the
  authentication token." (We make a fresh ECDH key per message, so this always holds.)

## 3. Message encryption (RFC 8291, https://www.rfc-editor.org/rfc/rfc8291)

Per message the SERVER makes a new P-256 ECDH key pair (`as_private`, `as_public`) and a random 16-byte `salt`.

```
ecdh_secret = ECDH(as_private, ua_public)
# HKDF-Extract(salt=auth_secret, IKM=ecdh_secret)
PRK_key = HMAC-SHA-256(auth_secret, ecdh_secret)
key_info = "WebPush: info" || 0x00 || ua_public || as_public
IKM = HMAC-SHA-256(PRK_key, key_info || 0x01)
# RFC 8188 with that IKM:
PRK = HMAC-SHA-256(salt, IKM)
cek_info = "Content-Encoding: aes128gcm" || 0x00
CEK = HMAC-SHA-256(PRK, cek_info || 0x01)[0..15]
nonce_info = "Content-Encoding: nonce" || 0x00
NONCE = HMAC-SHA-256(PRK, nonce_info || 0x01)[0..11]
```
- "An application server MUST encrypt a push message with a single record." `rs` must exceed plaintext + 1 + padding
  + 16. keyid = `as_public` (65 bytes starting 0x04), so the header is 86 bytes.
- "A push service is not required to support more than 4096 octets of payload body … this equates to, at most, 3993
  octets of plaintext."
- Exactly one `Content-Encoding: aes128gcm`; never compress.
- "The padding delimiter octet MUST be checked; values other than 0x02 MUST cause the message to be discarded."
- "The user agent and application MUST verify that the public key they receive is on the P-256 curve." Node's
  `ECDH.computeSecret` throws `ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY` for a point not on the curve; we also check length
  65 + leading 0x04 before that.

### Appendix A test vector (our unit test reproduces it exactly)
```
Plaintext:   "When I grow up, I want to be a watermelon"
as_public:   BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8
as_private:  yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw
ua_public:   BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4
ua_private:  q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94
Salt:        DGv6ra1nlYgDCS1FRnbzlw
auth_secret: BTBZMqHH6r4Tts7J_aSIgg
ecdh_secret: kyrL1jIIOHEzg3sM2ZWRHDRB62YACZhhSlknJ672kSs
PRK_key:     Snr3JMxaHVDXHWJn5wdC52WjpCtd2EIEGBykDcZW32k
IKM:         S4lYMb_L0FxCeq0WhDx813KgSYqU26kOyzWUdsXYyrg
PRK:         09_eUZGrsvxChDCGRCdkLiDXrReGOEVeSCdCcPBSJSc
CEK:         oIhVW04MRdy2XN9CiKLxTg
NONCE:       4h_95klXJ5E_qnoN
Header (rs = 4096): DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8
Ciphertext:  8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ
Full body:   DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN
```

## 4. aes128gcm record format (RFC 8188, https://www.rfc-editor.org/rfc/rfc8188)

```
+-----------+--------+-----------+---------------+
| salt (16) | rs (4) | idlen (1) | keyid (idlen) |   then the record(s)
+-----------+--------+-----------+---------------+
```
- `rs` = unsigned 32-bit big-endian; "Values smaller than 18 are invalid."
- Record = plaintext || delimiter (0x02 on the LAST record, 0x01 on others) || zero padding, then AES-128-GCM with an
  EMPTY additional data; ciphertext is 16 bytes longer (the tag).
- "On decryption, the padding delimiter is the last non-zero-valued octet of the record. A decrypter MUST fail if the
  record contains no non-zero octet."
- Nonce for record SEQ = NONCE XOR SEQ (push uses one record, SEQ 0, so the nonce is NONCE itself).

## 5. Apple (Safari / iPhone) — https://developer.apple.com/documentation/usernotifications/sending-web-push-notifications-in-web-apps-and-browsers
and WebKit blog https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/

- "Now with iOS and iPadOS 16.4, we are adding support for Web Push to Home Screen web apps." Apple doc: "Add web push
  to Home Screen web apps in iOS 16.4 or later and Webpages in Safari 16 for macOS 13 or later."
- Home Screen web app = the site was added with Share → Add to Home Screen AND its manifest has "display member set to
  standalone or fullscreen". (A plain Safari tab on iPhone has NO `PushManager`.) Owner chose `standalone` for family.
- Permission: "Provide a method for the user to grant permission with a gesture, such as clicking or tapping a button.
  When the user completes the gesture, call the push subscription method immediately from the gesture's event handler
  code." → our button calls `pushManager.subscribe()` first thing in its click handler (service worker registered
  on page load, so `ready` is already resolved).
- "Safari doesn't support invisible push notifications. Present push notifications to the user immediately after your
  service worker receives them. If you don't, Safari revokes the push notification permission for your site." → sw.js
  ALWAYS calls showNotification (generic text if the payload is unreadable); subscribe with `userVisibleOnly: true`.
- Hosts: "If your network infrastructure limits which URLs your server can access, allow access for
  `https://*.push.apple.com`." WebKit: "allow URLs from *.push.apple.com".
- Authorization: "The public key you include must match the public key you provided to PushManager.subscribe. Don't
  refresh your JWT more frequently than once per hour." → we cache one JWT per push-service origin per server process
  (12 h expiry, renewed after 11 h). (A new serverless instance makes its own; fine at our volume.)
- TTL: "it may store the notification for 30 days or fewer, depending on the value you specify."
- Errors (HTTP status): 201 success, 400 bad request, 403 authentication error, 404 invalid :path, 405 not POST,
  410 "The device token has expired.", 413 payload too large, 429 too many requests, 500, 503. JSON `reason` values
  include BadJwtToken ("The JWT is missing. The JWT is signed with the wrong private key. The JWT subject claim isn't a
  URL or mailto:. The JWT audience claim isn't the origin of the push service where you sent the request. The JWT
  expiration parameter is more than one day into the future."), VapidPkHashMismatch, BadWebPushTopic, PayloadTooLarge
  ("over the limit of 4 KB"), TooManyRequests.
- No Apple Developer Program membership is needed.

## 6. Allowed push hosts (SSRF guard, `packages/push/src/hosts.ts`)

We only ever POST to `https:` endpoints whose host is EXACTLY one of / ends with "." + one of:
| Vendor | Rule | Source |
|---|---|---|
| Apple (Safari, iPhone) | suffix `.push.apple.com` (e.g. `web.push.apple.com`) | Apple doc + WebKit blog above |
| Google (Chrome, Edge on Android, Samsung) | exact `fcm.googleapis.com` | the endpoint Chrome returns (`https://fcm.googleapis.com/fcm/send/…`) |
| Mozilla (Firefox) | exact `updates.push.services.mozilla.com` | the endpoint Firefox returns (`…/wpush/v2/…`) |
| Microsoft (Edge on Windows) | suffix `.notify.windows.com` | WNS endpoints (`https://<region>.notify.windows.com/w/?token=…`) |
Never `includes()` (`evil.com/?x=push.apple.com` or `push.apple.com.evil.com` would pass). No redirects followed
(`redirect: "manual"`, a 3xx = failure), 10 s timeout. The E2E fake receiver (`http://127.0.0.1:<port>`) is allowed
ONLY when NODE_ENV != production AND not on Vercel AND `SOS_FAKE_PUSH_ORIGIN` names that exact origin.

## 7. Vercel cron limits — https://vercel.com/docs/cron-jobs/usage-and-pricing (fetched 2026-12-21, page lastUpdated 2026-11-05)

| Plan | Number of cron jobs per project | Minimum interval | Scheduling precision |
|---|---|---|---|
| **Hobby** | 100 cron jobs | Once per day | Within the scheduled UTC hour |
| Pro | 100 cron jobs | Once per minute | Per-minute |

- "Hobby accounts are limited to cron jobs that run **once per day**. Cron expressions that would run more frequently
  will fail during deployment."
- "Vercel cannot assure a timely cron job invocation. For example, a cron job configured as `0 1 * * *` (every day at
  1 am) will trigger anywhere between 1:00 am and 1:59 am."
- "Cron Jobs are a legacy feature and will be migrated to Schedules in the future." (Still supported; no action now.)
- **Decision (2026-12-21):** a second FAMILY cron is allowed (the old "2 per account" note in our docs is out of date).
  `/api/cron/reminders` at `0 22 * * *` = 22:00–22:59 UTC = 4–5 pm Central in winter (CST), 5–6 pm in summer (CDT).
  The store's purge-signups cron stays where it is. The reminder step refuses to send outside 9 am–8 pm Central, so a
  mistaken schedule can never wake a child at night.

## 8. Service worker rules we follow (MDN: https://developer.mozilla.org/en-US/docs/Web/API/ServiceWorkerGlobalScope/push_event,
https://developer.mozilla.org/en-US/docs/Web/API/Clients/openWindow)
- `push` event: `event.data.json()`, then `event.waitUntil(self.registration.showNotification(title, options))`.
- `notificationclick`: `event.notification.close()`, then `event.waitUntil(clients.openWindow(url))`. MDN: "In
  Firefox, the method is allowed to show popups only when called as the result of a notification click event."
  "Generally this value must be a URL from the same origin as the calling script." It "resolves to a WindowClient
  object if the URL is from the same origin as the service worker or a null value otherwise." We check the origin
  ourselves first and catch a rejection.
- Our sw.js has NO `fetch` handler (no offline cache: pages always come fresh, nothing personal is stored on the
  phone) and opens only a same-origin path from the payload (checked in the worker).
- sw.js is served with `Cache-Control: no-cache` so an update is picked up on the next visit.
- `renotify` (Notifications API option, MDN showNotification): by default a notification that REPLACES one with the
  same `tag` arrives silently; `renotify: true` makes the phone alert again. It may only be set together with a tag
  (otherwise showNotification throws a TypeError), so sw.js sets `renotify: tag !== undefined`.
- `pushsubscriptionchange` (MDN, ServiceWorkerGlobalScope): fired when the browser changes or drops a subscription on
  its own. We do NOT handle it: saving a phone needs a signed-in, PIN-unlocked parent (Server Action), which a
  background worker never has, and an unauthenticated "save my new subscription" endpoint would let anyone attach a
  phone to a child. Instead the parent page says "If a phone stops getting reminders, open this page on that phone and
  turn reminders on again." (`Reminders.stopped`, EN+ES). The old endpoint then answers 404/410 and is deleted.
- User gesture (Safari): a page may only subscribe (and ask permission) while handling the user's tap, so
  `pushManager.subscribe()` is the FIRST await of the tap handler (`reminders-panel.tsx`). When our keys were rotated,
  the old subscription's key differs and browsers refuse a second key (InvalidStateError): only then do we unsubscribe
  and subscribe again (Chrome/Edge/Firefox allow it once permission is granted); if that second try fails, the old one
  is gone, so the next tap subscribes fresh inside the gesture.

## 9. Logging
- Our code logs a failed delivery by KIND only (`[push] not delivered: gone|failed <reason> <status>`; our own
  configuration problems as an ERROR `[push] NOT SENT, our configuration needs fixing (phone kept): <reason> <status>`):
  never an endpoint, a key, a child's name or a family id. A duplicate-key race when saving a phone (Mongo code 11000)
  is retried once and never reaches a log (its message would contain the endpoint).
- `next dev` prints every Server Action call with its arguments by default (Next 16 `logging.serverFunctions`,
  default `true`, "If false, Server Function invocation logging is disabled." in `next/dist/server/config-shared.d.ts`).
  The reminders action's argument is the phone's endpoint + keys, so the family app sets
  `logging: { serverFunctions: false }` in `apps/family/next.config.ts`.
- Testing in a real browser: headless Edge answers `pushManager.subscribe()` with "AbortError: Registration failed -
  permission denied" (no push service connection), so the E2E (`scripts/e2e/browser-deed-reminders.ts`) uses a test
  subscription pointing at a local fake push service; see the script header.
