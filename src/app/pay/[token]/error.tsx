"use client"; // Error boundaries must be Client Components

// Shown if the invoice can't be loaded (a brief database hiccup). No
// amount is guessed in that case: better to ask for a retry. The wording
// must hold for someone who has just paid by card too, so it makes no
// claim about whether anything was charged.
export default function PayError({
  unstable_retry,
}: {
  error: Error & { digest?: string };
  unstable_retry: () => void;
}) {
  return (
    <div className="min-h-screen px-4 py-8 sm:py-12">
      <div className="max-w-lg mx-auto bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700/70 shadow-sm p-5 sm:p-7">
        <h1 className="text-3xl font-semibold leading-tight text-slate-900 dark:text-slate-100">
          We couldn&apos;t load this invoice
        </h1>
        <p className="mt-2 text-sm text-slate-700 dark:text-slate-300">
          Please try again in a moment. If you have just paid, your payment is safe and you
          don&apos;t need to pay again.
        </p>
        <button
          type="button"
          onClick={() => unstable_retry()}
          className="mt-5 w-full sm:w-auto inline-flex items-center justify-center rounded-lg bg-brand hover:bg-brand-hover text-on-brand px-4 py-2.5 text-sm font-medium"
        >
          Try again
        </button>
      </div>
    </div>
  );
}
