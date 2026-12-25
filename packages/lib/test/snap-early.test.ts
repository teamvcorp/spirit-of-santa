/**
 * Early Snap a Gift (owner 2026-12-25, docs/plans/snap-early-open.md): the pure rules, checked at the exact
 * Central-Time midnights (Dec 25 → 26, Dec 31 → Jan 1). The phase comes from resolveSeason (the real rule book), so
 * these tests fail if either side moves. Chicago is UTC−6 in winter: local midnight = 06:00 UTC.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { newestLiveSnapYear, oldestLiveSnapYear, snapApprovalMode, snapClockStart, snapExpiryCutoff, snapSeason, snapSeasonPending } from "../src/photo-gifts.ts";

/** Test-only: "waited more than `days`", straight from snapClockStart (what the admin queue's day count uses). */
const snapWaitedTooLong = (at: Date, seasonYear: number, days: number, now: Date) => snapClockStart(at, seasonYear).getTime() < now.getTime() - days * DAY_MS;
import { resolveSeason } from "../src/season.ts";
import { DAY_MS } from "../src/time.ts";

const DEC25_2359 = new Date("2026-12-26T05:59:00Z"); // Dec 25 23:59 Central
const DEC26_0000 = new Date("2026-12-26T06:00:00Z"); // Dec 26 00:00 Central
const DEC31_2359 = new Date("2027-01-01T05:59:00Z"); // Dec 31 23:59 Central
const JAN1_0000 = new Date("2027-01-01T06:00:00Z"); // Jan 1 00:00 Central
const at = (now: Date, o: Parameters<typeof resolveSeason>[1] = {}) => snapSeason(resolveSeason(now, o), now);

test("snapSeason: Dec 25 23:59 is still the freeze (no snaps); Dec 26 00:00 opens the early window for NEXT Christmas", () => {
  assert.deepEqual({ ...at(DEC25_2359), lastDay: undefined }, { open: false, early: false, seasonYear: 2026, lastDay: undefined });
  assert.deepEqual({ ...at(DEC26_0000), lastDay: undefined }, { open: true, early: true, seasonYear: 2027, lastDay: undefined });
});

test("snapSeason: Dec 31 23:59 and Jan 1 00:00 both belong to Christmas 2027 (no gap, no year jump)", () => {
  const before = at(DEC31_2359);
  assert.equal(before.open, true);
  assert.equal(before.early, true);
  assert.equal(before.seasonYear, 2027);
  // Jan 1, reset NOT done yet ("resetting"): snapping stays allowed, still early (nothing is added).
  const resetting = at(JAN1_0000, { prevResetDone: false });
  assert.deepEqual({ open: resetting.open, early: resetting.early, seasonYear: resetting.seasonYear }, { open: true, early: true, seasonYear: 2027 });
  // Jan 1, reset done: the ordinary open season.
  const open = at(JAN1_0000, { prevResetDone: true });
  assert.deepEqual({ open: open.open, early: open.early, seasonYear: open.seasonYear, lastDay: open.lastDay }, { open: true, early: false, seasonYear: 2027, lastDay: "2027-11-15" });
});

test("snapSeason: the rest of the year is unchanged (open until the last snap day, shut in the freeze / force-freeze)", () => {
  assert.equal(at(new Date("2027-06-01T12:00:00Z")).open, true);
  assert.equal(at(new Date("2027-11-16T05:59:00Z")).open, true); // Nov 15 23:59 Central
  assert.equal(at(new Date("2027-11-16T06:00:00Z")).open, false); // Nov 16
  assert.equal(at(new Date("2027-12-10T12:00:00Z")).open, false); // December freeze
  const forced = at(new Date("2027-06-01T12:00:00Z"), { forceFrozen: true });
  assert.deepEqual({ open: forced.open, early: forced.early }, { open: false, early: false });
  // A reset stuck past the last snap day never keeps snapping open into the freeze.
  assert.equal(snapSeason({ phase: "resetting", year: 2027, dates: { open: "2027-01-01", freeze: "2027-12-01", close: "2027-12-26" } }, new Date("2027-11-20T12:00:00Z")).open, false);
});

test("snapSeason follows the admin's first closed day (the early window IS the closed week)", () => {
  const o = { closeDate: "2026-12-28" };
  assert.equal(at(new Date("2026-12-27T12:00:00Z"), o).open, false); // still the season's last days (frozen)
  const d28 = at(new Date("2026-12-28T12:00:00Z"), o);
  assert.deepEqual({ open: d28.open, early: d28.early, seasonYear: d28.seasonYear }, { open: true, early: true, seasonYear: 2027 });
});

test("snapSeasonPending / snapApprovalMode: an early snap is parked until its season is open", () => {
  const closed = resolveSeason(new Date("2026-12-27T18:00:00Z"));
  const resetting = resolveSeason(JAN1_0000, { prevResetDone: false });
  const open = resolveSeason(new Date("2027-01-02T18:00:00Z"), { prevResetDone: true });
  const frozen = resolveSeason(new Date("2027-12-05T18:00:00Z"), { prevResetDone: true });
  assert.equal(closed.phase, "closed");
  assert.equal(resetting.phase, "resetting");
  assert.equal(open.phase, "open");
  assert.equal(frozen.phase, "frozen");
  // The 2027 request (snapped Dec 27, 2026):
  assert.equal(snapApprovalMode(2027, closed), "park");
  assert.equal(snapApprovalMode(2027, resetting), "park");
  assert.equal(snapApprovalMode(2027, open), "add");
  assert.equal(snapApprovalMode(2027, frozen), "refuse");
  // Last season's leftover is never priced in the closed week or after.
  assert.equal(snapApprovalMode(2026, closed), "refuse");
  assert.equal(snapApprovalMode(2026, resetting), "refuse");
  assert.equal(snapApprovalMode(2026, open), "refuse");
  // Odd data (years ahead) is refused, never parked for ever.
  assert.equal(snapApprovalMode(2029, closed), "refuse");
  assert.equal(snapSeasonPending(2028, open), false);
  assert.equal(snapSeasonPending(2027, closed), true);
  assert.equal(snapSeasonPending(2027, open), false);
});

test("oldestLiveSnapYear: the freeze closes this Christmas's requests; the closed week and Jan 1 keep next Christmas's", () => {
  assert.equal(oldestLiveSnapYear({ phase: "open", year: 2026 }), 2026);
  assert.equal(oldestLiveSnapYear({ phase: "frozen", year: 2026 }), 2027);
  assert.equal(oldestLiveSnapYear({ phase: "closed", year: 2026 }), 2027);
  assert.equal(oldestLiveSnapYear({ phase: "resetting", year: 2027 }), 2027);
  assert.equal(oldestLiveSnapYear({ phase: "open", year: 2027 }), 2027);
});

test("timers of an early snap count from Jan 1 (season time zone), not from Dec 26", () => {
  const snapped = new Date("2026-12-27T18:00:00Z");
  assert.equal(snapClockStart(snapped, 2027).toISOString(), "2027-01-01T06:00:00.000Z");
  // A snap inside its own season keeps its own time.
  const inSeason = new Date("2027-03-03T10:00:00Z");
  assert.equal(snapClockStart(inSeason, 2027).getTime(), inSeason.getTime());
  // 14-day clock: Jan 10 = 14 days after Dec 27, but only 9 after Jan 1 → not yet; Jan 15 06:00:01Z → yes.
  assert.equal(snapWaitedTooLong(snapped, 2027, 14, new Date("2027-01-10T18:00:00Z")), false);
  assert.equal(snapWaitedTooLong(snapped, 2027, 14, new Date("2027-01-15T06:00:00Z")), false);
  assert.equal(snapWaitedTooLong(snapped, 2027, 14, new Date("2027-01-15T06:00:01Z")), true);
  assert.equal(snapWaitedTooLong(inSeason, 2027, 14, new Date(inSeason.getTime() + 14 * DAY_MS + 1)), true);
  assert.equal(snapWaitedTooLong(inSeason, 2027, 14, new Date(inSeason.getTime() + 14 * DAY_MS)), false);
});

test("snapExpiryCutoff (the database form) agrees with snapWaitedTooLong", () => {
  const samples = [new Date("2026-12-26T07:00:00Z"), new Date("2026-12-31T23:00:00Z"), new Date("2027-01-01T06:00:00Z"), new Date("2027-01-03T12:00:00Z"), new Date("2027-02-01T12:00:00Z")];
  const nows = [new Date("2027-01-01T07:00:00Z"), new Date("2027-01-10T18:00:00Z"), new Date("2027-01-15T06:00:00Z"), new Date("2027-01-15T06:00:01Z"), new Date("2027-01-31T12:00:00Z"), new Date("2027-03-15T12:00:00Z")];
  for (const days of [14, 30])
    for (const now of nows) {
      const cutoff = snapExpiryCutoff(2027, days, now);
      for (const s of samples) {
        const byQuery = cutoff !== null && s.getTime() < cutoff.getTime();
        assert.equal(byQuery, snapWaitedTooLong(s, 2027, days, now), `${days}d now=${now.toISOString()} at=${s.toISOString()}`);
      }
    }
  assert.equal(snapExpiryCutoff(2027, 14, new Date("2027-01-10T18:00:00Z")), null);
});

test("newestLiveSnapYear: a request dated in a season that can't exist yet is odd data in every phase", () => {
  // phase → [newest year a waiting request may have, a year that must be closed]
  const open = resolveSeason(new Date("2027-06-15T12:00:00Z"));
  const frozen = resolveSeason(DEC25_2359);
  const closed = resolveSeason(DEC26_0000);
  const resetting = resolveSeason(JAN1_0000, { prevResetDone: false });
  const reopened = resolveSeason(JAN1_0000, { prevResetDone: true });
  assert.deepEqual([open.phase, newestLiveSnapYear(open)], ["open", 2027]);
  assert.deepEqual([frozen.phase, newestLiveSnapYear(frozen)], ["frozen", 2027]);
  assert.deepEqual([closed.phase, newestLiveSnapYear(closed)], ["closed", 2027]); // the early snaps (2027) stay
  assert.deepEqual([resetting.phase, newestLiveSnapYear(resetting)], ["resetting", 2027]);
  assert.deepEqual([reopened.phase, newestLiveSnapYear(reopened)], ["open", 2027]);
  // Never below the oldest live year (the two expiry branches can't overlap or leave a live year out).
  for (const s of [open, frozen, closed, resetting, reopened]) assert.ok(newestLiveSnapYear(s) >= oldestLiveSnapYear(s));
  // The year a snap sent right now is stored for is never "too new".
  for (const now of [DEC26_0000, DEC31_2359, JAN1_0000, new Date("2027-06-15T12:00:00Z")]) {
    const s = resolveSeason(now);
    assert.ok(snapSeason(s, now).seasonYear <= newestLiveSnapYear(s));
  }
});
