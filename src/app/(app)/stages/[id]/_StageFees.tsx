import { createClient } from "@/lib/supabase/server";
import ArrivalIssuesCard, { type FeeRow } from "@/components/ArrivalIssuesCard";
import { isCardPaymentsOn } from "@/lib/stripe";
import { payUrlFor } from "@/lib/pay-url";

/**
 * Loads this stage's arrival-issue fee reports and renders the card.
 * Streams in under Suspense so the stage page shell isn't held up.
 */
export default async function StageFees({
  stageId,
  isAdmin,
  clientEmail,
}: {
  stageId: string;
  isAdmin: boolean;
  clientEmail: string | null;
}) {
  const supabase = await createClient();
  const cardOn = isCardPaymentsOn();
  const { data } = await supabase
    .from("stage_fees")
    .select(
      "id, reasons, note, amount, status, reported_by_name, reported_at, invoice_number, pdf_url, sent_at, paid_at, pay_token",
    )
    .eq("stage_id", stageId)
    .order("reported_at", { ascending: false });

  // Stagers and lead stagers see what was reported, never the fee or
  // its invoice: those fields are left out of what reaches the browser.
  const fees: FeeRow[] = (data ?? []).map((f: any) => ({
    id: f.id,
    reasons: Array.isArray(f.reasons) ? f.reasons : [],
    note: f.note ?? null,
    amount: isAdmin ? Number(f.amount ?? 0) : 0,
    status: f.status,
    reported_by_name: f.reported_by_name ?? null,
    reported_at: f.reported_at,
    invoice_number: isAdmin ? (f.invoice_number ?? null) : null,
    pdf_url: isAdmin ? (f.pdf_url ?? null) : null,
    sent_at: isAdmin ? (f.sent_at ?? null) : null,
    paid_at: isAdmin ? (f.paid_at ?? null) : null,
    // Admins only, for a sent fee not yet paid, while card payments are on.
    pay_url:
      isAdmin && cardOn && f.status === "sent" && Number(f.amount ?? 0) > 0
        ? payUrlFor(f.pay_token)
        : null,
  }));

  return (
    <ArrivalIssuesCard
      stageId={stageId}
      isAdmin={isAdmin}
      clientEmail={clientEmail}
      fees={fees}
    />
  );
}
