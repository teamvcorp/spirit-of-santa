/**
 * Who may run a daily job (/api/cron/*): only Vercel Cron, which sends `Authorization: Bearer <CRON_SECRET>`
 * (docs/PRODUCTION-SETUP.md "Cron"). One check for every family job, so they can't drift apart.
 *
 * Teaching notes:
 *  - timingSafeEqual compares in constant time: an attacker can't learn the secret one character at a time from how
 *    long a wrong guess takes to be refused. It needs equal lengths, so a different length is refused first (that only
 *    reveals the length of "Bearer <secret>", not the secret).
 *  - No secret configured (or a short one) = every call refused, never "open".
 */
import "server-only";
import { timingSafeEqual } from "node:crypto";

export function cronAuthorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret || secret.length < 16) return false;
  const given = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${secret}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
