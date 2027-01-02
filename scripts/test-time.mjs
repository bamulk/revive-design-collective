// Tests formatMDY in src/lib/time.ts: a timestamp shows its Pacific day,
// a plain date is shown as is. Also pacificDay, formatRecordedDay, and
// that condense() in src/lib/activity-items.ts groups photos by Pacific day.
//
//   node scripts/test-time.mjs

import { loadTs } from "./ts-load.mjs";

const { formatMDY, pacificDay, formatRecordedDay } = await loadTs("src/lib/time.ts");
const { condense } = await loadTs("src/lib/activity-items.ts");

let failed = 0;
function check(name, got, expected) {
  const ok = got === expected;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${got}${ok ? "" : ` (expected ${expected})`}`);
  if (!ok) failed++;
}

check("plain date", formatMDY("2026-12-28"), "12/28/26");
check("plain date, Jan 1", formatMDY("2027-01-01"), "01/01/27");
check("evening Pacific, stored as next UTC day", formatMDY("2026-12-29T03:15:00+00:00"), "12/28/26");
check("same, with Z", formatMDY("2026-12-29T03:15:00.123Z"), "12/28/26");
check("same, Postgres space form", formatMDY("2026-12-29 03:15:00+00"), "12/28/26");
check("morning Pacific", formatMDY("2026-12-28T17:00:00+00:00"), "12/28/26");
check("summer evening (PDT)", formatMDY("2026-07-05T04:30:00+00:00"), "07/04/26");
check("Date object", formatMDY(new Date("2026-12-29T03:15:00Z")), "12/28/26");
check("empty", formatMDY(null), "—");
check("not a date", formatMDY("soon"), "soon");

check("pacificDay, evening Pacific", pacificDay("2026-12-29T03:15:00+00:00"), "2026-12-28");
check("pacificDay, morning Pacific", pacificDay("2026-12-28T17:00:00Z"), "2026-12-28");
check("pacificDay, plain date", pacificDay("2026-12-28"), "2026-12-28");
check("pacificDay, junk", pacificDay("not a date at all"), "not a date");

check("recorded day, UTC midnight", formatRecordedDay("2027-01-01T00:00:00+00:00"), "01/01/27");
check("recorded day, plain date", formatRecordedDay("2027-01-01"), "01/01/27");
check("recorded day, empty", formatRecordedDay(null), "—");

function photo(id, created_at) {
  return {
    id,
    kind: "photo_added",
    actor_id: "u1",
    actor_name: "A",
    actor_email: null,
    stage_id: "s1",
    stage_address: "1 Main",
    details: null,
    created_at,
  };
}
// 4:30 PM and 3:30 PM Pacific on 12/28 — either side of UTC midnight.
const sameEvening = condense([
  photo("p2", "2026-12-29T00:30:00+00:00"),
  photo("p1", "2026-12-28T23:30:00+00:00"),
]);
check("condense, same Pacific evening across UTC midnight", sameEvening.length, 1);
check("condense, same evening count", sameEvening[0]?.photoCount, 2);
// 9 PM Pacific 12/28 and 9 AM Pacific 12/29 — same UTC day, two Pacific days.
const twoDays = condense([
  photo("p4", "2026-12-29T17:00:00+00:00"),
  photo("p3", "2026-12-29T05:00:00+00:00"),
]);
check("condense, different Pacific days", twoDays.length, 2);

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
