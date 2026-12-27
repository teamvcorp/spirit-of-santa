# Browser extensions (Chrome + Edge, Manifest V3): notes

Checked 2026-12-26 for [the extension plan](../plans/browser-extension.md). Recheck before building.

## Versions seen
- Chrome stable (Windows): 160.0.8195.45 (Google Version History API).
- npm: `@types/chrome` 0.3.10. (Looked at but not planned: `esbuild` 0.28.2, `wxt` 0.21.5.)
- Repo: Next 16.4.5, Zod 4.6.7, Mongoose 9.11.4, TypeScript 6.0.3.

## Permissions
- `activeTab`: temporary access to the current tab after the user invokes the extension; ends on navigation or close;
  no install warning; not on `chrome://` pages.
  https://developer.chrome.com/docs/extensions/develop/concepts/activeTab
- `scripting.executeScript` works with `activeTab`. Default world is ISOLATED (page scripts can't touch ours). The
  function is serialized: pass data only through `args`.
  https://developer.chrome.com/docs/extensions/reference/api/scripting
- `activeTab`, `scripting`, `storage` list no warning. Host permissions do trigger one.
  https://developer.chrome.com/docs/extensions/reference/permissions-list
- `action.onClicked` does not fire when the action has a popup.
  https://developer.chrome.com/docs/extensions/reference/api/action

## Storage
- `storage.session`: memory only, hidden from content scripts by default. Use for the short token.
- `storage.local`: on disk, kept until uninstall, exposed to content scripts by default. The page mentions no
  encryption. https://developer.chrome.com/docs/extensions/reference/api/storage
- Store FAQ: user data must be sent over HTTPS and stored at rest with strong encryption; authentication information
  is user data. https://developer.chrome.com/docs/webstore/program-policies/user-data-faq

## Network
- Docs say extension pages and service workers reach other origins with host permissions; content scripts always follow
  normal cross-origin rules. https://developer.chrome.com/docs/extensions/develop/concepts/network-requests

## Store rules
- Privacy policy, prominent disclosure and affirmative consent, single narrow purpose, narrowest permissions, no remote
  code, a Limited Use statement on our website. Web browsing activity only for a user-facing feature.
  https://developer.chrome.com/docs/webstore/program-policies/policies
- Chrome: one-time registration fee (amount not on the page), 2-step verification, review usually a few days, up to a
  few weeks. https://developer.chrome.com/docs/webstore/review-process
- Unlisted = anyone with the link; Private = named users.
  https://developer.chrome.com/docs/webstore/cws-dashboard-distribution
- Edge: no registration fee; certification up to seven business days; remove `update_url`; no "Chrome" in the name.
  https://learn.microsoft.com/en-us/microsoft-edge/extensions/publish/publish-extension
- `key` in the manifest keeps the extension id stable in development.
  https://developer.chrome.com/docs/extensions/reference/manifest/key

## Children's accounts and phones
- Family Link: a parent can allow or block adding extensions.
  https://support.google.com/families/answer/7087030
- Web Share Target needs the web app installed; limited support.
  https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Manifest/Reference/share_target
- From search summaries only (not confirmed on official pages): ordinary Chrome on Android has no general extension
  support; Edge on Android supports a limited set; Safari on iPhone has no Web Share Target
  (https://caniuse.com/wf-app-share-targets).

## Proven in step E0 (2026-12-26, Chrome 159.0.8154.113 and Edge 159.0.4402.78, same result in both)
Throwaway extension with only activeTab + scripting + storage, a local test page and server.
1. Triggering the toolbar action with a popup grants `activeTab`: the popup read the page's title, address and product
   data. The same popup opened WITHOUT the action was refused ("Cannot access contents of the page").
2. A popup POST with an Authorization header works with only the server's CORS headers, no host permission. Without
   those headers it is refused. Gotcha: `activeTab` also lifts CORS for the host of the page being read.
3. A non-extractable P-256 key kept in IndexedDB survives closing the popup, signs (64 bytes) and refuses export.

Test recipe (no new dependency): playwright-core `launchPersistentContext` with `--enable-unsafe-extension-debugging` and
`ignoreDefaultArgs: ["--disable-extensions"]`, then CDP `Extensions.loadUnpacked` and `Extensions.triggerAction` (use the
target of type "tab"). `Extensions.getStorageItems` failed ("No associated browser context").
Limits of the proof: the action was triggered by the test protocol, not a hand click, and the server was on this computer,
not our HTTPS site. Check both by hand in E5.

## Phones (searched 2026-12-26; news and blog pages, not official ones)
Chrome on iPhone/iPad has no add-ons. Edge on iPhone allows only a short list picked by Microsoft, behind a setting
(https://www.ghacks.net/2025/07/03/microsoft-edge-for-ios-now-lets-you-install-extensions/). So a phone is sent to "Paste a link",
never told to download a browser. Safari add-ons are sold inside App Store apps: needs a Mac and a paid Apple account; not planned.

## Learned while building (E5)
- No `storage` permission needed: the key lives in IndexedDB, the token in the window's memory, the last child in localStorage.
- Playwright sees an add-on's window only with PW_CHROMIUM_ATTACH_TO_OTHER=1.
- A preflight request can't follow a redirect: use https://www.spiritofsanta.com, not the short address.

## Not confirmed: check before release
1. Edge gives the store version its own id (then both ids go on the allow list).
2. Microsoft Family Safety rules for extensions on child accounts.
3. The exact Chrome fee.

## What big shops' pages tell the add-on (looked at once each, 2026-12-26)
- **LEGO:** product data (JSON-LD) with name and price. Works by itself.
- **Walmart:** no product data. Price = `<span itemprop="price" data-seo-id="hero-price">$24.97</span>`; page data in `#__NEXT_DATA__`
  → `props.pageProps.initialData.data.product` (`usItemId`; `upc` is expected there but NOT seen by us yet). Shows "Robot or human?" to test browsers: don't automate it.
- **Target:** no product data. Price drawn late (`data-test="product-price"`, NOT seen by us yet); barcode = `primary_barcode` in a script.
- **Amazon:** gave our test browser an empty page. Owner by hand 2026-12-26: price right (`#corePrice…`), name wrong/missing in 1.0.1; since 1.0.2 the name comes from `#productTitle`. Target by hand: good.
