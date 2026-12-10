"use client";

import { useState } from "react";

/**
 * The fee for each 30-day extension, on the stage form: the standard
 * "Half of the staging amount" (stored as NULL) or a dollar amount the
 * admin enters. Posts `extension_fee_mode` ("half" | "custom") and, in
 * custom mode, `extension_fee`; the server validates both.
 */
export default function ExtensionFeeField({
  defaultFee = null,
  note,
}: {
  /** The stage's set fee; null (or absent) means half of the staging amount. */
  defaultFee?: number | null;
  /** Extra help line under the standard one (e.g. on the edit form). */
  note?: string;
}) {
  const hasFee = defaultFee != null && Number.isFinite(Number(defaultFee));
  const [mode, setMode] = useState<"half" | "custom">(hasFee ? "custom" : "half");
  // Focus the amount only when the admin picks "Enter fee", not when
  // the edit form opens on a stage that already has one.
  const [picked, setPicked] = useState(false);
  // Kept as text so the field can be emptied and retyped freely.
  const [fee, setFee] = useState<string>(
    hasFee ? Number(defaultFee).toFixed(2) : "",
  );

  const chip = (active: boolean) =>
    `px-3 py-2 rounded-lg border text-sm font-medium transition ${
      active
        ? "bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100"
        : "bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-600 hover:bg-slate-50 dark:hover:bg-slate-800"
    }`;

  return (
    <div className="space-y-2">
      <input type="hidden" name="extension_fee_mode" value={mode} />
      <div className="text-sm font-medium text-slate-900 dark:text-slate-100">
        Extension fee (each 30 days)
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => setMode("half")}
          aria-pressed={mode === "half"}
          className={chip(mode === "half")}
        >
          Half of the staging amount
        </button>
        <button
          type="button"
          onClick={() => {
            setMode("custom");
            setPicked(true);
          }}
          aria-pressed={mode === "custom"}
          className={chip(mode === "custom")}
        >
          Enter fee
        </button>
        {mode === "custom" && (
          <span className="inline-flex items-center gap-2">
            <span className="text-sm text-slate-600 dark:text-slate-400">$</span>
            <input
              type="text"
              name="extension_fee"
              inputMode="decimal"
              autoFocus={picked}
              required
              value={fee}
              onChange={(e) =>
                setFee(e.target.value.replace(/[^0-9.]/g, "").slice(0, 10))
              }
              placeholder="750.00"
              aria-label="Extension fee in dollars"
              className="w-28 border border-slate-300 dark:border-slate-600 rounded-lg px-3 py-2 text-base bg-white dark:bg-slate-900 tabular-nums"
            />
          </span>
        )}
      </div>
      <p className="text-xs text-slate-500 dark:text-slate-400">
        Used on the agreement, the extension offer email, and each extension
        invoice.
      </p>
      {note && (
        <p className="text-xs text-slate-500 dark:text-slate-400">{note}</p>
      )}
    </div>
  );
}
