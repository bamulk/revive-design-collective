import { NextRequest, NextResponse } from "next/server";
import { cronAuthFailure } from "@/lib/cron-auth";
import { stageRecipient } from "@/lib/stage-recipient";
import { createAdminClient } from "@/lib/supabase/admin";
import { sendEmail, isEmailConfigured } from "@/lib/email-send";
import { newExtensionToken } from "@/lib/extension-core";
import { emailButton } from "@/lib/email-button";
import { todayPacificISO, formatMDY } from "@/lib/time";
import { daysFromTodayPhrase, daysUntil, offerWindow } from "@/lib/extension-offer";
import { extensionFee, extensionIsHalf } from "@/lib/extension-fee";

const APP_NAME = "Revive Design Collective";

/**
 * Daily cron — emails clients when their destage_date is 3 to 10 days
 * away (Pacific), once per destage date, asking if they want to extend
 * 30 more days or schedule the destage. A window rather than one exact
 * day, so a missed or failed run is picked up the next day; the email
 * states the real number of days left. extension_email_sent_at is
 * cleared whenever the destage date changes, so each new date gets its
 * own offer.
 *
 * Vercel cron auth: the `CRON_SECRET` env var must match the
 * Authorization bearer token Vercel sends.
 */
export const maxDuration = 60;

export async function GET(req: NextRequest) {
  const denied = cronAuthFailure(req, "extension-reminders", { allowWhenUnset: true });
  if (denied) return denied;

  if (!isEmailConfigured()) {
    return NextResponse.json(
      { ok: false, error: "Email isn't configured" },
      { status: 500 },
    );
  }

  const baseUrl = (process.env.NEXT_PUBLIC_APP_URL || "").replace(/\/$/, "");
  if (!baseUrl) {
    return NextResponse.json(
      { ok: false, error: "NEXT_PUBLIC_APP_URL not set" },
      { status: 500 },
    );
  }

  // Stages whose destage_date is 3 to 10 days out, not yet offered.
  const today = todayPacificISO();
  const range = offerWindow(today);
  const target = `${range.from}..${range.to}`;
  const supabase = createAdminClient();
  const { data: stages, error } = await supabase
    .from("stages")
    .select(
      "id, address, city, amount, line_items, extension_fee, stage_date, destage_date, extension_token, homeowner_name, homeowner_email, clients(name, email)",
    )
    .eq("status", "staged")
    .gte("destage_date", range.from)
    .lte("destage_date", range.to)
    .is("extension_email_sent_at", null)
    .order("destage_date", { ascending: true });

  if (error) {
    console.error("[cron/extension-reminders] query error:", error);
    return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
  }

  // BCC every admin on the renewal offers so the office always sees
  // exactly what went out to whom (same pattern as invoice/estimate
  // emails).
  const { data: admins } = await supabase
    .from("profiles")
    .select("email")
    .eq("role", "admin");
  const adminEmails = (admins ?? [])
    .map((a: any) => a.email as string | null)
    .filter((e): e is string => !!e)
    .slice(0, 50);

  let sent = 0;
  let skipped = 0;
  let failed = 0;

  for (const s of (stages ?? []) as any[]) {
    // The seller decides (and pays for) extensions on a handed-off stage.
    const recipient = stageRecipient(s);
    const clientEmail = recipient.email ?? undefined;
    if (!clientEmail) {
      // No email — log + stamp so we don't keep retrying every day.
      await supabase
        .from("stages")
        .update({ extension_email_sent_at: new Date().toISOString() })
        .eq("id", s.id);
      skipped += 1;
      continue;
    }

    // Generate a fresh token if one isn't already on file.
    let token = s.extension_token;
    if (!token) {
      token = newExtensionToken();
      const { error: tokErr } = await supabase
        .from("stages")
        .update({ extension_token: token })
        .eq("id", s.id);
      if (tokErr) {
        console.error("[cron/extension-reminders] token write failed:", tokErr);
        failed += 1;
        continue;
      }
    }

    const link = `${baseUrl}/x/${token}`;
    const daysText = daysFromTodayPhrase(daysUntil(today, String(s.destage_date)));
    const firstName =
      (recipient.name || "there").split(" ")[0] || "there";
    const subject = `Action needed: staging at ${s.address}`;
    // The stage's real extension fee: the same amount the extension
    // invoice will bill.
    const fee = `$${extensionFee(s).toFixed(2)}`;
    const feeIsHalf = extensionIsHalf(s);
    const feeText = feeIsHalf
      ? `${fee} (50% of your original staging fee)`
      : fee;
    const feeHtml = feeIsHalf
      ? `<strong>${fee}</strong> (50% of your original staging fee)`
      : `<strong>${fee}</strong>`;
    const text = `Hi ${firstName},

Your staging at ${s.address} is scheduled to be removed on ${formatMDY(s.destage_date)} (${daysText}).

If you'd like to keep the staging in place for another 30 days, the extension is ${feeText}. Otherwise we'll come pick everything up on the scheduled day.

Let us know which you'd prefer:
${link}

— Revive Design Collective`;
    const html = `<!DOCTYPE html>
<html><body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; line-height:1.5; color:#0f172a; max-width:560px; margin:0 auto; padding:24px;">
  <p>Hi ${firstName},</p>
  <p>Your staging at <strong>${s.address}</strong> is scheduled to be removed on
  <strong>${formatMDY(s.destage_date)}</strong> (${daysText}).</p>
  <p>If you'd like to <strong>keep the staging</strong> for another 30 days, the extension is ${feeHtml}. Otherwise we'll come pick everything up on the scheduled day.</p>
  ${emailButton({ href: link, label: "Choose extend or destage" })}
  <p style="font-size:13px; color:#64748b;">If the button doesn't work, copy and paste this link:<br/><span style="word-break:break-all;">${link}</span></p>
  <hr style="border:none; border-top:1px solid #e2e8f0; margin:24px 0;" />
  <p style="font-size:12px; color:#94a3b8;">Revive Design Collective</p>
</body></html>`;

    const bcc = adminEmails.filter((e) => e !== clientEmail);
    try {
      await sendEmail({
        to: clientEmail,
        ...(bcc.length > 0 ? { bcc } : {}),
        subject,
        text,
        html,
      });
      await supabase
        .from("stages")
        .update({ extension_email_sent_at: new Date().toISOString() })
        .eq("id", s.id);
      sent += 1;
    } catch (e: any) {
      console.error(`[cron/extension-reminders] send to ${clientEmail} failed:`, e);
      failed += 1;
    }
  }

  console.log("[cron/extension-reminders]", { target, sent, skipped, failed });
  return NextResponse.json({ ok: true, target, sent, skipped, failed });
}
