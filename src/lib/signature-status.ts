// What a stage's signature_status means, and how a SignatureAPI webhook
// event changes it. Shared by the stage page (the badge), the webhook,
// send-core and the agent's handoff link.
//
// Kept free of imports so the rules can be tested on their own
// (scripts/test-signature-status.mjs).

function norm(status: string | null | undefined): string {
  return (status ?? "").trim().toLowerCase();
}

/** Some but not all signers done: "partial", or the raw event name an
 *  older webhook stored. */
export function isSignaturePartial(status: string | null | undefined): boolean {
  const s = norm(status);
  return s === "partial" || s === "recipient.completed";
}

/** The whole agreement signed. */
export function isSignatureDone(status: string | null | undefined): boolean {
  const s = norm(status);
  if (isSignaturePartial(s)) return false;
  return s.includes("complete") || s.includes("signed");
}

/** A signer declined (SignatureAPI: recipient.rejected). */
export function isSignatureDeclined(status: string | null | undefined): boolean {
  return /reject|declin/.test(norm(status));
}

/** The signing email could not be delivered (recipient.hard_bounced). */
export function isSignatureBounced(status: string | null | undefined): boolean {
  return norm(status).includes("bounce");
}

/** Something staff must act on: no routine event may hide it. */
export function isSignatureProblem(status: string | null | undefined): boolean {
  return /bounce|reject|declin|fail|cancel/.test(norm(status));
}

/** Is the stage's agreement signed, by any route (webhook, sync, the
 *  manual mark or an attached PDF)? */
export function stageIsSigned(stage: {
  signature_completed_at?: string | null;
  signature_status?: string | null;
}): boolean {
  return !!stage.signature_completed_at || isSignatureDone(stage.signature_status);
}

export type SignatureBadgeTone = "signed" | "partial" | "problem" | "viewed" | "pending";

/** The words and colour of the stage page's Signature badge. */
export function signatureBadge(status: string | null | undefined): {
  label: string;
  tone: SignatureBadgeTone;
} {
  const s = norm(status);
  if (isSignaturePartial(s)) return { label: "Partly signed", tone: "partial" };
  if (isSignatureDone(s)) return { label: "Signed", tone: "signed" };
  if (isSignatureDeclined(s)) return { label: "Declined", tone: "problem" };
  if (isSignatureBounced(s)) return { label: "Not delivered", tone: "problem" };
  if (s.includes("fail")) return { label: "Delivery failed", tone: "problem" };
  if (s.includes("cancel")) return { label: "Cancelled", tone: "problem" };
  if (s.includes("view")) return { label: "Viewed", tone: "viewed" };
  return { label: "Sent", tone: "pending" };
}

/**
 * The status a webhook event that does NOT sign the agreement leaves on
 * a stage that is not signed yet. null means "leave it as it is".
 *
 *  - one signer finishing (recipient.completed) is "partial", unless a
 *    signer already declined: "Declined" stays so staff still see it;
 *  - a problem (rejected, bounced, failed, cancelled) is always written;
 *  - a routine event (sent, viewed, accessed, delivered, ...) never
 *    replaces a problem or "partial": staff must still see that someone
 *    declined, that an email bounced, or that someone has signed;
 *  - an event whose name would read as signed (recipient.signed, say)
 *    changes nothing, since only the envelope re-fetch can say that.
 *
 * A completion and a fresh send replace anything: those are written by
 * the webhook's signed branch and by send-core, not here.
 */
export function nextUnsignedStatus(
  current: string | null | undefined,
  event: string,
  signals: string[],
): string | null {
  const e = norm(event);
  const recipientDone = signals.some(
    (s) => norm(s).startsWith("recipient.") && norm(s).endsWith(".completed"),
  );
  if (recipientDone) return isSignatureDeclined(current) ? null : "partial";
  if (isSignatureProblem(e)) return e;
  if (isSignatureProblem(current) || isSignaturePartial(current)) return null;
  if (/sign|complete/.test(e)) return null;
  return e || "updated";
}

/** Webhook events that push a note to the admins: a signer declined, or
 *  the signing email to one of them bounced. */
export function signatureAlertKind(
  event: string,
): "declined" | "bounced" | null {
  const e = norm(event);
  if (!e.startsWith("recipient.")) return null;
  if (/reject|declin/.test(e)) return "declined";
  if (e.includes("bounce")) return "bounced";
  return null;
}
