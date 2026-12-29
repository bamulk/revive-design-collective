// Reusable signature-send pipeline. Takes an explicit Supabase client
// so it can run from either:
//   - the authenticated server action (cookie-based client), or
//   - the anonymous estimate-accept flow (service-role admin client).
//
// Throws on any error so callers can decide whether to surface it.
//
// A stage has ONE signature request at a time. Once a new one is saved
// on the stage, the one it replaced is cancelled at SignatureAPI, so the
// links in older emails stop working. A cancel that fails is logged and
// does not fail the send. A new request that cannot be saved is
// cancelled at once (its signature would never register) and the send
// fails, leaving the earlier request exactly as it was.
//
// A SIGNED agreement is never replaced unless the caller says so
// (replaceSigned): only staff's "Send updated agreement" does.

import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizeStageLength } from "@/lib/stage-length";
import { cancelEnvelope, createEnvelope } from "./signature";
import { stageIsSigned } from "./signature-status";
import { buildStagePricing } from "@/lib/stage-pricing";
import { stagedRoomsSummary } from "@/lib/staged-rooms";
import { generateContractPdf } from "./contract-pdf";
import { extensionFee, extensionIsHalf } from "./extension-fee";
import { stageCoSigners } from "./co-signers";
import {
  DEFAULT_TEMPLATE,
  type ContractTemplate,
  type ContractTerm,
} from "./contract-template";

export type SendSignatureOptions = {
  /** Replace an agreement that is already signed. Only staff's "Send
   *  updated agreement" passes this. */
  replaceSigned?: boolean;
};

export const ALREADY_SIGNED_MESSAGE =
  "This agreement is already signed, so it was not replaced. To send a new one anyway, use Send updated agreement.";

export async function sendSignatureFromStage(
  supabase: SupabaseClient,
  stageId: string,
  opts: SendSignatureOptions = {}
): Promise<void> {
  const { data: stage } = await supabase
    .from("stages")
    .select(
      "id, address, amount, stage_date, destage_date, stage_length_days, package_key, add_ons, discount, travel_fee, line_items, extension_fee, staged_rooms, agent_note, co_signers, secondary_recipient_name, secondary_recipient_email, homeowner_name, homeowner_email, signature_envelope_id, signature_status, signature_completed_at, client:clients(id, name, email, address)"
    )
    .eq("id", stageId)
    .single();
  if (!stage) throw new Error("Stage not found");
  if (!opts.replaceSigned && stageIsSigned(stage)) {
    throw new Error(ALREADY_SIGNED_MESSAGE);
  }
  // The request already out for this stage, if any. Noted now: the row
  // stops saying once the new envelope is saved on it.
  const previousEnvelopeId: string | null =
    typeof stage.signature_envelope_id === "string" && stage.signature_envelope_id
      ? stage.signature_envelope_id
      : null;
  // The PostgREST FK alias can come back as either a single row or an
  // array depending on the query shape — handle both.
  const client = Array.isArray(stage.client) ? stage.client[0] : stage.client;
  const c = client as
    | { id: string; name: string; email: string | null; address: string | null }
    | null
    | undefined;

  // Recipient override: in the realtor-intake flow the stage's client is
  // the agent, but the homeowner (entered via the public intake form) is
  // who signs. When a homeowner is on file, they are the signer; otherwise
  // the signer is the stage's client (legacy / estimate-accept path).
  const homeownerName =
    typeof stage.homeowner_name === "string" ? stage.homeowner_name.trim() : "";
  const homeownerEmail =
    typeof stage.homeowner_email === "string"
      ? stage.homeowner_email.trim()
      : "";
  const hasHomeowner = !!(homeownerName && homeownerEmail);
  const recipientName = hasHomeowner ? homeownerName : c?.name ?? "";
  const recipientEmail = hasHomeowner ? homeownerEmail : c?.email ?? "";
  const recipientAddress = hasHomeowner ? null : c?.address ?? null;
  if (!recipientEmail) {
    throw new Error(
      "No signer email on file — enter the homeowner on the intake form, or add a client email first."
    );
  }

  // Contract template lookup. Service-role bypasses the RLS that gates
  // the table to authenticated users, so this works from both callers.
  let template: ContractTemplate = DEFAULT_TEMPLATE;
  try {
    const { data: tmpl } = await supabase
      .from("contract_template")
      .select("company_name, intro, terms")
      .eq("id", 1)
      .single();
    if (tmpl) {
      const terms = Array.isArray(tmpl.terms)
        ? (tmpl.terms as ContractTerm[])
        : [];
      template = {
        company_name: tmpl.company_name || DEFAULT_TEMPLATE.company_name,
        intro: tmpl.intro,
        terms: terms.length ? terms : DEFAULT_TEMPLATE.terms,
      };
    }
  } catch {
    // Fall back to defaults — better than blocking the signature send.
  }

  const pricing = buildStagePricing(stage);
  const lineItems = pricing.lineItems;

  // Co-signers (e.g. partners on a flip). Every one signs and initials
  // the agreement; the envelope finalizes when all signers are done.
  // Anyone sharing the main signer's email is left off, so one person
  // never gets two places on the same envelope.
  const coSigners = stageCoSigners(stage).filter(
    (s) => s.email !== recipientEmail.trim().toLowerCase(),
  );

  const { bytes: pdfBytes, fields } = await generateContractPdf({
    companyName: template.company_name,
    clientName: recipientName,
    clientAddress: recipientAddress,
    propertyAddress: stage.address,
    amount: Number(stage.amount),
    stageDate: stage.stage_date,
    destageDate: stage.destage_date,
    stageLengthDays: normalizeStageLength(stage.stage_length_days ?? 60),
    coSignerNames: coSigners.map((s) => s.name),
    stageId: stage.id,
    lineItems,
    discount: pricing.discount,
    intro: template.intro,
    terms: template.terms,
    // Scope of work — the rooms picked on the stage form. Null when
    // none are checked, so the block simply doesn't render.
    packageIncludesNote: stagedRoomsSummary((stage as any).staged_rooms),
    // "Note for the client" — also on the invoice and its email.
    clientNote:
      typeof (stage as any).agent_note === "string"
        ? (stage as any).agent_note
        : null,
    // This stage's 30-day extension fee ({{extension_amount}} and
    // {{extension_price}} in the terms).
    extensionFee: extensionFee(stage),
    extensionIsHalf: extensionIsHalf(stage),
  });

  const path = `${stage.id}/${Date.now()}-${crypto.randomUUID()}.pdf`;
  const { error: upErr } = await supabase.storage
    .from("contracts")
    .upload(path, pdfBytes, {
      contentType: "application/pdf",
      upsert: false,
    });
  if (upErr) throw new Error(upErr.message);

  const { data: urlData } = supabase.storage
    .from("contracts")
    .getPublicUrl(path);

  const envelope = await createEnvelope({
    title: `Staging Agreement — ${stage.address}`,
    documentUrl: urlData.publicUrl,
    recipient: { name: recipientName, email: recipientEmail },
    // Positions come from the rendered layout (the editable terms can
    // push the blocks down or onto page 2), so the overlays always
    // land on the drawn lines. Initials on the Additional Fees block
    // are required.
    position: fields.signature,
    initialsPosition: fields.initials,
    ...(coSigners.length > 0
      ? {
          coSigners: coSigners.map((s, i) => ({
            name: s.name,
            email: s.email,
            signature: fields.coSigners[i].signature,
            initials: fields.coSigners[i].initials,
          })),
        }
      : {}),
  });

  const { error: saveErr } = await supabase
    .from("stages")
    .update({
      signature_envelope_id: envelope.id,
      signature_status: envelope.status || "sent",
      signature_sent_at: new Date().toISOString(),
      signature_signer_email: recipientEmail,
      signature_completed_at: null,
      signed_pdf_url: null,
      // This envelope carries the initialed Additional Fees block.
      agreement_fee_initials: true,
    })
    .eq("id", stage.id);
  if (saveErr) {
    // Nothing on the stage points at the new envelope, so a signature on
    // it would never register. Take it back; the earlier request (if
    // any) stays the live one.
    // An envelope created a moment ago is still being prepared, and
    // SignatureAPI refuses (409) to cancel it until it is in progress, so
    // a refusal is tried again briefly. Only a real cancel counts here.
    let undone = await cancelEnvelope(envelope.id, "Could not be saved in the app");
    for (let i = 0; i < 2 && undone === "not_open"; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      undone = await cancelEnvelope(envelope.id, "Could not be saved in the app");
    }
    console.error(
      "[sendSignatureFromStage] could not save the new envelope:",
      stage.id,
      envelope.id,
      saveErr.message,
      "cancel:",
      undone,
    );
    throw new Error(
      undone !== "canceled"
        ? `The agreement was emailed but the app could not save it (${saveErr.message}), and it could not be withdrawn. Tell the signer to ignore that email, then send again.`
        : `The agreement could not be saved (${saveErr.message}), so it was withdrawn. Nothing changed; try again.`
    );
  }

  // The new request is saved: the one it replaced must not stay signable.
  if (previousEnvelopeId && previousEnvelopeId !== envelope.id) {
    const cancelled = await cancelEnvelope(
      previousEnvelopeId,
      "Replaced by an updated agreement",
    );
    if (cancelled === "failed") {
      console.error(
        "[sendSignatureFromStage] the earlier signature request may still be open:",
        stage.id,
        previousEnvelopeId,
      );
    }
  }
}
