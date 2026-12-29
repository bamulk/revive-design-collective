import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllRows } from "@/lib/fetch-all";
import { buildIncomeRows, type IncomeRow, type IncomeSources } from "@/lib/finance-income";

/**
 * Load every income source (see lib/finance-income.ts) and turn it into
 * dated income rows. The Finance page and both CSV exports call this,
 * so they read the same rows the same way. Pages through PostgREST's
 * 1000-row cap; each query orders by id so pages are stable.
 */
export async function fetchIncome(
  supabase: SupabaseClient,
): Promise<{ rows: IncomeRow[]; sources: IncomeSources }> {
  const [stagePayments, paidStages, extensions, fees, invoicePayments] =
    await Promise.all([
      fetchAllRows((from, to) =>
        supabase
          .from("stage_payments")
          .select("id, stage_id, amount, paid_at, method, note, stages(address, clients(name))")
          .order("id")
          .range(from, to),
      ),
      fetchAllRows((from, to) =>
        supabase
          .from("stages")
          .select("id, address, amount, paid_at, payment_method, clients(name)")
          .not("paid_at", "is", null)
          .order("id")
          .range(from, to),
      ),
      fetchAllRows((from, to) =>
        supabase
          .from("stage_extensions")
          .select("id, stage_id, amount, paid_at, stages(address, clients(name))")
          .not("paid_at", "is", null)
          .order("id")
          .range(from, to),
      ),
      fetchAllRows((from, to) =>
        supabase
          .from("stage_fees")
          .select("id, stage_id, amount, paid_at, status, invoice_number, stages(address, clients(name))")
          .eq("status", "paid")
          .order("id")
          .range(from, to),
      ),
      fetchAllRows((from, to) =>
        supabase
          .from("invoice_payments")
          .select("id, invoice_id, amount, paid_at, method, note, invoices(title, reference, bill_to_name, invoice_number)")
          .order("id")
          .range(from, to),
      ),
    ]);
  const sources = {
    stagePayments,
    paidStages,
    extensions,
    fees,
    invoicePayments,
  } as unknown as IncomeSources;
  return { rows: buildIncomeRows(sources), sources };
}
