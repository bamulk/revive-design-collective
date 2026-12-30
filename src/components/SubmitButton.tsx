"use client";

import { createContext, useContext } from "react";
import { useFormStatus } from "react-dom";
import { Loader2 } from "lucide-react";

/**
 * Pending flag for forms that submit through onSubmit instead of a form
 * `action` (React 19 resets a form's typed values after every action,
 * even one that failed, so forms that must keep them on an error submit
 * by hand). Such a form wraps its children in this provider so the
 * button still shows its pending state.
 */
export const FormPendingContext = createContext(false);

/**
 * Submit button with built-in pending state. Reads the parent
 * <form action={...}> status via React's useFormStatus hook, so the
 * button automatically disables itself + swaps to a spinner +
 * "pending label" once the form is submitting. No state plumbing needed
 * — drop it inside any server-action form.
 */
export default function SubmitButton({
  children,
  pendingLabel,
  className = "bg-brand hover:bg-brand-hover text-on-brand rounded-lg px-4 py-2.5 w-full sm:w-auto disabled:opacity-70 disabled:cursor-not-allowed inline-flex items-center justify-center gap-2",
}: {
  children: React.ReactNode;
  /** Text shown next to the spinner while the form is submitting. */
  pendingLabel?: string;
  className?: string;
}) {
  const status = useFormStatus();
  const manualPending = useContext(FormPendingContext);
  const pending = status.pending || manualPending;
  return (
    <button type="submit" disabled={pending} className={className}>
      {pending ? (
        <>
          <Loader2 size={14} className="animate-spin" />
          {pendingLabel ?? "Working…"}
        </>
      ) : (
        children
      )}
    </button>
  );
}
