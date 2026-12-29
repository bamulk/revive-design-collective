// May the agent's signer-choice link (/handoff/<token>) still send an
// agreement? Not once one is out or signed: sending from the link
// replaces the stage's agreement, so an old link opened late would wipe
// out a signed one or send a second request over the first.
//
// Kept to one pure import so it can be tested on its own
// (scripts/test-signature-status.mjs).

import { stageIsSigned } from "./signature-status";

export const HANDOFF_SIGNED_MESSAGE =
  "This agreement has already been signed, so there is nothing left to choose here. If something needs to change, please contact us.";

export const HANDOFF_SENT_MESSAGE =
  "The agreement for this staging has already been sent. Please check your inbox, or contact us if it should go to someone else.";

export type HandoffStageState = {
  signature_envelope_id?: string | null;
  signature_completed_at?: string | null;
  signature_status?: string | null;
  signed_pdf_url?: string | null;
};

/** The message to show the agent instead of sending, or null when the
 *  link may send the agreement. */
export function handoffRefusal(stage: HandoffStageState): string | null {
  if (stageIsSigned(stage) || stage.signed_pdf_url) return HANDOFF_SIGNED_MESSAGE;
  if (stage.signature_envelope_id) return HANDOFF_SENT_MESSAGE;
  return null;
}
