// Tests src/lib/signature-status.ts and src/lib/handoff-guard.ts: the
// Signature badge's words, how a webhook event that does not sign the
// agreement changes signature_status, which events alert the admins, and
// when the agent's handoff link refuses to send.
//
//   node scripts/test-signature-status.mjs
//
// Nothing is called: no SignatureAPI, no database.

import { loadTs } from "./ts-load.mjs";

const status = await loadTs("src/lib/signature-status.ts");
const guard = await loadTs("src/lib/handoff-guard.ts");

let failed = 0;
function check(name, got, expected) {
  const ok = JSON.stringify(got) === JSON.stringify(expected);
  console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${JSON.stringify(got)}${ok ? "" : ` (expected ${JSON.stringify(expected)})`}`);
  if (!ok) failed++;
}

// --- The badge -----------------------------------------------------------
const label = (s) => status.signatureBadge(s).label;
check("badge: recipient.rejected", label("recipient.rejected"), "Declined");
check("badge: declined", label("declined"), "Declined");
check("badge: recipient.hard_bounced", label("recipient.hard_bounced"), "Not delivered");
check("badge: bounced", label("bounced"), "Not delivered");
check("badge: signed", label("signed"), "Signed");
check("badge: completed", label("completed"), "Signed");
check("badge: partial", label("partial"), "Partly signed");
check("badge: recipient.completed (older rows)", label("recipient.completed"), "Partly signed");
check("badge: recipient.viewed", label("recipient.viewed"), "Viewed");
check("badge: in_progress", label("in_progress"), "Sent");
check("badge: recipient.sent", label("recipient.sent"), "Sent");
check("badge: envelope.failed", label("envelope.failed"), "Delivery failed");
check("badge: canceled", label("canceled"), "Cancelled");
check("badge tone: rejected is a problem", status.signatureBadge("recipient.rejected").tone, "problem");
check("badge tone: bounced is a problem", status.signatureBadge("recipient.hard_bounced").tone, "problem");

// --- Webhook events that do not sign the agreement -----------------------
const next = (current, event, signals = [event]) =>
  status.nextUnsignedStatus(current, event, signals);
for (const routine of ["recipient.sent", "recipient.viewed", "recipient.accessed", "recipient.delivered", "envelope.started"]) {
  check(`${routine} keeps a bounce`, next("recipient.hard_bounced", routine), null);
  check(`${routine} keeps a rejection`, next("recipient.rejected", routine), null);
  check(`${routine} keeps partial`, next("partial", routine), null);
}
check("recipient.viewed after sent is written", next("in_progress", "recipient.viewed"), "recipient.viewed");
check("recipient.delivered on a fresh send is written", next("sent", "recipient.delivered"), "recipient.delivered");
check("a bounce replaces sent", next("sent", "recipient.hard_bounced"), "recipient.hard_bounced");
check("a rejection replaces viewed", next("recipient.viewed", "recipient.rejected"), "recipient.rejected");
check("a rejection replaces partial", next("partial", "recipient.rejected"), "recipient.rejected");
check("a rejection replaces a bounce", next("recipient.hard_bounced", "recipient.rejected"), "recipient.rejected");
check("one signer completing replaces a bounce (a completion)", next("recipient.hard_bounced", "recipient.completed"), "partial");
check("a partner signing after another declined keeps Declined", next("recipient.rejected", "recipient.completed"), null);
check("a partner signing after a decline (older word) keeps it", next("declined", "recipient.completed"), null);
check("an event that reads as signed changes nothing", next("sent", "recipient.signed"), null);
check("no event name at all", next(null, ""), "updated");

// --- Admin alerts ---------------------------------------------------------
check("alert: recipient.rejected", status.signatureAlertKind("recipient.rejected"), "declined");
check("alert: recipient.hard_bounced", status.signatureAlertKind("recipient.hard_bounced"), "bounced");
check("alert: recipient.viewed", status.signatureAlertKind("recipient.viewed"), null);
check("alert: envelope.failed", status.signatureAlertKind("envelope.failed"), null);

// --- Signed, by any route -------------------------------------------------
check("stageIsSigned: completed_at set", status.stageIsSigned({ signature_completed_at: "2026-12-01T00:00:00Z", signature_status: "sent" }), true);
check("stageIsSigned: status signed", status.stageIsSigned({ signature_status: "signed" }), true);
check("stageIsSigned: partial is not", status.stageIsSigned({ signature_status: "partial" }), false);
check("stageIsSigned: bounced is not", status.stageIsSigned({ signature_status: "recipient.hard_bounced" }), false);

// --- The handoff link -----------------------------------------------------
check("handoff: nothing sent yet sends", guard.handoffRefusal({}), null);
check(
  "handoff: agreement out refuses",
  guard.handoffRefusal({ signature_envelope_id: "env-1", signature_status: "in_progress" }),
  guard.HANDOFF_SENT_MESSAGE,
);
check(
  "handoff: bounced agreement still refuses (staff fix it)",
  guard.handoffRefusal({ signature_envelope_id: "env-1", signature_status: "recipient.hard_bounced" }),
  guard.HANDOFF_SENT_MESSAGE,
);
check(
  "handoff: signed refuses",
  guard.handoffRefusal({ signature_envelope_id: "env-1", signature_status: "signed", signature_completed_at: "2026-12-01T00:00:00Z" }),
  guard.HANDOFF_SIGNED_MESSAGE,
);
check(
  "handoff: marked signed without an envelope refuses",
  guard.handoffRefusal({ signature_completed_at: "2026-12-01T00:00:00Z" }),
  guard.HANDOFF_SIGNED_MESSAGE,
);
check(
  "handoff: attached signed PDF refuses",
  guard.handoffRefusal({ signed_pdf_url: "https://example.test/signed/x.pdf" }),
  guard.HANDOFF_SIGNED_MESSAGE,
);

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
