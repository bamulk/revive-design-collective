/**
 * Time-clock helpers. Hours are tracked in the company's timezone
 * (Pacific) so "today" / "this week" line up with the crew's actual day.
 * Pure functions — safe to import from client or server.
 */
const PT = "America/Los_Angeles";

/** YYYY-MM-DD for a timestamp, in Pacific. */
export function pacificDate(ts: string | Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: PT }).format(
    new Date(ts),
  );
}

/** e.g. "8:05 AM" for a timestamp, in Pacific. */
export function pacificTime(ts: string | Date): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: PT,
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(ts));
}

/** e.g. "Wed, Jun 25" for a YYYY-MM-DD date string. */
export function pacificDayLabel(dateISO: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: PT,
    weekday: "short",
    month: "short",
    day: "numeric",
  }).format(new Date(`${dateISO}T12:00:00Z`));
}

/** Duration in ms -> "Xh Ym" (or "Ym"). */
export function fmtDuration(ms: number): string {
  const mins = Math.max(0, Math.round(ms / 60000));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h === 0 ? `${m}m` : `${h}h ${m}m`;
}

/** Duration in ms -> decimal hours string (payroll), e.g. "8.25". */
export function fmtHours(ms: number): string {
  return (Math.max(0, ms) / 3_600_000).toFixed(2);
}

/** Completed entry duration, or running time for an open entry, in ms. */
export function entryMs(
  clockIn: string,
  clockOut: string | null,
  nowMs: number,
): number {
  const start = Date.parse(clockIn);
  const end = clockOut ? Date.parse(clockOut) : nowMs;
  return Math.max(0, end - start);
}

/** An entry longer than this is flagged "Check this entry" (a forgotten
 *  clock-out, or a typo in an edit). */
export const LONG_ENTRY_MS = 14 * 60 * 60 * 1000;

/** True when an entry (or a running one, up to now) is suspiciously long. */
export function isLongEntry(
  clockIn: string,
  clockOut: string | null,
  nowMs: number,
): boolean {
  return entryMs(clockIn, clockOut, nowMs) > LONG_ENTRY_MS;
}

/** YYYY-MM-DD plus `days` (calendar arithmetic, no timezone involved). */
export function addDaysYMD(dateISO: string, days: number): string {
  const [y, m, d] = dateISO.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** The Sunday that starts the week holding this YYYY-MM-DD date. */
export function sundayOf(dateISO: string): string {
  const dow = new Date(`${dateISO}T12:00:00Z`).getUTCDay(); // 0 = Sunday
  return addDaysYMD(dateISO, -dow);
}

/** A real calendar date written YYYY-MM-DD (rejects 2026-02-30 etc.). */
function isYMD(v: unknown): v is string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

export type ClockWeek = {
  /** Sunday, YYYY-MM-DD (Pacific calendar). */
  start: string;
  /** Saturday, inclusive. */
  end: string;
  /** The week holding today. */
  isCurrent: boolean;
  /** ?week= value for the week before. */
  prev: string;
  /** ?week= value for the week after, or null when this is the current
   *  week (no future weeks). */
  next: string | null;
};

/**
 * The week a `?week=YYYY-MM-DD` link asks for. Any day of a week picks
 * that week (Sunday start); a missing or bad value, or a future week,
 * gives the current one. `todayISO` is today in Pacific.
 */
export function clockWeek(
  param: string | null | undefined,
  todayISO: string,
): ClockWeek {
  const current = sundayOf(todayISO);
  let start = isYMD(param) ? sundayOf(param) : current;
  if (start > current) start = current;
  const isCurrent = start === current;
  return {
    start,
    end: addDaysYMD(start, 6),
    isCurrent,
    prev: addDaysYMD(start, -7),
    next: isCurrent ? null : addDaysYMD(start, 7),
  };
}

export type ClockSpan = {
  id?: string;
  clock_in: string;
  clock_out: string | null;
};

/**
 * The first of `others` that overlaps [startMs, endMs), or null. An entry
 * still running (no clock-out) counts as running on forever, so nothing
 * can be added after its start. Touching ends (one ends as the next
 * starts) is fine. `ignoreId` skips the entry being edited.
 */
export function findOverlap(
  startMs: number,
  endMs: number,
  others: ClockSpan[],
  ignoreId?: string,
): ClockSpan | null {
  for (const o of others) {
    if (ignoreId && o.id === ignoreId) continue;
    const oStart = Date.parse(o.clock_in);
    const oEnd = o.clock_out ? Date.parse(o.clock_out) : Infinity;
    if (Number.isNaN(oStart)) continue;
    if (startMs < oEnd && oStart < endMs) return o;
  }
  return null;
}

/** Leeway for clocks a little ahead on the phone. */
export const FUTURE_SLACK_MS = 60 * 1000;

/**
 * Why a manual entry can't be saved, or null when it can: both times
 * real, out after in, nothing in the future, no overlap with the
 * person's other entries.
 */
export function entryProblem(
  clockInISO: string,
  clockOutISO: string,
  others: ClockSpan[],
  nowMs: number,
  ignoreId?: string,
): string | null {
  const ci = Date.parse(clockInISO);
  const co = Date.parse(clockOutISO);
  if (Number.isNaN(ci) || Number.isNaN(co)) return "Enter both times.";
  if (co <= ci) return "Clock-out must be after clock-in.";
  if (co > nowMs + FUTURE_SLACK_MS) return "Times can't be in the future.";
  const hit = findOverlap(ci, co, others, ignoreId);
  if (hit) {
    return hit.clock_out
      ? `This overlaps another entry (${pacificDayLabel(pacificDate(hit.clock_in))}, ${pacificTime(hit.clock_in)} – ${pacificTime(hit.clock_out)}).`
      : `This overlaps the entry still clocked in since ${pacificDayLabel(pacificDate(hit.clock_in))}, ${pacificTime(hit.clock_in)}.`;
  }
  return null;
}
