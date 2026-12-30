"use client";

import { useState, useTransition } from "react";
import { Loader2 } from "lucide-react";
import { clockInAction, clockOutAction } from "./actions";

/**
 * Clock in / Clock out. A failed request (no signal, or the server said
 * no) leaves the clock as it was and says so in a short line, instead of
 * throwing the page into the error screen.
 */
export default function ClockButton({ clockedIn }: { clockedIn: boolean }) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  function tap() {
    setError(null);
    startTransition(async () => {
      try {
        const res = clockedIn ? await clockOutAction() : await clockInAction();
        if (!res.ok) setError(res.error);
      } catch {
        setError(
          clockedIn
            ? "Couldn't clock out: no connection. Try again."
            : "Couldn't clock in: no connection. Try again.",
        );
      }
    });
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <button
        type="button"
        onClick={tap}
        disabled={pending}
        className={`inline-flex items-center gap-2 rounded-lg px-5 py-2.5 font-medium disabled:opacity-70 ${
          clockedIn ? "bg-brand text-on-brand hover:bg-brand-hover" : "bg-emerald-600 text-white hover:bg-emerald-700"
        }`}
      >
        {pending && <Loader2 size={14} className="animate-spin" />}
        {clockedIn ? "Clock out" : "Clock in"}
      </button>
      {error && (
        <p role="alert" className="text-xs text-rose-700 dark:text-rose-300 text-right max-w-xs">
          {error}
        </p>
      )}
    </div>
  );
}
