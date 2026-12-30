"use client";

import { useState } from "react";
import { Plus, X } from "lucide-react";
import { MAX_CO_SIGNERS, type CoSigner } from "@/lib/co-signers";

/**
 * Co-signers on a new stage or estimate (and the estimate edit form):
 * rows of name + email, "Add co-signer" up to 5. Posts ONE hidden field,
 * `co_signers`, as a JSON list of { name, email }; the server action
 * checks it with parseCoSignersInput. An empty list means no
 * co-signers.
 *
 * Each co-signer is added to the contract envelope (everyone signs and
 * initials) and CC'd on every estimate / invoice / reminder email.
 */
type Row = CoSigner & { key: number };

let nextKey = 1;
const newRow = (s?: CoSigner): Row => ({
  key: nextKey++,
  name: s?.name ?? "",
  email: s?.email ?? "",
});

export const CO_SIGNERS_HELP =
  "Each co-signer signs and initials the agreement and is CC'd on invoices and payment reminders. Use this when partners share a property.";

export function CoSignerRows({
  rows,
  setRows,
  inputClassName,
}: {
  rows: Row[];
  setRows: (rows: Row[]) => void;
  inputClassName: string;
}) {
  const update = (key: number, patch: Partial<CoSigner>) =>
    setRows(rows.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  return (
    <div className="space-y-2">
      {rows.map((r, i) => (
        <div key={r.key} className="flex items-start gap-2">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 flex-1">
            <input
              aria-label={`Co-signer ${i + 1} name`}
              required
              value={r.name}
              onChange={(e) => update(r.key, { name: e.target.value })}
              placeholder="Full name"
              className={inputClassName}
            />
            <input
              aria-label={`Co-signer ${i + 1} email`}
              type="email"
              required
              value={r.email}
              onChange={(e) => update(r.key, { email: e.target.value })}
              placeholder="name@example.com"
              className={inputClassName}
            />
          </div>
          <button
            type="button"
            onClick={() => setRows(rows.filter((x) => x.key !== r.key))}
            aria-label={`Remove co-signer ${i + 1}`}
            className="mt-1.5 p-1.5 rounded text-slate-500 dark:text-slate-400 hover:text-rose-700 dark:hover:text-rose-300 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <X size={16} />
          </button>
        </div>
      ))}
      {rows.length < MAX_CO_SIGNERS && (
        <button
          type="button"
          onClick={() => setRows([...rows, newRow()])}
          className="inline-flex items-center gap-1 text-sm text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100"
        >
          <Plus size={14} /> Add co-signer
        </button>
      )}
    </div>
  );
}

export function useCoSignerRows(defaultSigners: CoSigner[] = []) {
  const [rows, setRows] = useState<Row[]>(() =>
    defaultSigners.slice(0, MAX_CO_SIGNERS).map((s) => newRow(s)),
  );
  const reset = (signers: CoSigner[]) =>
    setRows(signers.slice(0, MAX_CO_SIGNERS).map((s) => newRow(s)));
  const json = JSON.stringify(
    rows.map((r) => ({ name: r.name.trim(), email: r.email.trim() })),
  );
  return { rows, setRows, reset, json };
}

export default function CoSignersFields({
  defaultSigners = [],
}: {
  defaultSigners?: CoSigner[];
}) {
  const { rows, setRows, json } = useCoSignerRows(defaultSigners);
  return (
    <div className="space-y-2">
      <div className="text-sm">
        Co-signers
        <span className="block text-xs text-slate-500 dark:text-slate-400">
          {CO_SIGNERS_HELP}
        </span>
      </div>
      <input type="hidden" name="co_signers" value={json} />
      <CoSignerRows
        rows={rows}
        setRows={setRows}
        inputClassName="border rounded px-3 py-2.5 text-base"
      />
    </div>
  );
}
