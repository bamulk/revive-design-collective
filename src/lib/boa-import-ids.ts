import { createHash } from "node:crypto";

/** Stable hash for rows that don't carry a Reference Number from BoA. */
export function syntheticExternalId(
  date: string,
  amount: number,
  description: string,
): string {
  const key = `${date}|${amount.toFixed(2)}|${description.toLowerCase().replace(/\s+/g, " ").trim()}`;
  return "boa:" + createHash("sha1").update(key).digest("hex").slice(0, 16);
}

/**
 * The external_id for each imported row, in order. A bank file can hold
 * two genuine charges that look identical (same day, amount and
 * description, e.g. two coffees), which hash to the same id, so the
 * second was dropped as a "duplicate". The 1st row with an id keeps it
 * unchanged (so re-importing a file imported before this fix creates
 * no duplicates); the 2nd, 3rd... identical row in the SAME file gets
 * "#2", "#3"... appended. Re-importing the same file yields the same
 * ids, so it is still a no-op.
 */
export function importExternalIds(
  rows: { date: string; amount: number; description: string; externalId?: string }[],
): string[] {
  const seen = new Map<string, number>();
  return rows.map((r) => {
    const base =
      r.externalId ?? syntheticExternalId(r.date, r.amount, r.description);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base}#${n}`;
  });
}
