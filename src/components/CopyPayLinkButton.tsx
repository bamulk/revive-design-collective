"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Link2 } from "lucide-react";

/**
 * "Copy payment link": copies an invoice's pay page link, to text or
 * email to a client by hand. Admin pages only: the link shows what is
 * owed, so it is never sent to anyone else's browser.
 */
export default function CopyPayLinkButton({
  url,
  className = "",
}: {
  url: string;
  className?: string;
}) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  async function copy() {
    let ok = false;
    try {
      await navigator.clipboard.writeText(url);
      ok = true;
    } catch {
      // No clipboard access: the link is shown instead.
    }
    setState(ok ? "copied" : "failed");
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState("idle"), ok ? 2000 : 8000);
  }

  return (
    <span className={`inline-flex max-w-full flex-wrap items-center gap-2 ${className}`}>
      <button
        type="button"
        onClick={copy}
        className="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 underline-offset-2 hover:underline"
      >
        {state === "copied" ? (
          <Check size={12} aria-hidden="true" className="text-emerald-700 dark:text-emerald-400" />
        ) : (
          <Link2 size={12} aria-hidden="true" />
        )}
        {state === "copied" ? "Link copied" : "Copy payment link"}
      </button>
      {state === "failed" && (
        <span role="status" className="text-xs text-slate-600 dark:text-slate-400 break-all select-all">
          {url}
        </span>
      )}
    </span>
  );
}
