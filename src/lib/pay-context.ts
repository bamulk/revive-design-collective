/**
 * Everything the pay page (/pay/<token>) and its card checkout need.
 *
 * Loaded with the service-role client because the payer isn't signed in:
 * the unguessable pay_token is what grants access, so only what someone
 * holding the link should see is returned: the property (or the
 * invoice's title), the invoice number, the amounts. No names, no notes,
 * no email addresses reach the page.
 *
 * One token resolves to exactly one invoice of one of four kinds: a
 * stage invoice, an extension invoice, an extra-fee invoice or a custom
 * invoice (public.invoices). Each keeps its token in its own table.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { createFreshAdminClient } from "@/lib/supabase/admin";
import { isUuid } from "@/lib/pay-url";
import { invoiceNumberFor, stageInvoiceDate } from "@/lib/invoice-number";
import { arrivalFeeLabels } from "@/lib/arrival-fees";
import { stageRecipient } from "@/lib/stage-recipient";
import { stageCoSigners } from "@/lib/co-signers";
import { formatMDY } from "@/lib/time";
import type { PayKind } from "@/lib/card-payments";

export type PayLine = { label: string; amount: number };

export type PayContext = {
  kind: PayKind;
  /** stages.id, stage_extensions.id, stage_fees.id or invoices.id */
  itemId: string;
  /** The stage the invoice belongs to (a custom invoice's linked stage). */
  stageId: string | null;
  payToken: string;
  /** The page's heading: the property, or a custom invoice's reference or title. */
  heading: string;
  /** The small line under it ("Home staging · Invoice INV-…"). */
  eyebrow: string | null;
  /** One more line (what the extension runs through, a due date, …). */
  detail: string | null;
  invoiceNumber: string | null;
  /** The invoice PDF (a public storage link, as the email sends). */
  pdfUrl: string | null;
  /** Used in Stripe's line item: "Home staging", "Staging extension", … */
  title: string;
  /** The property, for Stripe's line item description ("" for none). */
  address: string;
  total: number;
  /** Payments already received (stage and custom invoices), oldest first. */
  payments: PayLine[];
  paid: number;
  balance: number;
  /** "none": a $0 invoice with nothing paid, so nothing is owed. */
  state: "due" | "paid" | "none";
  /**
   * For the card receipt only, and only when one person pays (a stage
   * with co-signers leaves it to whoever pays). NEVER render this.
   */
  payerEmail: string | null;
};

/**
 * What a pay link resolves to:
 *   - a PayContext
 *   - "unavailable": a real row with nothing to pay through this page (an
 *     estimate, a cancelled stage, an invoice not issued yet, a fee never
 *     approved, a void invoice); the page then shows nothing about it
 *   - null: malformed or unknown token (the page 404s)
 */
export type PayLookup = PayContext | "unavailable" | null;

/** Most payment lines the page lists. */
const MAX_PAYMENT_LINES = 6;

const STAGE_PARTIES =
  "homeowner_name, homeowner_email, co_signers, secondary_recipient_name, secondary_recipient_email, client:clients(name, email)";

type StageBits = {
  id: string;
  address: string | null;
  city: string | null;
  status: string | null;
  homeowner_name?: string | null;
  homeowner_email?: string | null;
  co_signers?: unknown;
  secondary_recipient_name?: string | null;
  secondary_recipient_email?: string | null;
  client?: unknown;
};

const one = <T>(v: T | T[] | null | undefined): T | null =>
  Array.isArray(v) ? (v[0] ?? null) : (v ?? null);

const cents = (v: unknown) => Math.round(Number(v ?? 0) * 100);

function propertyOf(stage: StageBits): string {
  const address = String(stage.address ?? "").trim();
  const city = String(stage.city ?? "").trim();
  return city && !address.toLowerCase().includes(city.toLowerCase())
    ? `${address}, ${city}`
    : address;
}

const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;

/** The payer's email for Stripe's receipt, or null (see PayContext). */
function payerEmailOf(stage: StageBits): string | null {
  if (stageCoSigners(stage as never).length > 0) return null;
  const email = (stageRecipient(stage as never).email ?? "").trim();
  return EMAIL_RE.test(email) ? email : null;
}

function paymentLines(
  rows: { amount: unknown; paid_at: unknown; method?: unknown }[],
): PayLine[] {
  const sorted = [...rows].sort((a, b) =>
    String(a.paid_at ?? "").localeCompare(String(b.paid_at ?? "")),
  );
  const lines = sorted.map((p) => ({
    label: `${p.method === "card" ? "Card payment" : "Payment"} ${formatMDY(String(p.paid_at ?? ""))}`,
    amount: cents(p.amount) / 100,
  }));
  if (lines.length <= MAX_PAYMENT_LINES) return lines;
  // Fold the oldest into one line so the page stays short.
  const keep = lines.slice(-(MAX_PAYMENT_LINES - 1));
  const folded = lines.slice(0, lines.length - keep.length);
  return [
    {
      label: `${folded.length} earlier payments`,
      amount: folded.reduce((s, l) => s + Math.round(l.amount * 100), 0) / 100,
    },
    ...keep,
  ];
}

/** The invoice number a stored extension PDF carries in its file name. */
function numberFromPdfUrl(url: string | null): string | null {
  if (!url) return null;
  const m = /\/(INV-[A-Za-z0-9-]+)\.pdf(?:$|\?)/.exec(url);
  return m ? m[1] : null;
}

/**
 * Load an invoice by its pay token. A plain database read, no Stripe.
 *
 * THROWS if the rows can't be read: guessing "nothing paid yet" would
 * mean asking for (and charging) the full total instead of the balance.
 */
export async function loadPayContext(
  token: string,
  client?: SupabaseClient,
): Promise<PayLookup> {
  if (!isUuid(token)) return null;
  if (!client && !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error("Loading invoice for payment failed: no database access");
  }
  const admin = client ?? createFreshAdminClient();
  const t = token.toLowerCase();

  const [stageRes, extRes, feeRes, invRes] = await Promise.all([
    admin
      .from("stages")
      .select(
        `id, address, city, status, amount, paid_at, pay_token, invoice_pdf_url, invoice_generated_at, ${STAGE_PARTIES}`,
      )
      .eq("pay_token", t)
      .maybeSingle(),
    admin
      .from("stage_extensions")
      .select(
        `id, stage_id, amount, paid_at, pdf_url, extension_date, pay_token, stage:stages(id, address, city, status, ${STAGE_PARTIES})`,
      )
      .eq("pay_token", t)
      .maybeSingle(),
    admin
      .from("stage_fees")
      .select(
        `id, stage_id, amount, status, paid_at, pdf_url, invoice_number, reasons, pay_token, stage:stages(id, address, city, status, ${STAGE_PARTIES})`,
      )
      .eq("pay_token", t)
      .maybeSingle(),
    // Never the notes, the Bill To name or address: this page shows none.
    admin
      .from("invoices")
      .select(
        "id, stage_id, status, invoice_number, title, reference, total, due_date, paid_at, pdf_url, pay_token, bill_to_email",
      )
      .eq("pay_token", t)
      .maybeSingle(),
  ]);
  const failed = stageRes.error ?? extRes.error ?? feeRes.error ?? invRes.error;
  if (failed) throw new Error(`Loading invoice for payment failed: ${failed.message}`);

  if (stageRes.data) {
    const s = stageRes.data as unknown as StageBits & {
      amount: number | string | null;
      paid_at: string | null;
      invoice_pdf_url: string | null;
      invoice_generated_at: string | null;
    };
    // Nothing to pay through this page until an invoice has been issued.
    if (s.status === "estimate" || s.status === "cancelled" || !s.invoice_pdf_url) {
      return "unavailable";
    }
    const { data: pays, error: payErr } = await admin
      .from("stage_payments")
      .select("amount, paid_at, method")
      .eq("stage_id", s.id);
    if (payErr) throw new Error(`Loading invoice for payment failed: ${payErr.message}`);
    const rows = (pays ?? []) as { amount: unknown; paid_at: unknown; method: unknown }[];
    const totalCents = cents(s.amount);
    const paidCents = rows.reduce((sum, p) => sum + cents(p.amount), 0);
    // A stage the app shows as paid (stages.paid_at) is never offered
    // for payment, even if the ledger should ever disagree.
    const balanceCents = s.paid_at ? 0 : Math.max(totalCents - paidCents, 0);
    const invoiceNumber = s.invoice_generated_at
      ? invoiceNumberFor(s.id, stageInvoiceDate(s.invoice_generated_at))
      : null;
    return {
      kind: "stage",
      itemId: s.id,
      stageId: s.id,
      payToken: t,
      heading: propertyOf(s),
      eyebrow: invoiceNumber ? `Home staging · Invoice ${invoiceNumber}` : "Home staging invoice",
      detail: null,
      invoiceNumber,
      pdfUrl: s.invoice_pdf_url,
      title: "Home staging",
      address: propertyOf(s),
      total: totalCents / 100,
      payments: paymentLines(rows),
      paid: paidCents / 100,
      balance: balanceCents / 100,
      state:
        balanceCents > 0
          ? "due"
          : totalCents <= 0 && rows.length === 0 && !s.paid_at
            ? "none"
            : "paid",
      payerEmail: payerEmailOf(s),
    };
  }

  if (extRes.data) {
    const x = extRes.data as unknown as {
      id: string;
      stage_id: string;
      amount: number | string | null;
      paid_at: string | null;
      pdf_url: string | null;
      extension_date: string | null;
      stage: StageBits | StageBits[] | null;
    };
    const stage = one(x.stage);
    if (!stage || stage.status === "estimate") return "unavailable";
    const totalCents = cents(x.amount);
    const isPaid = !!x.paid_at;
    if (!isPaid && (totalCents <= 0 || stage.status === "cancelled")) return "unavailable";
    const invoiceNumber = numberFromPdfUrl(x.pdf_url);
    return {
      kind: "extension",
      itemId: x.id,
      stageId: x.stage_id,
      payToken: t,
      heading: propertyOf(stage),
      eyebrow: invoiceNumber
        ? `Staging extension · Invoice ${invoiceNumber}`
        : "Staging extension invoice",
      detail: x.extension_date
        ? `30-day extension through ${formatMDY(x.extension_date)}`
        : "30-day extension",
      invoiceNumber,
      pdfUrl: x.pdf_url,
      title: "Staging extension",
      address: propertyOf(stage),
      total: totalCents / 100,
      payments: [],
      paid: isPaid ? totalCents / 100 : 0,
      balance: isPaid ? 0 : totalCents / 100,
      state: isPaid ? "paid" : "due",
      payerEmail: payerEmailOf(stage),
    };
  }

  if (feeRes.data) {
    const f = feeRes.data as unknown as {
      id: string;
      stage_id: string;
      amount: number | string | null;
      status: string;
      pdf_url: string | null;
      invoice_number: string | null;
      reasons: string[] | null;
      stage: StageBits | StageBits[] | null;
    };
    const stage = one(f.stage);
    // A fee is only owed once an admin has approved and sent it.
    if (!stage || (f.status !== "sent" && f.status !== "paid")) return "unavailable";
    const totalCents = cents(f.amount);
    const isPaid = f.status === "paid";
    if (!isPaid && totalCents <= 0) return "unavailable";
    const labels = arrivalFeeLabels(f.reasons ?? []);
    return {
      kind: "fee",
      itemId: f.id,
      stageId: f.stage_id,
      payToken: t,
      heading: propertyOf(stage),
      eyebrow: f.invoice_number
        ? `Additional fee · Invoice ${f.invoice_number}`
        : "Additional fee invoice",
      detail: labels.length > 0 ? labels.join(", ") : null,
      invoiceNumber: f.invoice_number,
      pdfUrl: f.pdf_url,
      title: "Additional fee",
      address: propertyOf(stage),
      total: totalCents / 100,
      payments: [],
      paid: isPaid ? totalCents / 100 : 0,
      balance: isPaid ? 0 : totalCents / 100,
      state: isPaid ? "paid" : "due",
      payerEmail: payerEmailOf(stage),
    };
  }

  if (invRes.data) {
    const c = invRes.data as unknown as {
      id: string;
      stage_id: string | null;
      status: string;
      invoice_number: string | null;
      title: string | null;
      reference: string | null;
      total: number | string | null;
      due_date: string | null;
      pdf_url: string | null;
      bill_to_email: string | null;
    };
    // Shown in any status but void, once it has a PDF (a draft is
    // sometimes sent by hand).
    if (c.status === "void" || !c.pdf_url) return "unavailable";
    const { data: pays, error: payErr } = await admin
      .from("invoice_payments")
      .select("amount, paid_at, method")
      .eq("invoice_id", c.id);
    if (payErr) throw new Error(`Loading invoice for payment failed: ${payErr.message}`);
    const rows = (pays ?? []) as { amount: unknown; paid_at: unknown; method: unknown }[];
    const totalCents = cents(c.total);
    const paidCents = rows.reduce((sum, p) => sum + cents(p.amount), 0);
    // As for a stage: the invoice's own paid status wins.
    const balanceCents = c.status === "paid" ? 0 : Math.max(totalCents - paidCents, 0);
    const title = String(c.title ?? "").trim() || "Invoice";
    const reference = String(c.reference ?? "").trim();
    const number = String(c.invoice_number ?? "").trim() || null;
    const state: PayContext["state"] =
      balanceCents > 0
        ? "due"
        : totalCents <= 0 && rows.length === 0 && c.status !== "paid"
          ? "none"
          : "paid";
    const email = String(c.bill_to_email ?? "").trim();
    return {
      kind: "custom",
      itemId: c.id,
      stageId: c.stage_id,
      payToken: t,
      heading: reference || title,
      eyebrow: [reference ? title : null, number ? `Invoice ${number}` : "Invoice"]
        .filter(Boolean)
        .join(" · "),
      detail:
        state === "due"
          ? c.due_date
            ? `Due ${formatMDY(c.due_date)}`
            : "Due on receipt"
          : null,
      invoiceNumber: number,
      pdfUrl: c.pdf_url,
      title: number ? `Invoice ${number}` : "Invoice",
      address: reference || title,
      total: totalCents / 100,
      payments: paymentLines(rows),
      paid: paidCents / 100,
      balance: balanceCents / 100,
      state,
      payerEmail: EMAIL_RE.test(email) ? email : null,
    };
  }

  return null;
}
