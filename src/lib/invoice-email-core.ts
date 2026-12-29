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
 *     - Generates the PDF if one isn't on file yet
 *     - Sends the email via Resend, BCC'd to all active admins
 *     - Stamps invoice_sent_at
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { generateInvoiceFor } from "@/lib/invoice-generate-core";
import { sendEmail, isEmailConfigured } from "@/lib/email-send";
import { stageCoSigners } from "@/lib/co-signers";

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

export type InvoiceEmailResult =
  | { ok: true; messageId: string; pdfUrl: string }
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
        "id, address, amount, invoice_pdf_url, agent_note, co_signers, secondary_recipient_name, secondary_recipient_email, homeowner_name, homeowner_email, client:clients(name, email)",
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

    // Make sure a PDF exists.
    let pdfUrl = stage.invoice_pdf_url as string | null;
    if (!pdfUrl) {
      const { url } = await generateInvoiceFor(supabase, stageId);
      pdfUrl = url;
    }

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

    const total = Number(stage.amount).toFixed(2);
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
      `Total: $${total}` +
      (clientNote ? `\n\nNote: ${clientNote}` : "") +
      "\n\nPayment by check / cash / Zelle — details on the invoice." +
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
        <p>
          <strong>Total: $${escapeHtml(total)}</strong>
        </p>
        ${
          clientNote
            ? `<div style="border-left:3px solid #7c8b76; padding:2px 0 2px 12px; margin:16px 0; font-size:14px; color:#334155; white-space:pre-line;"><strong>Note:</strong> ${escapeHtml(clientNote)}</div>`
            : ""
        }
        <p style="color:#475569; font-size: 14px;">
          Payment by check / cash / Zelle — details on the invoice.
        </p>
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

    await supabase
      .from("stages")
      .update({ invoice_sent_at: new Date().toISOString() })
      .eq("id", stageId);

    return { ok: true, messageId, pdfUrl: pdfUrl! };
  } catch (e: any) {
    console.error("[invoice-email] failed:", e);
    return { ok: false, error: e?.message || "Send failed" };
  }
}
