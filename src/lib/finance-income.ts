/**
 * Income, cash basis: every amount actually received, on the date it was
 * received. The ONE source for the Finance page (chart, YTD, last 30
 * days, quarters, tax package, recent income) and both CSV exports
 * (P&L and income register), so they always agree.
 *
 * Sources, and how each is recorded:
 *   - stage_payments    the stage payments ledger (paid_at is a DATE).
 *                       Deposits and balances each count on their own
 *                       day, never the stage's full price.
 *   - stages            a stage with paid_at set but NO ledger rows at
 *                       all (marked paid before the ledger existed, or
 *                       a direct stamp) counts once, at its amount, on
 *                       its paid_at day. A stage with ledger rows is
 *                       counted only through those rows.
 *   - stage_extensions  paid extension fees (paid_at is a timestamp).
 *                       No code path records an extension in
 *                       stage_payments, and stages.amount never grows
 *                       with an extension, so these are never double
 *                       counted. (The stages.extension_invoice_* columns
 *                       only mirror the latest row and are not read.)
 *   - stage_fees        arrival fees with status "paid" (timestamp).
 *   - invoice_payments  standalone invoices' ledger (DATE).
 *
 * Pure: no server imports, so it can be tested in plain node.
 */
import { pacificISO } from "./time";

export type IncomeKind = "stage" | "extension" | "fee" | "invoice";

export type IncomeRow = {
  /** Stable unique key, e.g. "pay:<id>". */
  key: string;
  /** YYYY-MM-DD, the day the money was received. */
  date: string;
  kind: IncomeKind;
  amount: number;
  /** Stage the money belongs to (null for a standalone invoice). */
  stageId: string | null;
  invoiceId: string | null;
  client: string;
  property: string;
  method: string;
  note: string;
};

type StageRef = {
  address?: string | null;
  clients?: { name?: string | null } | { name?: string | null }[] | null;
} | null;

type MaybeArray<T> = T | T[] | null | undefined;

export type IncomeSources = {
  stagePayments: {
    id: string;
    stage_id: string;
    amount: number | string | null;
    paid_at: string | null;
    method?: string | null;
    note?: string | null;
    stages?: MaybeArray<StageRef>;
  }[];
  /** Stages with paid_at set (any status). */
  paidStages: {
    id: string;
    amount: number | string | null;
    paid_at: string | null;
    payment_method?: string | null;
    address?: string | null;
    clients?: MaybeArray<{ name?: string | null }>;
  }[];
  /** Extensions with paid_at set. */
  extensions: {
    id: string;
    stage_id: string;
    amount: number | string | null;
    paid_at: string | null;
    stages?: MaybeArray<StageRef>;
  }[];
  /** Arrival fees (only status "paid" with paid_at counts). */
  fees: {
    id: string;
    stage_id: string;
    amount: number | string | null;
    paid_at: string | null;
    status?: string | null;
    invoice_number?: string | null;
    stages?: MaybeArray<StageRef>;
  }[];
  invoicePayments: {
    id: string;
    invoice_id: string;
    amount: number | string | null;
    paid_at: string | null;
    method?: string | null;
    note?: string | null;
    invoices?: MaybeArray<{
      title?: string | null;
      reference?: string | null;
      bill_to_name?: string | null;
      invoice_number?: string | null;
    }>;
  }[];
};

function one<T>(v: MaybeArray<T>): T | null {
  if (Array.isArray(v)) return v[0] ?? null;
  return v ?? null;
}

function stageInfo(ref: MaybeArray<StageRef>): { property: string; client: string } {
  const s = one(ref);
  const c = one(s?.clients ?? null);
  return { property: s?.address ?? "", client: c?.name ?? "" };
}

function money(v: number | string | null | undefined): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

/** A DATE column ("2026-12-28") — or a timestamp stored at UTC midnight
 *  from one (stages.paid_at, written by the ledger trigger): its UTC
 *  calendar date, which is the day that was recorded. */
export function dateColumnDay(v: string): string {
  return String(v).slice(0, 10);
}

/** A real moment (timestamptz, e.g. an extension marked paid at 6 PM):
 *  the Pacific day it happened. */
export function timestampDay(v: string): string {
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s.slice(0, 10);
  return pacificISO(d);
}

export function buildIncomeRows(src: IncomeSources): IncomeRow[] {
  const rows: IncomeRow[] = [];
  const stagesWithLedger = new Set<string>();

  for (const p of src.stagePayments) {
    stagesWithLedger.add(p.stage_id);
    if (!p.paid_at) continue;
    const amount = money(p.amount);
    if (amount <= 0) continue;
    const { property, client } = stageInfo(p.stages);
    rows.push({
      key: `pay:${p.id}`,
      date: dateColumnDay(p.paid_at),
      kind: "stage",
      amount,
      stageId: p.stage_id,
      invoiceId: null,
      client,
      property,
      method: p.method ?? "",
      note: p.note ?? "",
    });
  }

  for (const s of src.paidStages) {
    if (!s.paid_at || stagesWithLedger.has(s.id)) continue;
    const amount = money(s.amount);
    if (amount <= 0) continue;
    const c = one(s.clients ?? null);
    rows.push({
      key: `stage:${s.id}`,
      date: dateColumnDay(s.paid_at),
      kind: "stage",
      amount,
      stageId: s.id,
      invoiceId: null,
      client: c?.name ?? "",
      property: s.address ?? "",
      method: s.payment_method ?? "",
      note: "Marked paid (no payment record)",
    });
  }

  for (const x of src.extensions) {
    if (!x.paid_at) continue;
    const amount = money(x.amount);
    if (amount <= 0) continue;
    const { property, client } = stageInfo(x.stages);
    rows.push({
      key: `ext:${x.id}`,
      date: timestampDay(x.paid_at),
      kind: "extension",
      amount,
      stageId: x.stage_id,
      invoiceId: null,
      client,
      property,
      method: "",
      note: "30-day stage extension",
    });
  }

  for (const f of src.fees) {
    if (f.status !== "paid" || !f.paid_at) continue;
    const amount = money(f.amount);
    if (amount <= 0) continue;
    const { property, client } = stageInfo(f.stages);
    rows.push({
      key: `fee:${f.id}`,
      date: timestampDay(f.paid_at),
      kind: "fee",
      amount,
      stageId: f.stage_id,
      invoiceId: null,
      client,
      property,
      method: "",
      note: ["Arrival fee", f.invoice_number].filter(Boolean).join(" — "),
    });
  }

  for (const p of src.invoicePayments) {
    if (!p.paid_at) continue;
    const amount = money(p.amount);
    if (amount <= 0) continue;
    const inv = one(p.invoices ?? null);
    rows.push({
      key: `inv:${p.id}`,
      date: dateColumnDay(p.paid_at),
      kind: "invoice",
      amount,
      stageId: null,
      invoiceId: p.invoice_id,
      client: inv?.bill_to_name ?? "",
      property: inv?.reference ?? "",
      method: p.method ?? "",
      note: [inv?.invoice_number, inv?.title, p.note].filter(Boolean).join(" — "),
    });
  }

  rows.sort((a, b) => a.date.localeCompare(b.date) || a.key.localeCompare(b.key));
  return rows;
}

/** Rows received from `from` to `to`, both YYYY-MM-DD, inclusive. */
export function incomeBetween(rows: IncomeRow[], from: string, to: string): IncomeRow[] {
  return rows.filter((r) => r.date >= from && r.date <= to);
}

/** Rows received in one calendar year. */
export function incomeInYear(rows: IncomeRow[], year: number): IncomeRow[] {
  return incomeBetween(rows, `${year}-01-01`, `${year}-12-31`);
}

/** Sum, rounded to cents (summing many cents in floating point drifts). */
export function sumIncome(rows: IncomeRow[]): number {
  return Math.round(rows.reduce((s, r) => s + r.amount * 100, 0)) / 100;
}

/** The three income columns of the P&L and the tax package. */
export type IncomeSplit = {
  /** Stage payments + stages marked paid with no payment record. */
  staging: number;
  extension: number;
  /** Paid arrival fees + standalone-invoice payments. */
  other: number;
  total: number;
  count: number;
};

export function incomeSplit(rows: IncomeRow[]): IncomeSplit {
  let staging = 0;
  let extension = 0;
  let other = 0;
  for (const r of rows) {
    const c = Math.round(r.amount * 100);
    if (r.kind === "stage") staging += c;
    else if (r.kind === "extension") extension += c;
    else other += c;
  }
  return {
    staging: staging / 100,
    extension: extension / 100,
    other: other / 100,
    total: (staging + extension + other) / 100,
    count: rows.length,
  };
}

/** One IncomeSplit per month (index 0 = January) of `year`. */
export function incomeSplitByMonth(rows: IncomeRow[], year: number): IncomeSplit[] {
  const inYear = incomeInYear(rows, year);
  return Array.from({ length: 12 }, (_, i) => {
    const mm = String(i + 1).padStart(2, "0");
    return incomeSplit(inYear.filter((r) => r.date.slice(5, 7) === mm));
  });
}

/** Totals per YYYY-MM. */
export function incomeByMonth(rows: IncomeRow[]): Map<string, number> {
  const cents = new Map<string, number>();
  for (const r of rows) {
    const k = r.date.slice(0, 7);
    cents.set(k, (cents.get(k) ?? 0) + Math.round(r.amount * 100));
  }
  return new Map([...cents].map(([k, c]) => [k, c / 100]));
}

/**
 * What is still owed on a stage: its price less every ledger payment,
 * never below zero; zero once the stage is marked paid.
 */
export function stageBalance(
  amount: number | string | null | undefined,
  paidSoFar: number,
  paidAt: string | null | undefined,
): number {
  if (paidAt) return 0;
  return Math.max(Math.round((money(amount) - paidSoFar) * 100) / 100, 0);
}

/** Ledger total per stage id. */
export function ledgerTotals(
  payments: { stage_id: string; amount: number | string | null }[],
): Map<string, number> {
  const cents = new Map<string, number>();
  for (const p of payments) {
    cents.set(p.stage_id, (cents.get(p.stage_id) ?? 0) + Math.round(money(p.amount) * 100));
  }
  return new Map([...cents].map(([k, c]) => [k, c / 100]));
}
