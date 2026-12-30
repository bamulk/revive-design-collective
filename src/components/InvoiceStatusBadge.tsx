import { INVOICE_STATUS_LABEL, type InvoiceStatus } from "@/lib/custom-invoice";

const STYLES: Record<InvoiceStatus, string> = {
  draft: "bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 ring-slate-200 dark:ring-slate-700",
  sent: "bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 ring-blue-200 dark:ring-blue-900/60",
  paid: "bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 ring-emerald-200 dark:ring-emerald-900/60",
  void: "bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 ring-rose-200 dark:ring-rose-900/60",
};

export default function InvoiceStatusBadge({ status }: { status: string }) {
  const s = (status in STYLES ? status : "draft") as InvoiceStatus;
  return (
    <span
      className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ring-1 ring-inset ${STYLES[s]}`}
    >
      {INVOICE_STATUS_LABEL[s]}
    </span>
  );
}
