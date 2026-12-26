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

## Not confirmed: prove in step E0 or before release
1. Opening a popup counts as "invoking", so `activeTab` is granted.
2. A popup `fetch` works with only our server's CORS headers, without a host permission.
3. Edge gives the extension its own id (then both ids go on the allow list).
4. Microsoft Family Safety rules for extensions on child accounts.
5. The exact Chrome fee.
