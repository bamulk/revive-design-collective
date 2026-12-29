// SignatureAPI webhook receiver.
//
// Configure this URL in the SignatureAPI dashboard (e.g.
// https://your-app.com/api/signatures/webhook). On envelope.completed we
// download the signed PDF, cache it in Supabase Storage, and stamp the stage.
//
// The exact JSON shape SignatureAPI sends isn't fully documented in what I
// have access to, so we read defensively: we look for a status/event string
// and an envelope id in common locations. Whether that adds up to a signed
// agreement is decided in @/lib/signature-completion: the envelope re-fetched
// from SignatureAPI decides, never the payload, and one signer finishing
// (recipient.completed) is NOT the agreement being signed. Until every
// signer is done such an event is stored as signature_status "partial".
//
// A completion the re-fetch doesn't confirm yet (it can lag a moment behind
// the last signer) answers 409, and one it can't check (SignatureAPI down)
// answers 503. Both change nothing, so SignatureAPI delivers the event again
// later: that retry is the only net. Once the stage is signed both answer
// 200 instead, since nothing is left to confirm.

import { NextResponse } from "next/server";
import { createClient as createAdminClient } from "@supabase/supabase-js";
import { downloadSignedPdf, getEnvelope } from "@/lib/signature";
import { decideSignatureEvent } from "@/lib/signature-completion";
import { nextUnsignedStatus, signatureAlertKind } from "@/lib/signature-status";
import { storeSignedPdf } from "@/lib/signed-pdf-store";
import { notifySignatureProblem } from "@/lib/notify";
import { generateInvoiceFor } from "@/lib/invoice-generate-core";
import { sendInvoiceEmailFor } from "@/lib/invoice-email-core";

export const runtime = "nodejs";

function admin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Supabase service credentials missing");
  return createAdminClient(url, key, { auth: { persistSession: false } });
}

export async function POST(req: Request) {
  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "bad json" }, { status: 400 });
  }

  // Optional shared-secret check — set SIGNATURE_WEBHOOK_SECRET in env and
  // configure the matching value on SignatureAPI's webhook.
  const expected = process.env.SIGNATURE_WEBHOOK_SECRET;
  if (expected) {
    const provided =
      req.headers.get("x-signature-secret") ||
      req.headers.get("x-webhook-secret") ||
      body.secret;
    if (provided !== expected) {
      return NextResponse.json({ ok: false }, { status: 401 });
    }
  }

  // SignatureAPI documents `type` as the canonical event name (e.g.
  // "envelope.completed"). Older or fan-out payloads may also include
  // event / status / envelope.status. We collect every signal we can
  // find; decideSignatureEvent (below) decides which of them count.
  const signals: string[] = [
    body.event,
    body.type,
    body.status,
    body.envelope?.status,
    body.data?.status,
    body.data?.envelope?.status,
    body.data?.object_status,
  ]
    .filter(Boolean)
    .map((s) => String(s).toLowerCase());

  // SignatureAPI uses prefixed IDs for non-envelope objects (re_, del_,
  // ev_…) and UUIDs for envelopes. Pick the first value that actually
  // looks like a UUID so we don't accidentally call GET /v1/envelopes/
  // with a recipient or event id (which 404s).
  const UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const candidates: (string | undefined)[] = [
    body.envelope_id,
    body.envelopeId,
    body.envelope?.id,
    body.data?.envelope_id,
    body.data?.envelopeId,
    body.data?.envelope?.id,
    body.data?.envelope, // some payloads inline the id as a bare string
    body.object?.envelope_id,
    body.object?.envelope?.id,
    // Fall through to .id last, since on many event payloads .id is the
    // event id, not the envelope id.
    body.envelope?.envelope_id,
    body.data?.object_id,
    body.data?.id,
    body.id,
  ];
  const envelopeId = candidates
    .map((v) => (typeof v === "string" ? v.trim() : ""))
    .find((v) => UUID_RE.test(v));

  console.log("[signature webhook]", {
    signals,
    envelopeId,
    bodyKeys: Object.keys(body || {}),
    dataKeys: body?.data ? Object.keys(body.data) : null,
    candidates: candidates.filter(Boolean),
  });

  if (!envelopeId) {
    console.warn(
      "[signature webhook] no UUID envelope id in payload; skipping.",
      "Top-level keys:",
      Object.keys(body || {}),
      "data keys:",
      body?.data ? Object.keys(body.data) : "(no .data)",
      "raw data preview:",
      JSON.stringify(body?.data ?? body).slice(0, 800)
    );
    return NextResponse.json({ ok: true, skipped: "no envelope id" });
  }

  const sb = admin();
  const event = signals.find((s) => s.includes(".")) || signals[0] || "";

  // Find the stage FIRST: an envelope no stage owns answers 200 and is
  // dropped (a 503 there would be retried for nothing), and a repeated
  // completion must see what is already on file.
  const { data: stageRow, error: lookupErr } = await sb
    .from("stages")
    .select(
      "id, address, invoice_pdf_url, invoice_sent_at, signature_status, signature_completed_at, signed_pdf_url",
    )
    .eq("signature_envelope_id", envelopeId)
    .single();
  if (lookupErr || !stageRow) {
    console.warn(
      "[signature webhook] no stage matched envelope id",
      envelopeId,
      "— ignoring event"
    );
    return NextResponse.json({ ok: true, skipped: "no matching stage" });
  }

  // Re-fetch the envelope from SignatureAPI for ground truth — webhook
  // payloads often arrive while the envelope-level status still says
  // in_progress, even when all recipients are completed.
  let refetched = false;
  let envelopeStatus = "";
  let recipientsAllDone = false;
  let envelopeRecipients: {
    id?: string;
    name?: string;
    email?: string;
    status?: string;
  }[] = [];
  try {
    const envelope = await getEnvelope(envelopeId);
    refetched = true;
    envelopeStatus = String(envelope.status || "").toLowerCase();
    const recipientsRaw = (envelope as unknown as { recipients?: unknown })
      .recipients;
    const recipients: { status?: string; type?: string }[] = Array.isArray(
      recipientsRaw
    )
      ? (recipientsRaw as { status?: string; type?: string }[])
      : [];
    const signers = recipients.filter(
      (r) => !r.type || r.type === "signer" || r.type === "approver"
    );
    envelopeRecipients = signers as typeof envelopeRecipients;
    recipientsAllDone =
      signers.length > 0 &&
      signers.every(
        (r) => String(r.status || "").toLowerCase() === "completed"
      );
    console.log("[signature webhook] envelope refetch:", {
      envelopeStatus,
      recipientsAllDone,
      recipientCount: signers.length,
    });
  } catch (e) {
    console.warn(
      "[signature webhook] envelope refetch failed:",
      (e as Error)?.message ?? e
    );
  }

  // With several signers each one's recipient.completed arrives while the
  // others are still outstanding. Counting that as "signed" stamped the
  // stage and emailed the invoice after one signature, so only the
  // re-fetch above can say everyone is done.
  const decision = decideSignatureEvent({
    signals,
    refetched,
    envelopeStatus,
    recipientsAllDone,
  });
  const alreadySigned = !!stageRow.signature_completed_at;
  if (decision === "unconfirmed" || decision === "retry") {
    // Nothing is written either way.
    if (alreadySigned) {
      return NextResponse.json({
        ok: true,
        stage_id: stageRow.id,
        completed: false,
        decision,
        envelope_status: envelopeStatus || null,
      });
    }
    // Non-2xx, so a real completion the re-fetch was a moment behind on (or
    // couldn't reach) is delivered again.
    console.warn("[signature webhook] completion not confirmed, nothing changed:", {
      decision,
      envelopeId,
      stageId: stageRow.id,
      envelopeStatus,
    });
    return NextResponse.json(
      { ok: false, decision },
      { status: decision === "retry" ? 503 : 409 },
    );
  }
  const isCompleted = decision === "signed";

  const update: Record<string, unknown> = {};

  if (isCompleted) {
    update.signature_status = "signed";
    // A repeated completion keeps the first stamp.
    if (!alreadySigned) {
      update.signature_completed_at = new Date().toISOString();
    }

    // Cache the signed PDF in our storage so it stays accessible even if
    // SignatureAPI retention expires.
    if (!stageRow.signed_pdf_url) {
      try {
        const bytes = await downloadSignedPdf(envelopeId);
        if (bytes) {
          // Linked only when the upload worked: no broken link on the stage.
          const url = await storeSignedPdf(`signed/${envelopeId}.pdf`, bytes, {
            upsert: true,
          });
          if (url) update.signed_pdf_url = url;
        }
      } catch (e) {
        console.error("Signed PDF download failed:", e);
      }
    }
  } else if (!alreadySigned) {
    // status_only: not every signer is done. One signer finishing is stored
    // as "partial": never a word with "signed" or "complete" in it, which
    // other screens read as the whole agreement signed. A problem (a signer
    // declined, an email bounced) is always written, and no routine event
    // (sent, viewed, delivered) replaces it or "partial": see
    // @/lib/signature-status.
    const next = nextUnsignedStatus(stageRow.signature_status, event, signals);
    if (next !== null) update.signature_status = next;
  }
  // else: already signed, and this event can't unsign it. Nothing to write.

  if (Object.keys(update).length === 0) {
    return NextResponse.json({
      ok: true,
      stage_id: stageRow.id,
      completed: false,
      decision,
      envelope_status: envelopeStatus || null,
    });
  }

  // A signer declining or an email bouncing pushes a note to the admins,
  // once per event: only the delivery whose write moves the status from
  // what was read above to this event sends it. A repeat of the same event
  // finds the status already there; two deliveries racing both condition
  // on the old status and only one gets the row back.
  const alertKind = isCompleted ? null : signatureAlertKind(event);
  const prevStatus = stageRow.signature_status ?? null;
  const alerting =
    !!alertKind &&
    update.signature_status === event &&
    String(prevStatus ?? "").toLowerCase() !== event;
  let write = sb.from("stages").update(update).eq("id", stageRow.id);
  if (alerting) {
    write =
      prevStatus === null
        ? write.is("signature_status", null)
        : write.eq("signature_status", prevStatus);
  }
  const { data: written, error } = await write.select("id");
  if (error) {
    console.error("[signature webhook] stage update failed:", error);
    return NextResponse.json({ ok: false }, { status: 500 });
  }

  if (alerting && alertKind && written && written.length > 0) {
    try {
      const d = body?.data ?? {};
      const recipientId = [d.object_id, d.recipient_id, d.recipient?.id].find(
        (v) => typeof v === "string" && v,
      );
      const payloadEmail = [d.recipient_email, d.email, d.recipient?.email].find(
        (v) => typeof v === "string" && v,
      ) as string | undefined;
      const match =
        envelopeRecipients.find((r) => recipientId && r.id === recipientId) ||
        envelopeRecipients.find(
          (r) =>
            payloadEmail &&
            String(r.email || "").toLowerCase() === payloadEmail.toLowerCase(),
        ) ||
        envelopeRecipients.find((r) =>
          (alertKind === "declined" ? /reject|declin/ : /bounce/).test(
            String(r.status || "").toLowerCase(),
          ),
        );
      const name = match?.name || (d.recipient_name as string | undefined) || "";
      const email = match?.email || payloadEmail || "";
      const who = email
        ? name
          ? `${name} <${email}>`
          : email
        : name || "a signer";
      await notifySignatureProblem({
        stageId: stageRow.id,
        address: stageRow.address ?? "A stage",
        kind: alertKind,
        who,
        eventKey: String(body?.id || recipientId || email || event),
      });
    } catch (e) {
      console.warn(
        "[signature webhook] admin notice failed:",
        (e as Error)?.message ?? e,
      );
    }
  }

  // Auto-generate AND email the invoice the moment the signature
  // lands. Skip re-generation when one is already on file (don't
  // blow away a manually-attached PDF) but still send the email if
  // it hasn't been sent yet — so admins always get their BCC'd
  // record.
  if (isCompleted) {
    try {
      if (!stageRow.invoice_pdf_url) {
        await generateInvoiceFor(sb, stageRow.id);
        console.log(
          "[signature webhook] auto-invoice generated for stage",
          stageRow.id,
        );
      }
      // ATOMIC CLAIM — SignatureAPI commonly fires multiple completion
      // events for the same envelope (recipient.completed +
      // envelope.completed + occasional retries). Each lands in its
      // own concurrent function instance. A simple "read then check"
      // guard isn't enough — both instances see invoice_sent_at as
      // null and both fire sendInvoiceEmailFor, double-emailing the
      // client.
      //
      // Instead: try to stamp invoice_sent_at to "now" with a
      // WHERE invoice_sent_at IS NULL condition. Whoever wins the
      // race (the DB resolves the conflict for us) gets a row back;
      // the loser gets nothing and skips the send. If our send then
      // fails, we clear the stamp so a manual retry can proceed.
      const claimAt = new Date().toISOString();
      const { data: claimed, error: claimErr } = await sb
        .from("stages")
        .update({ invoice_sent_at: claimAt })
        .eq("id", stageRow.id)
        .is("invoice_sent_at", null)
        .select("id");
      if (claimErr) {
        console.warn(
          "[signature webhook] auto-invoice claim failed:",
          claimErr.message,
        );
      } else if (!claimed || claimed.length === 0) {
        console.log(
          "[signature webhook] auto-invoice already claimed by another handler — skipping",
          stageRow.id,
        );
      } else {
        const r = await sendInvoiceEmailFor(sb, stageRow.id);
        if (r.ok) {
          console.log(
            "[signature webhook] auto-invoice email sent for stage",
            stageRow.id,
            "messageId=",
            r.messageId,
          );
        } else {
          console.warn(
            "[signature webhook] auto-invoice email failed:",
            r.error,
          );
          // Release the claim so a manual retry can proceed.
          await sb
            .from("stages")
            .update({ invoice_sent_at: null })
            .eq("id", stageRow.id)
            .eq("invoice_sent_at", claimAt);
        }
      }
    } catch (e) {
      console.warn(
        "[signature webhook] auto-invoice flow failed:",
        (e as Error)?.message ?? e,
      );
    }
  }

  return NextResponse.json({
    ok: true,
    stage_id: stageRow.id,
    completed: isCompleted,
    envelope_status: envelopeStatus || null,
  });
}
