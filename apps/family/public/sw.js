/*
 * Spirit of Santa service worker: good-deed reminders ONLY (docs/plans/deed-reminders.md, docs/vendor/web-push.md).
 *
 * Teaching notes:
 *  - A service worker is a small script the phone keeps even when our page is closed, so it can show a notification
 *    when Apple/Google/Mozilla/Microsoft deliver our push message.
 *  - This one handles exactly two events: `push` (show the notification) and `notificationclick` (open the child's
 *    page). There is deliberately NO `fetch` handler and NO cache: pages always come fresh from our server, and nothing
 *    personal is ever stored on the phone by this worker.
 *  - Safari revokes permission for a site that receives a push without showing a notification, so `push` ALWAYS shows
 *    one (generic words if the message can't be read).
 *  - The page to open comes from our own (encrypted) message, but we still check it is a path on THIS site before
 *    opening it: never a link to another site.
 * Registered only by the parent's "Phone reminders" page (/parent/reminders); served with Cache-Control: no-cache.
 */
"use strict";

var FALLBACK = { title: "Spirit of Santa", body: "", url: "/" };

/** A same-origin path like "/kids/<id>" or "/es/kids/<id>"; anything else becomes "/". */
function safePath(raw) {
  if (typeof raw !== "string" || raw.length > 200 || raw.charAt(0) !== "/" || raw.charAt(1) === "/" || raw.indexOf("\\") !== -1) return "/";
  try {
    var u = new URL(raw, self.location.origin);
    return u.origin === self.location.origin ? u.pathname + u.search : "/";
  } catch {
    return "/";
  }
}

/** Plain short text only (the notification shows text, never HTML). */
function text(raw, fallback, max) {
  return typeof raw === "string" && raw.length > 0 ? raw.slice(0, max) : fallback;
}

self.addEventListener("push", function (event) {
  var data = FALLBACK;
  try {
    data = event.data ? event.data.json() : FALLBACK;
  } catch {
    data = FALLBACK;
  }
  if (!data || typeof data !== "object") data = FALLBACK;
  var tag = typeof data.tag === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(data.tag) ? data.tag : undefined;
  event.waitUntil(
    self.registration.showNotification(text(data.title, FALLBACK.title, 80), {
      body: text(data.body, "", 200),
      icon: "/icon/192",
      tag: tag,
      // A newer reminder for the same child REPLACES the older notification (same tag). Without renotify the phone
      // would swap it silently; with it, the child still hears/feels the new one. Only valid together with a tag.
      renotify: tag !== undefined,
      data: { url: safePath(data.url) },
    }),
  );
});

self.addEventListener("notificationclick", function (event) {
  event.notification.close();
  var path = safePath(event.notification.data && event.notification.data.url);
  event.waitUntil(
    self.clients.openWindow(path).catch(function () {
      return null;
    }),
  );
});
