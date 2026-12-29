import { createClient } from "@/lib/supabase/server";
import CollapsibleSection from "@/components/CollapsibleSection";
import OutstandingInvoicesList, {
  type OutstandingRow,
} from "@/components/OutstandingInvoicesList";
import BatchSendInvoicesButton from "@/components/BatchSendInvoicesButton";
import { invoiceNumberFor } from "@/lib/invoice-pdf";
import { stageRecipient } from "@/lib/stage-recipient";
import { ledgerTotals, stageBalance } from "@/lib/finance-income";

/**
 * Outstanding invoices block on the dashboard. Extracted into its own
 * async server component so the dashboard shell + status tiles paint
 * immediately while this query runs in parallel and streams in.
 *
 * Admin-only by design — the parent only renders this when isAdmin
 * so the financial info isn't even queried for stagers.
 */
export default async function OutstandingSection() {
  const supabase = await createClient();
  // amount > 0: internal stages (e.g. the owner's own listings) carry a
  // $0 amount by design — the team tracks the work but nothing is
  // billed, so they're not outstanding invoices. Estimates and
  // cancelled stages were never owed.
  const { data: unpaidRows } = await supabase
    .from("stages")
    .select(
      "id, address, amount, stage_date, destage_date, status, invoice_sent_at, invoice_generated_at, invoice_reminder_count, invoice_reminder_last_at, homeowner_name, homeowner_email, clients(id, name, email)",
    )
    .is("paid_at", null)
    .gt("amount", 0)
    .neq("status", "cancelled")
    .neq("status", "scheduled")
    .neq("status", "estimate")
    .order("stage_date", { ascending: true, nullsFirst: false });

  // Part payments already received come off: the list and the total
  // show the balance left, not the full price.
  const ids = (unpaidRows ?? []).map((r: any) => r.id as string);
  const { data: payments } = ids.length
    ? await supabase
        .from("stage_payments")
        .select("stage_id, amount")
        .in("stage_id", ids)
    : { data: [] as { stage_id: string; amount: number }[] };
  const paidByStage = ledgerTotals(payments ?? []);
  const unpaidList = (unpaidRows ?? [])
    .map((r: any) => ({
      ...r,
      balance: stageBalance(r.amount, paidByStage.get(r.id) ?? 0, r.paid_at),
    }))
    .filter((r: any) => r.balance > 0);

  const outstandingTotal = unpaidList.reduce(
    (sum, r: any) => sum + r.balance,
    0,
  );
  const outstandingCount = unpaidList?.length ?? 0;

  return (
    <CollapsibleSection
      id="outstanding"
      title="Outstanding invoices"
      defaultOpen={false}
      subtitle={
        outstandingCount > 0
          ? `$${outstandingTotal.toFixed(2)} across ${outstandingCount} stage${outstandingCount === 1 ? "" : "s"}`
          : "All caught up"
      }
    >
      {outstandingCount > 0 ? (
        <>
          {/* Backlog catch-up: stages that never had an invoice emailed
              (signature slipped through) — one tap sends them all. */}
          <div className="flex justify-end mb-2">
            <BatchSendInvoicesButton
              eligibleCount={
                (unpaidList ?? []).filter(
                  (s: any) =>
                    !s.invoice_sent_at &&
                    s.status !== "estimate" &&
                    stageRecipient(s).email,
                ).length
              }
            />
          </div>
          <OutstandingInvoicesList
          isAdmin
          rows={(unpaidList ?? []).map(
            (s: any): OutstandingRow => ({
              id: s.id,
              address: s.address,
              // What's left to pay (price less part payments).
              amount: s.balance,
              status: s.status,
              stage_date: s.stage_date,
              destage_date: s.destage_date,
              client_id: s.clients?.id ?? null,
              client_name: s.clients?.name ?? null,
              // The seller's email when the agent handed the stage off —
              // that's who the invoice actually goes to.
              client_email: stageRecipient(s).email,
              invoice_sent_at: s.invoice_sent_at ?? null,
              reminder_count: Number(s.invoice_reminder_count ?? 0),
              reminder_last_at: s.invoice_reminder_last_at ?? null,
              // Same derived number that's printed on the invoice PDF;
              // null until an invoice has been generated.
              invoice_number: s.invoice_generated_at
                ? invoiceNumberFor(
                    s.id,
                    String(s.invoice_generated_at).slice(0, 10),
                  )
                : null,
            }),
          )}
          />
        </>
      ) : (
        <p className="text-sm text-slate-500 dark:text-slate-400 italic px-1">
          Nothing unpaid right now. Nice.
        </p>
      )}
    </CollapsibleSection>
  );
}
