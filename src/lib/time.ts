/**
 * All date math in this app is anchored to Pacific time.
 * Vercel servers run in UTC, so `new Date().getFullYear()` would
 * give you UTC's date — meaning "today" rolls over at 4-5 PM PST.
 * These helpers always work in America/Los_Angeles regardless of
 * where the code is running.
 */

/** IANA TZ identifier for our operating region. */
export const APP_TZ = "America/Los_Angeles";

/**
 * Returns the current ISO date (YYYY-MM-DD) as observed in Pacific
 * time, regardless of the runtime's actual timezone.
 */
export function todayPacificISO(): string {
  return pacificISO(new Date());
}

/** Get an ISO date for an arbitrary Date in Pacific time. */
export function pacificISO(d: Date): string {
  // en-CA's locale returns YYYY-MM-DD natively from formatToParts.
  // Using `toLocaleDateString` with the right options is the most
  // portable way to format a Date in a specific TZ without pulling
  // in a date library.
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: APP_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(d);
  const y = parts.find((p) => p.type === "year")?.value ?? "0000";
  const m = parts.find((p) => p.type === "month")?.value ?? "01";
  const day = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${y}-${m}-${day}`;
}

/** Returns today's pieces (year, month, day) in Pacific. */
export function pacificYMD(d: Date = new Date()): {
  year: number;
  month: number; // 1–12
  day: number;
} {
  const iso = pacificISO(d);
  const [y, m, day] = iso.split("-").map(Number);
  return { year: y, month: m, day };
}

/**
 * Add N days to an ISO date (YYYY-MM-DD) and return the result as
 * another ISO date. Operates on the calendar date directly so it
 * never drifts across DST transitions.
 */
export function addDaysISO(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d) + days * 86_400_000);
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

/** Friendly weekday/month label for a given Date, in Pacific. */
export function pacificDateLabel(
  d: Date,
  opts: Intl.DateTimeFormatOptions = {
    weekday: "long",
    month: "short",
    day: "numeric",
  },
): string {
  return d.toLocaleDateString("en-US", { timeZone: APP_TZ, ...opts });
}

/**
 * Format an ISO date (YYYY-MM-DD), a timestamp (shown as its Pacific
 * day) or a Date object as mm/dd/yy.
 * Always zero-padded — the company convention is to read dates in that
 * fixed-width form so columns line up.
 *
 * Returns "—" for null/undefined/empty so callers can drop the
 * fallback they used to write inline.
 */
export function formatMDY(value: string | Date | null | undefined): string {
  if (!value) return "—";
  let y: number, m: number, d: number;
  if (value instanceof Date) {
    const iso = pacificISO(value);
    [y, m, d] = iso.split("-").map(Number);
  } else {
    const str = String(value);
    const datePart = str.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(datePart)) return str;
    // A full timestamp ("2026-12-28T03:15:00+00:00") is a moment: show
    // the Pacific day it fell on, not the UTC day at its front. A plain
    // date ('YYYY-MM-DD') is already a calendar day and is shown as is.
    const moment = str.length > 10 ? new Date(str) : null;
    if (moment && /[T ]\d{2}:\d{2}/.test(str) && !Number.isNaN(moment.getTime())) {
      [y, m, d] = pacificISO(moment).split("-").map(Number);
    } else {
      [y, m, d] = datePart.split("-").map(Number);
    }
  }
  const yy = String(y).padStart(4, "0").slice(-2);
  return `${String(m).padStart(2, "0")}/${String(d).padStart(2, "0")}/${yy}`;
}

/**
 * The Pacific day (YYYY-MM-DD) of a timestamp string — for grouping or
 * comparing real moments by the day they happened here. A plain date
 * ('YYYY-MM-DD') is already a calendar day and is returned as is; a
 * string that isn't a date gives back its first 10 characters.
 */
export function pacificDay(value: string): string {
  const s = String(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s.slice(0, 10);
  return pacificISO(d);
}

/**
 * Format a day that is stored as a timestamp at UTC midnight
 * (stages.paid_at, invoices.paid_at — a trigger writes the recorded
 * payment day that way) as mm/dd/yy. Its UTC calendar day is the day
 * that was recorded, so it is NOT moved to Pacific like a real moment.
 * Returns "—" when empty.
 */
export function formatRecordedDay(value: string | null | undefined): string {
  if (!value) return "—";
  return formatMDY(String(value).slice(0, 10));
}
