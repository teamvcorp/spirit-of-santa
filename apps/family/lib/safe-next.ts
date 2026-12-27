/**
 * Pure (no server imports), so it is unit-tested: apps/family/test/safe-next.test.ts lists EVERY allowed path.
 */
import { OBJECT_ID_PATTERN } from "@repo/lib/ids";

/**
 * Where to go after the PIN (`?next=`). ONLY these family-app paths are accepted, so the link can
 * never send anyone to another site (no open redirect): /parent, /parent/kids/new,
 * /parent/kids/<id>, /parent/register, /parent/bonus[?kid=<id>], /parent/payup, /parent/address, /parent/notifications, /parent/helpers, /parent/reminders, /parent/browser, /parent/delete-account, /parent/our-data,
 * /kids/<id>, /kids/<id>/deed,
 * /kids/<id>/wishlist/<wishId>/remove, /kids/<id>/surprise[/<itemId>] (surprise gifts, 2026-11-08).
 */
export function safeNext(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 120) return null;
  return SAFE_NEXT.test(raw) ? raw : null;
}
const ID = OBJECT_ID_PATTERN;
const SAFE_NEXT = new RegExp(
  `^/(?:parent(?:/(?:kids/new|kids/${ID}|register|payup|address|notifications|helpers|reminders|browser|delete-account|our-data|bonus(?:\\?kid=${ID})?))?|kids/${ID}(?:/deed|/wishlist/${ID}/remove|/surprise(?:/${ID})?)?)$`,
);

