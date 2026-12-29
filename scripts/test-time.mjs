// Tests formatMDY in src/lib/time.ts: a timestamp shows its Pacific day,
// a plain date is shown as is.
//
//   node scripts/test-time.mjs

import { loadTs } from "./ts-load.mjs";

const { formatMDY } = await loadTs("src/lib/time.ts");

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

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
