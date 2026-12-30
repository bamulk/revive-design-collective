"use client";

import { useState, useTransition } from "react";
import { RefreshCw, Copy, Check, Loader2, ArrowRightLeft } from "lucide-react";
import { resendHandoffEmailAction } from "@/app/(app)/stages/actions";

/**
 * Stage-detail Handoff card. An agent who doesn't want responsibility for
 * a stage can pass it to the seller via a public link. This shows whether
 * that happened, and lets staff resend or copy the link on request.
 */
export default function HandoffSection({
  stageId,
  agentName,
  agentEmail,
  handoffToken,
  sellerName,
  sellerEmail,
  completedAt,
  agreementSent = false,
  choiceEmailFailed = false,
}: {
  stageId: string;
  agentName: string | null;
  /** The client-of-record's email — shown beside the name so a
   *  name/email mismatch on the client record is obvious at a glance. */
  agentEmail?: string | null;
  handoffToken: string | null;
  sellerName: string | null;
  sellerEmail: string | null;
  completedAt: string | null;
  /** An agreement is out (or signed) for this stage. */
  agreementSent?: boolean;
  /** The stage was just created and the choice email to the agent did not go out. */
  choiceEmailFailed?: boolean;
}) {
  const [pending, startTransition] = useTransition();
  const [msg, setMsg] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const decided = !!completedAt;
  const handedOff = !!(sellerEmail && completedAt);

  // The choice was made, but the agreement it should have sent is not out
  // (the send failed, or signing is not set up). Admins were notified.
  const notSentNote = decided && !agreementSent && (
    <p className="text-xs font-medium text-rose-700 dark:text-rose-300">
      The agreement has not been sent. Send it from the Signature card below.
    </p>
  );

  function resend() {
    setMsg(null);
    startTransition(async () => {
      const r = await resendHandoffEmailAction(stageId);
      setMsg(r.ok ? "Choice email sent to the agent." : r.error || "Failed.");
    });
  }

  function copyLink() {
    if (!handoffToken) return;
    const url = `${window.location.origin}/handoff/${handoffToken}`;
    navigator.clipboard?.writeText(url).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      },
      () => setMsg("Couldn't copy — copy it manually."),
    );
  }

  return (
    <section className="bg-white dark:bg-slate-900 border rounded-xl p-5 space-y-3">
      <div className="flex items-center gap-2">
        <ArrowRightLeft size={15} className="text-slate-500 dark:text-slate-400" />
        <h2 className="font-medium">Signer</h2>
      </div>

      {decided && !handedOff ? (
        <div className="text-sm text-slate-700 dark:text-slate-300 space-y-1">
          <p className="font-medium text-slate-900 dark:text-slate-100">
            {agentName ?? "The agent"} is signing
          </p>
          <p className="break-all">
            {agentEmail ? (
              <span className="text-slate-600 dark:text-slate-400">&lt;{agentEmail}&gt;</span>
            ) : (
              <span className="text-rose-700 dark:text-rose-300">No email on file for this client.</span>
            )}
          </p>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            They kept it — the agreement and invoice go to this address.
          </p>
          {notSentNote}
        </div>
      ) : handedOff ? (
        <div className="text-sm text-slate-700 dark:text-slate-300 space-y-1">
          <p>
            {agentName ?? "The agent"} passed this stage to the seller:
          </p>
          <p className="font-medium text-slate-900 dark:text-slate-100">
            {sellerName}{" "}
            <span className="font-normal text-slate-500 dark:text-slate-400">
              &lt;{sellerEmail}&gt;
            </span>
          </p>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            The agreement and invoice go to the seller.
          </p>
          {notSentNote}
        </div>
      ) : agreementSent ? (
        <p className="text-sm text-slate-700 dark:text-slate-300">
          The agreement went out from here before {agentName ?? "the agent"}{" "}
          chose who signs, so their choice link is closed.
        </p>
      ) : (
        <div className="space-y-3">
          <p className="text-sm text-slate-700 dark:text-slate-300">
            Waiting on {agentName ?? "the agent"}
            {agentEmail ? (
              <span className="text-slate-500 dark:text-slate-400 break-all"> &lt;{agentEmail}&gt;</span>
            ) : null}{" "}
            to choose who signs — them or their seller.{" "}
            <strong>No agreement has been sent yet.</strong>
          </p>
          {choiceEmailFailed && (
            <p className="text-xs font-medium text-rose-700 dark:text-rose-300">
              The choice email to the agent did not go out
              {agentEmail ? "" : " (no email on file)"}. Resend it, or copy
              the link and send it yourself.
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={resend}
              disabled={pending}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-sm hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-60"
            >
              {pending ? (
                <Loader2 size={14} className="animate-spin" />
              ) : (
                <RefreshCw size={14} />
              )}
              Resend choice email
            </button>
            {handoffToken && (
              <button
                type="button"
                onClick={copyLink}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-sm hover:bg-slate-50 dark:hover:bg-slate-800"
              >
                {copied ? <Check size={14} /> : <Copy size={14} />}
                {copied ? "Copied" : "Copy choice link"}
              </button>
            )}
          </div>
        </div>
      )}

      {msg && (
        <p className="text-xs text-slate-500 dark:text-slate-400">{msg}</p>
      )}
    </section>
  );
}
