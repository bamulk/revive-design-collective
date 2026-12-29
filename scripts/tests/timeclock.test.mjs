// node scripts/tests/timeclock.test.mjs
import assert from "node:assert/strict";
import { loadTs } from "./load-ts.mjs";

const t = await loadTs("src/lib/timeclock.ts");

// --- Week picker: Sunday start, any day of a week picks it, no future. ---
// 2026-12-28 is a Monday; its week runs Sun 12-27 .. Sat 01-02.
const today = "2026-12-28";
let w = t.clockWeek(undefined, today);
assert.deepEqual(w, {
  start: "2026-12-27",
  end: "2027-01-02",
  isCurrent: true,
  prev: "2026-12-20",
  next: null,
});
assert.equal(t.clockWeek("2026-12-27", today).start, "2026-12-27"); // a Sunday
assert.equal(t.clockWeek("2027-01-02", today).start, "2026-12-27"); // its Saturday
w = t.clockWeek("2026-12-23", today); // a Wednesday the week before
assert.equal(w.start, "2026-12-20");
assert.equal(w.end, "2026-12-26");
assert.equal(w.isCurrent, false);
assert.equal(w.prev, "2026-12-13");
assert.equal(w.next, "2026-12-27");
// Across a year and a month end.
assert.equal(t.clockWeek("2026-01-01", today).start, "2025-12-28");
assert.equal(t.clockWeek("2026-03-01", today).start, "2026-03-01"); // Sunday
// Across the spring-forward weekend (US DST 2026-03-08): plain dates, no drift.
assert.equal(t.clockWeek("2026-03-10", today).start, "2026-03-08");
assert.equal(t.clockWeek("2026-03-10", today).prev, "2026-03-01");
// Bad or future values fall back to the current week.
for (const bad of ["", "nope", "2026-02-30", "2026-13-01", "26-12-01", "2027-03-01"]) {
  assert.equal(t.clockWeek(bad, today).start, "2026-12-27", bad);
}
// Today on a Sunday / Saturday.
assert.equal(t.clockWeek(null, "2026-12-27").start, "2026-12-27");
assert.equal(t.clockWeek(null, "2027-01-02").start, "2026-12-27");

// --- Overlap ---
const H = 3600e3;
const base = Date.parse("2026-12-20T16:00:00Z"); // 8 AM Pacific
const iso = (ms) => new Date(ms).toISOString();
const others = [
  { id: "a", clock_in: iso(base), clock_out: iso(base + 4 * H) }, // 8-12
  { id: "b", clock_in: iso(base + 5 * H), clock_out: iso(base + 6 * H) }, // 1-2
];
assert.equal(t.findOverlap(base + 4 * H, base + 5 * H, others), null, "fits the gap exactly");
assert.equal(t.findOverlap(base - 2 * H, base, others), null, "ends as one starts");
assert.equal(t.findOverlap(base + 3 * H, base + 4.5 * H, others)?.id, "a");
assert.equal(t.findOverlap(base + 4.5 * H, base + 7 * H, others)?.id, "b");
assert.equal(t.findOverlap(base - H, base + 10 * H, others)?.id, "a", "covers both");
assert.equal(t.findOverlap(base + H, base + 2 * H, others)?.id, "a", "inside one");
assert.equal(t.findOverlap(base + H, base + 2 * H, others, "a"), null, "editing itself");
// A running entry (no clock-out) blocks anything after its start.
const running = [{ id: "r", clock_in: iso(base), clock_out: null }];
assert.equal(t.findOverlap(base + 30 * H, base + 31 * H, running)?.id, "r");
assert.equal(t.findOverlap(base - 2 * H, base - H, running), null);

// --- entryProblem: order, future, overlap ---
const now = base + 48 * H;
assert.equal(t.entryProblem(iso(base + 4 * H), iso(base + 5 * H), others, now), null);
assert.match(t.entryProblem(iso(base + 5 * H), iso(base + 4 * H), [], now), /after clock-in/);
assert.match(t.entryProblem(iso(now - H), iso(now + 2 * H), [], now), /future/);
assert.equal(t.entryProblem(iso(now - H), iso(now + 30e3), [], now), null, "30 s slack");
assert.match(t.entryProblem(iso(base + 3 * H), iso(base + 4.5 * H), others, now), /overlaps/);
assert.match(t.entryProblem(iso(base + 30 * H), iso(base + 31 * H), running, now), /still clocked in/);
assert.match(t.entryProblem("x", iso(base), [], now), /both times/);

// --- Long entry flag ---
assert.equal(t.isLongEntry(iso(base), iso(base + 14 * H), now), false);
assert.equal(t.isLongEntry(iso(base), iso(base + 14 * H + 60e3), now), true);
assert.equal(t.isLongEntry(iso(now - 15 * H), null, now), true, "still running");

console.log("timeclock: all checks passed");
