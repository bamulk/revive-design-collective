"use client"; // Error boundaries must be Client Components

/**
 * Catches what the team pages' error screen cannot: an error thrown by
 * a layout itself, such as the team layout failing to load who is
 * signed in (rather than sending a team member to the portal). Same
 * words and Try again as src/app/(app)/error.tsx, without the icon so
 * this boundary, which every page loads, stays small.
 */
export default function RootError({
  unstable_retry,
}: {
  error: Error & { digest?: string };
  unstable_retry: () => void;
}) {
  return (
    <div className="max-w-md mx-auto mt-10 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl p-6 space-y-3 text-center">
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
