/**
 * Server-side logic for the staging-extension flow.
 *
 *   extendStage()       — Client confirms an extension. Bumps the
 *                         destage_date 30 days, generates the extension-fee invoice
 *                         PDF, stores it, and notifies admins.
 *   recordDestageChoice — Client confirms the existing destage_date
 *                         is fine. Just notifies admins.
 *
 * Both are callable from the public /x/[token] page using the
 * service-role admin client so they work without a signed-in user.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { after } from "next/server";
import { stageRecipient } from "@/lib/stage-recipient";
import { stageCoSigners } from "@/lib/co-signers";
import { isValidExtensionToken } from "@/lib/extension-offer";
import { createAdminClient } from "@/lib/supabase/admin";
import { generateInvoicePdf, invoiceNumberFor } from "@/lib/invoice-pdf";
import { sendEmail, isEmailConfigured } from "@/lib/email-send";
import { emailButton } from "@/lib/email-button";
import { sendPushToUsers, isPushConfigured } from "@/lib/push";
import { todayPacificISO, addDaysISO, formatMDY } from "@/lib/time";
import { extensionFee } from "@/lib/extension-fee";
import { isCardPaymentsOn } from "@/lib/stripe";
import { payUrlFor } from "@/lib/pay-url";
import { CARD_FEE_PERCENT, payOnlineEmail } from "@/lib/card-charge";

const APP_NAME = "Revive Design Collective";

export function newExtensionToken(): string {
  return randomBytes(24).toString("base64url");
}

/**
 * Fetch the stage by extension token; finds it whether the token is
 * still active (extension_token) OR already consumed
 * (extension_token_consumed) so the /x page can render its
 * "Thanks for your response" state instead of 404'ing after the
 * client clicks Extend / Destage.
 */
export async function loadStageByToken(token: string) {
  // The token goes into a PostgREST filter string below; anything that
  // isn't a token's shape (base64url) could rewrite that filter.
  if (!isValidExtensionToken(token)) return null;
  const supabase = createAdminClient();
  const { data } = await supabase
    .from("stages")
    .select(
      `
        id, address, city, status, stage_date, destage_date, amount, bill_to,
        package_key, add_ons, discount, line_items, extension_fee,
        extension_token, extension_token_consumed, extension_count,
        extension_invoice_pdf_url, extension_invoice_amount,
        extension_invoice_paid_at, homeowner_name, homeowner_email,
        co_signers, secondary_recipient_name, secondary_recipient_email,
        clients(name, email)
      `,
    )
    .or(
      `extension_token.eq.${token},extension_token_consumed.eq.${token}`,
    )
    .maybeSingle();
  return data;
}

/** Helper — admin emails from the profiles table. */
async function adminContacts() {
  const supabase = createAdminClient();
  const { data } = await supabase
    .from("profiles")
    .select("id, sms_notifications_enabled, role")
    .eq("role", "admin")
    .eq("sms_notifications_enabled", true);
  return { userIds: (data ?? []).map((r: any) => r.id) };
}

async function notifyAdmins(message: string, stageId: string) {
  if (!isPushConfigured()) return;
  const { userIds } = await adminContacts();
  if (userIds.length === 0) return;
  await sendPushToUsers(userIds, {
    title: APP_NAME,
    body: message,
    url: `/stages/${stageId}`,
    tag: `extension-${stageId}`,
  });
}

/**
 * Email the extension confirmation + invoice link to the client.
 * Shared by the /x auto flow and the manual-record action. Returns
 * true if the email was actually sent (so callers can stamp
 * pdf_sent_at on the corresponding stage_extensions row).
 */
export async function sendExtensionEmailToClient(opts: {
  clientName: string | null;
  clientEmail: string | null;
  address: string;
  newDestage: string;
  amount: number;
  invoiceUrl: string;
  /** Co-signers on the stage — CC'd, like the stage invoice. */
  coSignerEmails?: string[];
  /** The extension row's pay_token. With card payments on and the
   *  extension unpaid, the email gets a "Pay online" button. */
  payToken?: string | null;
  /** False when the extension is already paid (no pay button). */
  unpaid?: boolean;
}): Promise<boolean> {
  if (!isEmailConfigured() || !opts.clientEmail) return false;
  const payOnline =
    isCardPaymentsOn() && opts.unpaid !== false
      ? payOnlineEmail(payUrlFor(opts.payToken), opts.amount)
      : null;
  const firstName = (opts.clientName || "there").split(" ")[0] || "there";
  const subject = `Extension confirmed — ${opts.address}`;
  const text = `Hi ${firstName},

Your staging at ${opts.address} has been extended through ${formatMDY(
    opts.newDestage,
  )}.

Extension fee: $${opts.amount.toFixed(2)}
Invoice: ${opts.invoiceUrl}
${payOnline ? `\n${payOnline.text}\n` : ""}
Thanks for choosing Revive Design Collective!`;
  const html = `<!DOCTYPE html>
<html><body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; line-height:1.5; color:#0f172a; max-width:560px; margin:0 auto; padding:24px;">
  <p>Hi ${firstName},</p>
  <p>Your staging at <strong>${opts.address}</strong> has been extended through <strong>${formatMDY(opts.newDestage)}</strong>.</p>
  <p style="background:#fff8f8; border:1px solid #fce4e4; border-radius:8px; padding:14px;">
    Extension fee: <strong>$${opts.amount.toFixed(2)}</strong>
  </p>
  ${emailButton({ href: opts.invoiceUrl, label: "View invoice" })}
  ${payOnline ? payOnline.html : ""}
  <p style="font-size:13px; color:#64748b;">Thanks for choosing Revive Design Collective!</p>
</body></html>`;
  // Always copy the shop inbox on extension confirmations.
  const COMPANY_CC = (process.env.COMPANY_CC_EMAIL || "").trim().toLowerCase();
  const toLower = opts.clientEmail.trim().toLowerCase();
  const ccList = Array.from(
    new Set(
      [...(opts.coSignerEmails ?? []), COMPANY_CC]
        .map((e) => (e || "").trim().toLowerCase())
        .filter((e) => !!e && e !== toLower),
    ),
  );
  const cc = ccList.length > 0 ? ccList : undefined;
  // BCC every admin, matching the invoice/estimate email pipelines.
  let bcc: string[] = [];
  try {
    const admin = createAdminClient();
    const { data: admins } = await admin
      .from("profiles")
      .select("email")
      .eq("role", "admin");
    bcc = (admins ?? [])
      .map((a: any) => a.email as string | null)
      .filter(
        (e): e is string =>
          !!e && !ccList.includes(e.toLowerCase()) && e.toLowerCase() !== toLower,
      )
      .slice(0, 50);
  } catch {
    // BCC is best-effort — never block the client's confirmation.
  }
  try {
    await sendEmail({
      to: opts.clientEmail,
      cc,
      ...(bcc.length > 0 ? { bcc } : {}),
      subject,
      text,
      html,
    });
    return true;
  } catch (e) {
    console.error("[extension] client email failed:", e);
    return false;
  }
}

/**
 * Build an extension invoice PDF, upload to Storage, return the
 * public URL + the amount used. Defaults to the stage's extension fee
 * (extensionFee(): the fee set on the stage, else half of the staging
 * amount) when no override is supplied — that's the /x auto flow. The
 * manual-record flow passes its own amount.
 */
export async function generateExtensionInvoice(
  stage: any,
  overrideAmount?: number,
  /**
   * The new destage date the extension runs through. Callers that also
   * WRITE the stage's destage_date (the /x auto flow) must pass the
   * same value here so the invoice and the stage can never disagree —
   * they diverged once when this was computed in two places.
   */
  newDestageIso?: string,
  /**
   * The pay_token the extension row will get (made in code before the row
   * exists, so the PDF, the row and the email agree). With card payments
   * on, the PDF links its pay page. Leave it out for one already paid.
   */
  payToken?: string | null,
): Promise<{
  url: string;
  amount: number;
}> {
  // The stage's extension fee: the fee set on the stage form, else 50%
  // of the original staging charge with one-time custom line items
  // (e.g. "Piano move") backed out, since they shouldn't recur on the
  // every-30-days extension (see extensionFee() in lib/extension-fee).
  const extensionAmount =
    overrideAmount != null
      ? Math.round(overrideAmount * 100) / 100
      : extensionFee(stage);

  const today = todayPacificISO();
  // The caller's through-date when given (it's the date the caller
  // writes), else the current destage + 30 days.
  const newDestage =
    newDestageIso ?? addDaysISO(stage.destage_date ?? today, 30);
  const invoiceNumber = `${invoiceNumberFor(stage.id, today)}-X${
    (stage.extension_count ?? 0) + 1
  }`;

  const pdfBytes = await generateInvoicePdf({
    companyName: APP_NAME,
    invoiceNumber,
    invoiceDate: today,
    dueDate: null,
    clientName: stageRecipient(stage).name ?? "Client",
    billTo: stage.bill_to ?? null,
    clientEmail: stageRecipient(stage).email,
    propertyAddress: stage.city
      ? `${stage.address}, ${stage.city}`
      : stage.address,
    stageDate: stage.stage_date ?? null,
    destageDate: newDestage,
    lineItems: [
      {
        label: `30-day staging extension (through ${formatMDY(newDestage)})`,
        amount: extensionAmount,
      },
    ],
    discount: 0,
    total: extensionAmount,
    paymentInstructions:
      "Payable by check, cash, or Zelle to Revive Design Collective.",
    payOnline:
      isCardPaymentsOn() && payUrlFor(payToken)
        ? { url: payUrlFor(payToken)!, feePercent: CARD_FEE_PERCENT }
        : null,
    terms: [
      `Extension confirmed online by ${
        stageRecipient(stage).name ?? "the client"
      } on ${formatMDY(today)}.`,
    ],
  });

  // Upload to the contracts bucket (already public for direct URL access).
  const path = `extensions/${stage.id}/${invoiceNumber}.pdf`;
  const supabase = createAdminClient();
  const { error: upErr } = await supabase.storage
    .from("contracts")
    .upload(path, pdfBytes, {
      contentType: "application/pdf",
      upsert: true,
    });
  if (upErr) throw new Error(`Upload failed: ${upErr.message}`);
  const { data: pub } = supabase.storage.from("contracts").getPublicUrl(path);
  return { url: pub.publicUrl, amount: extensionAmount };
}

/**
 * Client clicked "Extend 30 more days".
 * - destage_date += 30 days
 * - extension_count++
 * - Generate + email the extension invoice (the stage's extension fee)
 * - Notify admins
 */
export async function extendStage(
  token: string,
  accept?: { ip?: string | null; userAgent?: string | null },
): Promise<
  | { ok: true; newDestageDate: string; amount: number }
  | { ok: false; error: string }
> {
  const supabase = createAdminClient();
  let claimedStageId: string | null = null;
  let prevConsumed: string | null = null;
  let extensionRowId: string | null = null;
  // Give the link back if nothing was billed (an error before the
  // extension row and the stage update both landed).
  const release = async () => {
    if (!claimedStageId) return;
    if (extensionRowId) {
      await supabase.from("stage_extensions").delete().eq("id", extensionRowId);
    }
    await supabase
      .from("stages")
      .update({ extension_token: token, extension_token_consumed: prevConsumed })
      .eq("id", claimedStageId)
      .is("extension_token", null)
      .eq("extension_token_consumed", token);
  };
  try {
    const stage = (await loadStageByToken(token)) as any;
    if (!stage) return { ok: false, error: "Invitation not found" };
    // Reject if the token's already been consumed — prevents the
    // client from re-extending by re-clicking the link.
    if (stage.extension_token !== token) {
      return {
        ok: false,
        error: "This extension link has already been used.",
      };
    }
    if (stage.status !== "staged") {
      return {
        ok: false,
        error: "This stage isn't currently active.",
      };
    }

    // CLAIM the token first, atomically: only the request whose update
    // still finds the token live goes on, so a double tap, two open
    // tabs, or a retry can never bill the extension twice. The token
    // moves to extension_token_consumed so /x/{token} still shows the
    // "Thanks" state.
    prevConsumed = stage.extension_token_consumed ?? null;
    const { data: claimed, error: claimErr } = await supabase
      .from("stages")
      .update({ extension_token: null, extension_token_consumed: token })
      .eq("id", stage.id)
      .eq("extension_token", token)
      .select("id");
    if (claimErr) throw new Error(claimErr.message);
    if (!claimed || claimed.length === 0) {
      return {
        ok: false,
        error: "This extension link has already been used.",
      };
    }
    claimedStageId = stage.id;

    // A 30-day extension — computed ONCE and passed into the invoice
    // generator so the PDF and the stage row always agree. (This was
    // previously computed in two places, and this copy said 60 — the
    // stage jumped two months while the client's invoice said one.)
    const newDestage = addDaysISO(
      stage.destage_date ?? todayPacificISO(),
      30,
    );
    // The new row's pay token, made here so the PDF links the same pay
    // page the row will have.
    const payToken = randomUUID();
    const { url, amount } = await generateExtensionInvoice(
      stage,
      undefined,
      newDestage,
      payToken,
    );

    // Insert a per-extension history row (source of truth for the
    // display). Capture the id so we can stamp pdf_sent_at after
    // the confirmation email goes out.
    // Lightweight acceptance record — the client's one-tap confirm is
    // the agreement; stamp who, when, and a basic audit trail. The
    // person who confirmed is the payer: the seller on a handed-off
    // stage, else the client.
    const recipient = stageRecipient(stage);
    const acceptedBy = [recipient.name, recipient.email]
      .filter(Boolean)
      .join(" · ") || null;
    const { data: extRow, error: extErr } = await supabase
      .from("stage_extensions")
      .insert({
        stage_id: stage.id,
        extension_date: newDestage,
        amount,
        pdf_url: url,
        paid_at: null,
        source: "auto",
        pay_token: payToken,
        accepted_at: new Date().toISOString(),
        accepted_by: acceptedBy,
        accepted_ip: accept?.ip ?? null,
        accepted_user_agent: accept?.userAgent ?? null,
      })
      .select("id")
      .single();
    if (extErr) throw new Error(extErr.message);
    extensionRowId = extRow?.id ?? null;

    const { error } = await supabase
      .from("stages")
      .update({
        destage_date: newDestage,
        extension_count: (stage.extension_count ?? 0) + 1,
        extension_invoice_pdf_url: url,
        extension_invoice_amount: amount,
        extension_invoice_paid_at: null,
        // New destage date → a new offer when it comes near.
        extension_email_sent_at: null,
      })
      .eq("id", stage.id);
    if (error) throw new Error(error.message);
    // Billed: from here on the link stays used, whatever happens.
    claimedStageId = null;

    // Email + admin push after the response: the client's confirmation
    // page doesn't wait on them, and their failure isn't the client's
    // to see (admins see the extension row and its "not sent" state).
    const rowId = extensionRowId;
    after(async () => {
      try {
        // Email client a confirmation + invoice link.
        // Seller pays when the agent handed the stage off.
        const sent = await sendExtensionEmailToClient({
          clientName: recipient.name,
          clientEmail: recipient.email,
          address: stage.address,
          newDestage,
          amount,
          invoiceUrl: url,
          coSignerEmails: stageCoSigners(stage).map((c) => c.email),
          payToken,
          unpaid: true,
        });
        if (sent && rowId) {
          await supabase
            .from("stage_extensions")
            .update({ pdf_sent_at: new Date().toISOString() })
            .eq("id", rowId);
        }
      } catch (e) {
        console.error("[extension] confirmation email failed:", e);
      }
      try {
        await notifyAdmins(
          `${stage.address}: extended 30 days (through ${formatMDY(newDestage)}). $${amount.toFixed(2)} invoice generated.`,
          stage.id,
        );
      } catch (e) {
        console.error("[extension] admin push failed:", e);
      }
    });

    return { ok: true, newDestageDate: newDestage, amount };
  } catch (err: any) {
    console.error("[extension] extendStage error:", err);
    try {
      await release();
    } catch (e) {
      console.error("[extension] couldn't give the link back:", e);
    }
    return { ok: false, error: err?.message || "Extension failed" };
  }
}

/**
 * Client clicked "Schedule destage" — they're sticking with the
 * existing destage_date. No DB change beyond burning the token;
 * we just ping the admin team to make sure it gets on the calendar.
 */
export async function recordDestageChoice(
  token: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const stage = (await loadStageByToken(token)) as any;
    if (!stage) return { ok: false, error: "Invitation not found" };
    if (stage.extension_token !== token) {
      // Already decided — treat as a no-op success so the page just
      // shows the "Thanks" state instead of an error.
      return { ok: true };
    }

    const supabase = createAdminClient();
    // Claim atomically: only one request burns the token and notifies.
    const { data: claimed, error: claimErr } = await supabase
      .from("stages")
      .update({
        extension_token: null,
        extension_token_consumed: token,
      })
      .eq("id", stage.id)
      .eq("extension_token", token)
      .select("id");
    if (claimErr) throw new Error(claimErr.message);
    if (!claimed || claimed.length === 0) return { ok: true };

    await notifyAdmins(
      `${stage.address}: client confirmed destage on ${formatMDY(stage.destage_date)}.`,
      stage.id,
    );
    return { ok: true };
  } catch (err: any) {
    console.error("[extension] recordDestageChoice error:", err);
    return { ok: false, error: err?.message || "Update failed" };
  }
}
