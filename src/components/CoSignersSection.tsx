"use client";

import { useState, useTransition } from "react";
import {
  UserPlus,
  Mail,
  Check,
  Loader2,
  Edit3,
} from "lucide-react";
import { updateStageCoSignersAction } from "@/app/(app)/stages/actions";
import type { CoSigner } from "@/lib/co-signers";
import { CO_SIGNERS_HELP, CoSignerRows, useCoSignerRows } from "./CoSignersFields";

/**
 * Admin-only stage-page section for adding / editing / removing the
 * stage's co-signers (e.g. partners on a flip) AFTER the stage was
 * created. Saving updates the stage row; if a signature was already
 * sent and the list changed, the action sends a fresh agreement to the
 * main signer and every co-signer. Invoice + reminder sends going
 * forward CC every co-signer.
 */
export default function CoSignersSection({
  stageId,
  signers,
  hasSignatureEnvelope,
  bare = false,
}: {
  stageId: string;
  signers: CoSigner[];
  /** True if a signature envelope has already been sent for this stage.
   *  Used only to tweak the help-text — the server action does the
   *  actual decision. */
  hasSignatureEnvelope: boolean;
  /** When true, render without the outer card wrapper — for embedding
   *  inside another section (e.g. under the Signature card). */
  bare?: boolean;
}) {
  const [saved, setSaved] = useState<CoSigner[]>(signers);
  const [editing, setEditing] = useState(false);
  const { rows, setRows, reset, json } = useCoSignerRows(signers);
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setToast(null);
    const fd = new FormData();
    fd.set("co_signers", json);
    startTransition(async () => {
      const res = await updateStageCoSignersAction(stageId, fd);
      if (!res.ok) {
        setError(res.error);
        return;
      }
      const next = rows
        .map((r) => ({ name: r.name.trim(), email: r.email.trim().toLowerCase() }))
        .filter((r) => r.name || r.email);
      setSaved(next);
      reset(next);
      setEditing(false);
      if (res.resendError) {
        // Saved, but the earlier agreement is still the one out.
        setError(
          `Co-signers saved, but the new agreement didn't send (${res.resendError}). The earlier agreement is still the live one. Use "Send updated agreement" to retry.`,
        );
        return;
      }
      setToast(
        res.resentSignature
          ? "Saved — a fresh agreement went to every signer."
          : "Saved.",
      );
      // Hide the toast after a few seconds.
      setTimeout(() => setToast(null), 4000);
    });
  }

  return (
    <div
      className={
        bare
          ? "space-y-3"
          : "bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl p-5 space-y-3"
      }
    >
      <div className="flex items-center justify-between gap-3">
        <h2
          className={
            bare
              ? "text-sm font-medium tracking-tight inline-flex items-center gap-2 text-slate-700 dark:text-slate-300"
              : "text-base font-semibold tracking-tight inline-flex items-center gap-2"
          }
        >
          <UserPlus size={bare ? 14 : 16} className="text-slate-500 dark:text-slate-400" />
          Co-signers
        </h2>
        {!editing && (
          <button
            type="button"
            onClick={() => {
              reset(saved);
              setEditing(true);
              setToast(null);
              setError(null);
            }}
            className="inline-flex items-center gap-1 text-xs text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100"
          >
            <Edit3 size={12} /> {saved.length > 0 ? "Edit" : "Add"}
          </button>
        )}
      </div>

      {!editing ? (
        <div className="space-y-2">
          {saved.length > 0 ? (
            <ul className="space-y-1.5">
              {saved.map((s) => (
                <li key={s.email} className="text-sm">
                  <div className="font-medium text-slate-900 dark:text-slate-100">
                    {s.name}
                  </div>
                  <div className="text-slate-600 dark:text-slate-400 inline-flex items-center gap-1.5">
                    <Mail size={12} /> {s.email}
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-slate-600 dark:text-slate-400">
              No co-signers.
            </p>
          )}
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {CO_SIGNERS_HELP}
          </p>
        </div>
      ) : (
        <form onSubmit={onSubmit} className="space-y-2">
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {CO_SIGNERS_HELP}{" "}
            {hasSignatureEnvelope
              ? "Saving sends a fresh agreement to the main signer and every co-signer. Anyone who already signed signs again."
              : "They'll be on this stage's agreement the next time you send it for signature."}
          </p>
          <CoSignerRows
            rows={rows}
            setRows={setRows}
            inputClassName="border border-slate-300 dark:border-slate-700 rounded px-3 py-2 text-sm bg-white dark:bg-slate-900"
          />
          <div className="flex items-center gap-2">
            <button
              type="submit"
              disabled={pending}
              className="inline-flex items-center gap-1.5 bg-brand text-on-brand rounded px-3 py-2 text-sm hover:bg-brand-hover disabled:opacity-50"
            >
              {pending ? (
                <Loader2 size={14} className="animate-spin" />
              ) : (
                <Check size={14} />
              )}
              Save
            </button>
            <button
              type="button"
              disabled={pending}
              onClick={() => {
                reset(saved);
                setEditing(false);
                setError(null);
              }}
              className="text-sm text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {error && (
        <p className="text-xs text-rose-700 bg-rose-50 dark:bg-rose-950/40 dark:text-rose-200 border border-rose-200 dark:border-rose-900/60 rounded p-2">
          {error}
        </p>
      )}
      {toast && (
        <p className="text-xs text-emerald-800 dark:text-emerald-200 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900/60 rounded p-2 inline-flex items-center gap-1.5">
          <Check size={12} /> {toast}
        </p>
      )}
    </div>
  );
}
