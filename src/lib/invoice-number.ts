import { pacificISO } from "./time";

/**
 * Short, readable invoice number derived from a stage ID and date so the
 * client sees something nicer than a UUID. Not guaranteed globally
 * unique on its own — pair with the stage_id in the DB if you need that.
 */
export function invoiceNumberFor(stageId: string, invoiceDate: string): string {
  const short = stageId.replace(/-/g, "").slice(0, 6).toUpperCase();
  const datePart = invoiceDate.replace(/-/g, "").slice(2, 8); // YYMMDD
  return `INV-${datePart}-${short}`;
}

/**
 * A stage invoice's date, read from stages.invoice_generated_at: the
 * UTC calendar date of that timestamp. This is exactly what every stage
 * invoice has always printed (its number and date came from
 * `new Date().toISOString().slice(0, 10)` at the moment that timestamp
 * was written) and what the dashboard and client pages derive with
 * `invoiceNumberFor(id, invoice_generated_at.slice(0, 10))`, so a number
 * already issued never changes.
 */
export function stageInvoiceDate(generatedAt: string): string {
  const d = new Date(generatedAt);
  if (Number.isNaN(d.getTime())) return String(generatedAt).slice(0, 10);
  return d.toISOString().slice(0, 10);
}

/**
 * The invoice_generated_at to store for a NEW stage invoice. Normally
 * right now; but in a Pacific evening (after 4-5 PM, when UTC is
 * already on tomorrow) it is the last millisecond of the Pacific day in
 * UTC, a few hours earlier, so that the UTC date every page reads back
 * (stageInvoiceDate) is the Pacific day the invoice was made, not
 * tomorrow.
 */
export function newInvoiceGeneratedAt(now: Date = new Date()): string {
  const pacific = pacificISO(now);
  const utc = now.toISOString();
  if (utc.slice(0, 10) === pacific) return utc;
  return `${pacific}T23:59:59.999Z`;
}
