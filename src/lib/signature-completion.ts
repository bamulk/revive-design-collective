// Decides whether a SignatureAPI webhook means the AGREEMENT is signed --
// every signer done -- as opposed to one recipient finishing their part, or
// someone posting a claim to the URL.
//
// Kept free of imports so the decision can be tested on its own
// (scripts/test-signature-completion.mjs).

export type SignatureCompletionInput = {
  /** Lower-cased event / status strings pulled from the webhook payload. */
  signals: string[];
  /** SignatureAPI answered the re-fetch: the two fields below are its word. */
  refetched: boolean;
  /** Status of the re-fetched envelope, lower-cased. "" when the re-fetch failed. */
  envelopeStatus: string;
  /** Every signer on the re-fetched envelope is completed. False when the re-fetch failed. */
  recipientsAllDone: boolean;
};

/**
 * signed       the re-fetch says everyone is done, whatever the event was
 * unconfirmed  the event says complete, the re-fetch says not: change nothing
 * retry        the event says complete, the re-fetch failed: change nothing and
 *              answer non-2xx, so SignatureAPI tries again (up to 48 hours)
 * status_only  anything else: note the event, nothing is signed
 */
export type SignatureDecision = "signed" | "unconfirmed" | "retry" | "status_only";

/** Does the payload itself claim that the whole agreement is complete? */
export function claimsCompletion(signals: string[]): boolean {
  // A recipient-scoped event (recipient.completed, ...) only says that ONE
  // signer finished. On a two-signer agreement the first of these lands
  // while the other signer is still outstanding, so it never claims the
  // agreement, even with a bare status riding along in its payload.
  if (signals.some((s) => s.startsWith("recipient."))) return false;
  return signals.some(
    (s) =>
      s === "completed" ||
      s === "signed" ||
      s === "envelope.completed" ||
      s.endsWith(".completed"),
  );
}

/**
 * Anyone who has an envelope id can post to the webhook (its shared secret is
 * optional), so a payload is only ever a reason to look: the envelope, re-fetched
 * from SignatureAPI, decides. Its status can lag at in_progress for a moment
 * after the last signer finishes, which is why the recipients are checked too.
 */
export function decideSignatureEvent(i: SignatureCompletionInput): SignatureDecision {
  if (i.refetched && (i.envelopeStatus === "completed" || i.recipientsAllDone)) {
    return "signed";
  }
  if (!claimsCompletion(i.signals)) return "status_only";
  return i.refetched ? "unconfirmed" : "retry";
}

export function isAgreementSigned(i: SignatureCompletionInput): boolean {
  return decideSignatureEvent(i) === "signed";
}
