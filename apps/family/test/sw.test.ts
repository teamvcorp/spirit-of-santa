// The push-only service worker (public/sw.js) run in a node `vm` sandbox with a fake `self`: no browser needed. Checks
// the rules docs/vendor/web-push.md §8 promises: only push + notificationclick, always a notification, a same-origin
// path only (safePath), renotify with a tag, no fetch handler.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

type Shown = { title: string; options: { body: string; tag?: string; renotify?: boolean; data: { url: string } } };

function loadWorker() {
  const handlers = new Map<string, (e: unknown) => void>();
  const shown: Shown[] = [];
  const opened: string[] = [];
  const self = {
    location: { origin: "https://spiritofsanta.com" },
    addEventListener: (type: string, fn: (e: unknown) => void) => handlers.set(type, fn),
    registration: { showNotification: (title: string, options: Shown["options"]) => (shown.push({ title, options }), Promise.resolve()) },
    clients: { openWindow: (url: string) => (opened.push(url), Promise.resolve(null)) },
  };
  runInNewContext(readFileSync(new URL("../public/sw.js", import.meta.url), "utf8"), { self, URL });
  const push = (data: string | null) => {
    const waits: Promise<unknown>[] = [];
    handlers.get("push")!({ data: data === null ? null : { json: () => JSON.parse(data) }, waitUntil: (p: Promise<unknown>) => waits.push(p) });
    return shown.at(-1)!;
  };
  return { handlers, shown, opened, push };
}

test("only push + notificationclick handlers (no fetch, no caching)", () => {
  const { handlers } = loadWorker();
  assert.deepEqual([...handlers.keys()].sort(), ["notificationclick", "push"]);
  const src = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  assert.doesNotMatch(src, /caches\./);
});

test("safePath: same-origin paths kept, everything else becomes '/'", () => {
  const { push } = loadWorker();
  const url = (u: unknown) => push(JSON.stringify({ title: "t", body: "b", url: u, tag: "x" })).options.data.url;
  assert.equal(url("/kids/6b29e09245da2dc7d7506438"), "/kids/6b29e09245da2dc7d7506438");
  assert.equal(url("/es/kids/6b29e09245da2dc7d7506438"), "/es/kids/6b29e09245da2dc7d7506438");
  assert.equal(url("/parent/reminders?x=1"), "/parent/reminders?x=1");
  for (const bad of ["https://evil.example/x", "//evil.example/x", "/\\evil.example", "javascript:alert(1)", "kids/1", "", 42, null, "/" + "a".repeat(250)]) {
    assert.equal(url(bad), "/", JSON.stringify(bad));
  }
});

test("always shows a notification; a tag means renotify; a bad tag is dropped", () => {
  const { push } = loadWorker();
  const ok = push(JSON.stringify({ title: "Spirit of Santa", body: "Mia, hi", url: "/", tag: "abc_-123" }));
  assert.equal(ok.options.tag, "abc_-123");
  assert.equal(ok.options.renotify, true);
  const badTag = push(JSON.stringify({ title: "Spirit of Santa", body: "x", url: "/", tag: "bad tag!" }));
  assert.equal(badTag.options.tag, undefined);
  assert.equal(badTag.options.renotify, false);
  const unreadable = push(null);
  assert.equal(unreadable.title, "Spirit of Santa");
  assert.equal(unreadable.options.data.url, "/");
  const garbage = (() => {
    const w = loadWorker();
    w.handlers.get("push")!({ data: { json: () => { throw new SyntaxError("bad"); } }, waitUntil: () => undefined });
    return w.shown[0]!;
  })();
  assert.equal(garbage.title, "Spirit of Santa");
});

test("notificationclick opens only the checked path", () => {
  const { handlers, opened } = loadWorker();
  let closed = false;
  for (const url of ["/kids/6b29e09245da2dc7d7506438", "https://evil.example/"]) {
    handlers.get("notificationclick")!({ notification: { close: () => (closed = true), data: { url } }, waitUntil: () => undefined });
  }
  assert.deepEqual(opened, ["/kids/6b29e09245da2dc7d7506438", "/"]);
  assert.equal(closed, true);
});
