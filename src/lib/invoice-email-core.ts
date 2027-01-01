/**
 * Reusable invoice email pipeline.
 *
 * Originally lived inside sendInvoiceEmailAction (admin-only, required
 * a signed-in user). Pulled out here so the signature-completed
 * webhook can also auto-send the invoice — and so the same code path
 * BCC's admins on every send for record-keeping.
 *
 *   sendInvoiceEmailFor(supabase, stageId)
 *     - Loads the stage + client
 *     - Rebuilds the PDF from the stage as it is now (same invoice
 *       number + date), so a resend after a price change never
 *       delivers the old PDF
 *     - Sends the email via Resend, BCC'd to all active admins; the
 *       email states the total, what's been paid, and the balance due
 *     - Stamps invoice_sent_at
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { generateInvoiceFor } from "@/lib/invoice-generate-core";
import { sendEmail, isEmailConfigured } from "@/lib/email-send";
import { stageCoSigners } from "@/lib/co-signers";
import { isCardPaymentsOn } from "@/lib/stripe";
import { payUrlFor } from "@/lib/pay-url";
import { payOnlineEmail } from "@/lib/card-charge";

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

export type InvoiceEmailResult =
  | {
      ok: true;
      messageId: string;
      pdfUrl: string;
      /** The email went out but recording it failed — show this; do
       *  NOT send again (the client already has it). */
      warning?: string;
    }
  | { ok: false; error: string };

export async function sendInvoiceEmailFor(
  supabase: SupabaseClient,
  stageId: string,
): Promise<InvoiceEmailResult> {
  try {
    if (!isEmailConfigured()) {
      return {
        ok: false,
        error:
          "Email isn't configured — set RESEND_API_KEY and EMAIL_FROM.",
      };
    }

    const { data: stage } = await supabase
      .from("stages")
      .select(
        "id, address, amount, invoice_pdf_url, agent_note, status, paid_at, pay_token, co_signers, secondary_recipient_name, secondary_recipient_email, homeowner_name, homeowner_email, client:clients(name, email)",
      )
      .eq("id", stageId)
      .single();
    if (!stage) throw new Error("Stage not found");

    const client = Array.isArray(stage.client) ? stage.client[0] : stage.client;
    const c = client as { name: string; email: string | null } | null;

    // Recipient override: the invoice is billed to / emailed to the
    // homeowner when one is on file (realtor-intake flow); otherwise the
    // stage's client (legacy path).
    const homeownerName =
      typeof (stage as any).homeowner_name === "string"
        ? (stage as any).homeowner_name.trim()
        : "";
    const homeownerEmail =
      typeof (stage as any).homeowner_email === "string"
        ? (stage as any).homeowner_email.trim()
        : "";
    const hasHomeowner = !!(homeownerName && homeownerEmail);
    const recipientName = hasHomeowner ? homeownerName : c?.name ?? "";
    const recipientEmail = hasHomeowner ? homeownerEmail : c?.email ?? "";
    if (!recipientEmail) {
      return {
        ok: false,
        error:
          "No invoice recipient on file — enter the homeowner on the intake form, or add a client email first.",
      };
    }

    // Rebuild the PDF from the stage as it is now. It keeps the same
    // invoice number and date (see generateInvoiceFor), so a resend
    // after a price change carries the new price, not the old file. If
    // this fails nothing is sent: better no email than a stale invoice.
    const { url: pdfUrl } = await generateInvoiceFor(supabase, stageId);

    // Deposits already received: the email states the balance left.
    const { data: payments, error: payErr } = await supabase
      .from("stage_payments")
      .select("amount")
      .eq("stage_id", stageId);
    if (payErr) throw new Error(`Couldn't read payments: ${payErr.message}`);
    const totalNum = Number(stage.amount ?? 0);
    const paidNum =
      Math.round(
        (payments ?? []).reduce((sum, p: any) => sum + Number(p.amount || 0), 0) *
          100,
      ) / 100;
    const balanceNum = Math.max(Math.round((totalNum - paidNum) * 100) / 100, 0);

    // Card payments on and something owed: a "Pay online" button and the
    // card line in place of the check / cash / Zelle line.
    const billing = stage as unknown as {
      paid_at: string | null;
      status: string | null;
      pay_token: string | null;
    };
    const payOnline =
      isCardPaymentsOn() &&
      !billing.paid_at &&
      billing.status !== "cancelled" &&
      billing.status !== "estimate"
        ? payOnlineEmail(payUrlFor(billing.pay_token), balanceNum)
        : null;

    // BCC every admin so they get a copy. Resend's bcc field accepts
    // an array. We use BCC (not CC) so the client doesn't see other
    // admin email addresses.
    const { data: admins } = await supabase
      .from("profiles")
      .select("email")
      .eq("role", "admin");
    const bcc = (admins ?? [])
      .map((a: any) => a.email)
      .filter((e: string | null) => !!e && e !== recipientEmail)
      .slice(0, 50); // Resend limit guardrail

    const total = totalNum.toFixed(2);
    const paid = paidNum.toFixed(2);
    const balance = balanceNum.toFixed(2);
    const amountsText =
      paidNum > 0
        ? `Total: $${total}\nPaid: $${paid}\nBalance due: $${balance}`
        : `Total: $${total}`;
    const amountsHtml =
      paidNum > 0
        ? `<p style="margin:0;">Total: $${escapeHtml(total)}</p>
          <p style="margin:0;">Paid: $${escapeHtml(paid)}</p>
          <p style="margin:0;"><strong>Balance due: $${escapeHtml(balance)}</strong></p>`
        : `<p><strong>Total: $${escapeHtml(total)}</strong></p>`;
    // "Note for the client" from the stage form. Never stages.notes,
    // which is the team's internal note.
    const clientNote =
      typeof (stage as any).agent_note === "string"
        ? (stage as any).agent_note.trim()
        : "";
    const subject = `Invoice for ${stage.address} — Revive Design Collective`;
    const greeting = recipientName.split(/\s+/)[0] || recipientName || "there";
    const text =
      `Hi ${greeting},\n\nThanks for choosing Revive Design Collective. ` +
      `Your invoice for ${stage.address} is attached as a PDF:\n\n${pdfUrl}\n\n` +
      amountsText +
      (clientNote ? `\n\nNote: ${clientNote}` : "") +
      (payOnline
        ? `\n\n${payOnline.text}\nDetails are on the invoice.`
        : "\n\nPayment by check / cash / Zelle — details on the invoice.") +
      `\n\nReach out if you have any questions.\n\nRevive Design Collective`;

    const html = `
      <div style="font-family: -apple-system, system-ui, sans-serif; color: #0f172a; max-width: 560px; margin: 0 auto;">
        <p>Hi ${escapeHtml(greeting)},</p>
        <p>
          Thanks for choosing Revive Design Collective. Your invoice for
          <strong>${escapeHtml(stage.address)}</strong> is ready.
        </p>
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin: 20px 0;">
          <tr>
            <td bgcolor="#7c8b76" style="border-radius:8px;">
              <a href="${pdfUrl}" style="display:inline-block; padding:12px 22px; color:#ffffff; font-weight:600; text-decoration:none; font-family:-apple-system,system-ui,sans-serif;">View invoice PDF</a>
            </td>
          </tr>
        </table>
        ${amountsHtml}
        ${
          clientNote
            ? `<div style="border-left:3px solid #7c8b76; padding:2px 0 2px 12px; margin:16px 0; font-size:14px; color:#334155; white-space:pre-line;"><strong>Note:</strong> ${escapeHtml(clientNote)}</div>`
            : ""
        }
        ${
          payOnline
            ? `${payOnline.html}
        <p style="color:#475569; font-size: 14px;">Details are on the invoice.</p>`
            : `<p style="color:#475569; font-size: 14px;">
          Payment by check / cash / Zelle — details on the invoice.
        </p>`
        }
        <p style="color:#475569; font-size: 14px;">
          Reach out if you have any questions.
        </p>
        <p style="color:#475569; font-size: 14px;">— Revive Design Collective</p>
      </div>
    `;

    // CC every co-signer so all the partners on the transaction receive
    // the invoice alongside the main recipient. Resend ignores an empty
    // cc array, so only include it when there's an address.
    const recipientLower = recipientEmail.trim().toLowerCase();
    const cc = Array.from(
      new Set(
        stageCoSigners(stage as any)
          .map((s) => s.email)
          .filter((e) => e !== recipientLower),
      ),
    );

    const { id: messageId } = await sendEmail({
      to: recipientEmail,
      ...(cc.length > 0 ? { cc } : {}),
      // Resend's API treats the absence of bcc as "no bcc" — passing
      // an empty array can error out, so we conditionally include it.
      ...(bcc.length > 0 ? { bcc } : {}),
      subject,
      text,
      html,
    });

    // The email is out. A failed stamp must not read as "not sent"
    // (a retry would email the client twice), so try once more, then
    // report it as a warning on a successful send.
    const sentAt = new Date().toISOString();
    let stampErr = (
      await supabase.from("stages").update({ invoice_sent_at: sentAt }).eq("id", stageId)
    ).error;
    if (stampErr) {
      stampErr = (
        await supabase.from("stages").update({ invoice_sent_at: sentAt }).eq("id", stageId)
      ).error;
    }
    if (stampErr) {
      console.error("[invoice-email] sent but invoice_sent_at not saved:", stampErr);
      return {
        ok: true,
        messageId,
        pdfUrl,
        warning: `The invoice was emailed, but the app couldn't record it (${stampErr.message}), so it may still show as not sent. Don't send it again.`,
      };
    }

    return { ok: true, messageId, pdfUrl };
  } catch (e: any) {
    console.error("[invoice-email] failed:", e);
    return { ok: false, error: e?.message || "Send failed" };
  }
}
