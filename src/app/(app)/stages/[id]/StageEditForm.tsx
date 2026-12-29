"use client";

import { startTransition, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertCircle } from "lucide-react";
import { useStageEdit } from "./StageEditClient";
import { FormPendingContext } from "@/components/SubmitButton";

/**
 * Edit-form wrapper.
 *
 * On submit it posts the form to /api/stages/[id] (a fetch, not a Server
 * Action, so Next never re-renders the route as part of the submit — no
 * loading screen) and STAYS on the form until the save comes back:
 *   - saved: flip to the read-only view and router.refresh() inside a
 *     transition so it re-syncs with the saved values in the background;
 *   - refused or unreachable: stay in edit mode with everything as typed
 *     and show the server's reason above the buttons' row.
 *
 * Submitted through onSubmit, not a form `action`: React 19 resets an
 * action form's fields when the action ends, even on failure, which
 * would throw away what was typed. (This form is data-no-loader for the
 * RouteLoader overlay.)
 */
export default function StageEditForm({
  stageId,
  className,
  children,
}: {
  stageId: string;
  className?: string;
  children: React.ReactNode;
}) {
  const { exitEdit } = useStageEdit();
  const router = useRouter();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (saving) return;
    const formData = new FormData(e.currentTarget);
    setError(null);
    setSaving(true);
    try {
      const res = await fetch(`/api/stages/${stageId}`, {
        method: "POST",
        body: formData,
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as
          | { error?: string }
          | null;
        setError(
          body?.error
            ? `Not saved: ${body.error}`
            : `Not saved (the server answered ${res.status}). Your changes are still here; try Save again.`,
        );
        return;
      }
      exitEdit();
      // Pull the saved values into the read-only view.
      startTransition(() => router.refresh());
    } catch {
      setError(
        "Not saved: the server couldn't be reached. Your changes are still here; try Save again when you have signal.",
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className={className} data-no-loader onSubmit={onSubmit}>
      <FormPendingContext.Provider value={saving}>
        {children}
      </FormPendingContext.Provider>
      {error && (
        <p
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 px-3 py-2.5 text-sm text-rose-800 dark:text-rose-200"
        >
          <AlertCircle size={16} className="mt-0.5 shrink-0" />
          <span>{error}</span>
        </p>
      )}
    </form>
  );
}
