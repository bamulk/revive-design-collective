"use client"; // Error boundaries must be Client Components

import { useEffect } from "react";
import { AlertTriangle } from "lucide-react";

/**
 * Shown in place of a team page that failed to load or crashed (a lost
 * connection mid-load, a server hiccup). Plain words and a Try again
 * that re-fetches the page; the nav around it keeps working.
 */
export default function AppError({
  error,
  unstable_retry,
}: {
  error: Error & { digest?: string };
  unstable_retry: () => void;
}) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <div className="max-w-md mx-auto mt-10 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl p-6 space-y-3 text-center">
      <AlertTriangle size={24} className="mx-auto text-amber-600 dark:text-amber-300" aria-hidden />
      <h1 className="text-lg font-semibold">This page didn&rsquo;t load</h1>
      <p className="text-sm text-slate-600 dark:text-slate-400">
        Something went wrong, often a dropped connection. Nothing you saved
        before this is lost.
      </p>
      <button
        type="button"
        onClick={() => unstable_retry()}
        className="inline-flex items-center justify-center bg-brand text-on-brand rounded-lg px-4 py-2.5 text-sm font-medium hover:bg-brand-hover"
      >
        Try again
      </button>
    </div>
  );
}
