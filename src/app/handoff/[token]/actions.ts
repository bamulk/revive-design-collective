"use server";

import { createClient as createAdminClient } from "@supabase/supabase-js";
import { revalidatePath } from "next/cache";
import { sendSignatureFromStage } from "@/lib/signature-send-core";
import { isSignatureConfigured } from "@/lib/signature";
import { handoffRefusal } from "@/lib/handoff-guard";
import { notifyAgreementNotSent } from "@/lib/notify";

function admin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY!;
  return createAdminClient(url, key, { auth: { persistSession: false } });
}

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** sent is false when the choice was saved but the agreement did not go
 *  out; the admins have been told and send it themselves. */
export type HandoffResult = { ok: true; sent: boolean } | { ok: false; error: string };

const USED_MESSAGE = "This link has already been used or is no longer valid.";

/** What the stage needs for the refusal check, read with the token. */
const STAGE_COLUMNS =
  "id, address, signature_envelope_id, signature_completed_at, signature_status, signed_pdf_url, client:clients(name, email)";

/**
 * Sends the agreement after the agent's choice was saved. A failure (or
 * signing not set up) is not the agent's to fix: the admins get a push to
 * send it from the stage page, and the agent is told the team will.
 */
async function sendAfterChoice(
  sb: ReturnType<typeof admin>,
  stage: { id: string; address?: string | null },
  chosen: string,
  where: string,
): Promise<boolean> {
  let reason = "signing is not set up";
  if (isSignatureConfigured()) {
    try {
      await sendSignatureFromStage(sb as never, stage.id);
      return true;
    } catch (e) {
      console.error(`[${where}] signature send failed:`, e);
      reason = (e as Error)?.message || "the send failed";
    }
  }
  try {
    await notifyAgreementNotSent({
      stageId: stage.id,
      address: stage.address || "A stage",
      chosen,
      reason: reason.slice(0, 160),
    });
  } catch (e) {
    console.error(`[${where}] admin notice failed:`, e);
  }
  return false;
}

/**
 * The agent keeps the stage: they sign and pay. Consumes the token and
 * sends the agreement to them. Nothing was sent before this point.
 */
export async function keepForSelfAction(token: string): Promise<HandoffResult> {
  try {
    const t = (token || "").trim();
    if (t.length < 16) return { ok: false, error: "Invalid link." };

    const sb = admin();
    const { data: stage } = await sb
      .from("stages")
      .select(STAGE_COLUMNS)
      .eq("handoff_token", t)
      .maybeSingle();
    if (!stage) return { ok: false, error: USED_MESSAGE };
    // An agreement already out or signed is never replaced from here.
    const refusal = handoffRefusal(stage);
    if (refusal) return { ok: false, error: refusal };
    const client = (Array.isArray(stage.client) ? stage.client[0] : stage.client) as
      | { name?: string | null; email?: string | null }
      | null;
    if (!client?.email) {
      return {
        ok: false,
        error:
          "We don't have an email on file for you — please contact us and we'll sort it out.",
      };
    }

    // No homeowner override: the stage's client (the agent) stays the
    // signer and payer. Stamp the decision + consume the token, only if
    // the token is still this one and nothing was sent meanwhile: of two
    // clicks at once, one gets the row and the other sends nothing.
    const { data: claimed, error: upErr } = await sb
      .from("stages")
      .update({
        handoff_completed_at: new Date().toISOString(),
        handoff_token: null,
        handoff_token_consumed: t,
      })
      .eq("id", stage.id)
      .eq("handoff_token", t)
      .is("signature_envelope_id", null)
      .is("signature_completed_at", null)
      .select("id");
    if (upErr) return { ok: false, error: upErr.message };
    if (!claimed || claimed.length === 0) return { ok: false, error: USED_MESSAGE };

    const sent = await sendAfterChoice(
      sb,
      stage,
      `themselves${client.name ? ` (${client.name})` : ""}`,
      "keepForSelfAction",
    );

    revalidatePath(`/handoff/${t}`);
    return { ok: true, sent };
  } catch (e: any) {
    console.error("keepForSelfAction failed:", e);
    return { ok: false, error: e?.message || "Something went wrong." };
  }
}

/**
 * The agent passes the stage to their seller. Stores the seller as the
 * stage's recipient override, consumes the token, and sends them the
 * agreement — which then names the seller as the signing party, and
 * whose invoice goes to them too.
 */
export async function submitHandoffAction(input: {
  token: string;
  sellerName: string;
  sellerEmail: string;
}): Promise<HandoffResult> {
  try {
    const token = (input.token || "").trim();
    if (token.length < 16) return { ok: false, error: "Invalid link." };
    const name = (input.sellerName || "").trim();
    const email = (input.sellerEmail || "").trim().toLowerCase();
    if (!name) return { ok: false, error: "Enter the seller's name." };
    if (!EMAIL_RE.test(email)) {
      return { ok: false, error: "Enter a valid seller email." };
    }

    const sb = admin();
    const { data: stage } = await sb
      .from("stages")
      .select(STAGE_COLUMNS)
      .eq("handoff_token", token)
      .maybeSingle();
    if (!stage) return { ok: false, error: USED_MESSAGE };
    // An agreement already out or signed is never replaced from here.
    const refusal = handoffRefusal(stage);
    if (refusal) return { ok: false, error: refusal };

    // Don't let the agent hand off to themselves — that would just
    // re-send the same agreement to the same inbox.
    const client = Array.isArray(stage.client) ? stage.client[0] : stage.client;
    const agentEmail = (client as { email?: string | null } | null)?.email;
    if (agentEmail && agentEmail.toLowerCase() === email) {
      return {
        ok: false,
        error:
          "That's your own email — enter the seller's address to hand this off.",
      };
    }

    // Claimed only if the token is still this one and nothing was sent
    // meanwhile, so a double submit cannot send twice.
    const { data: claimed, error: upErr } = await sb
      .from("stages")
      .update({
        homeowner_name: name,
        homeowner_email: email,
        handoff_completed_at: new Date().toISOString(),
        handoff_token: null,
        handoff_token_consumed: token,
      })
      .eq("id", stage.id)
      .eq("handoff_token", token)
      .is("signature_envelope_id", null)
      .is("signature_completed_at", null)
      .select("id");
    if (upErr) return { ok: false, error: upErr.message };
    if (!claimed || claimed.length === 0) return { ok: false, error: USED_MESSAGE };

    // Send the agreement to the seller. Nothing went out before this
    // choice. The decision is recorded either way; a failed send is
    // handed to the admins.
    const sent = await sendAfterChoice(
      sb,
      stage,
      `the seller, ${name} <${email}>`,
      "submitHandoffAction",
    );

    revalidatePath(`/handoff/${token}`);
    return { ok: true, sent };
  } catch (e: any) {
    console.error("submitHandoffAction failed:", e);
    return { ok: false, error: e?.message || "Something went wrong." };
  }
}
