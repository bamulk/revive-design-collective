"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { requireAdmin } from "@/lib/require-admin";
import { fetchAllRows } from "@/lib/fetch-all";
import { parseBankOfAmericaCsv } from "@/lib/boa-csv";
import { categorizeExpense } from "@/lib/expense-categorize";
import { importExternalIds } from "@/lib/boa-import-ids";

export type ImportResult =
  | {
      ok: true;
      inserted: number;
      duplicates: number;
      creditsSkipped: number;
      unparseableSkipped: number;
    }
  | { ok: false; error: string };

/**
 * Parses a Bank of America CSV string, dedupes on external_id, and
 * inserts new expenses. Returns counts so the UI can show "Imported N,
 * skipped M (already on file)" etc.
 */
export async function importBoaCsvAction(
  csv: string
): Promise<ImportResult> {
  // Outside the try so the redirect isn't swallowed as an error.
  await requireAdmin();
  try {
    if (!csv || csv.length < 10) throw new Error("Paste the BoA CSV first");
    const supabase = await createClient();
    const parsed = parseBankOfAmericaCsv(csv);

    if (parsed.rows.length === 0) {
      return {
        ok: true,
        inserted: 0,
        duplicates: 0,
        creditsSkipped: parsed.skipped.credits,
        unparseableSkipped: parsed.skipped.unparseable,
      };
    }

    // One id per row; a repeat of an identical charge in this file gets
    // an occurrence suffix so it is kept (see lib/boa-import-ids.ts).
    const externalIds = importExternalIds(parsed.rows);

    const payload = parsed.rows.map((r, i) => ({
      date: r.date,
      amount: r.amount,
      description: r.description,
      // Auto-tag by vendor rules so the dashboard breakdown works
      // without manual review. See lib/expense-categorize.ts.
      category: categorizeExpense(r.description),
      source: "boa_csv",
      // BoA's Reference Number, else a stable synthetic id — that way
      // re-pasting the same activity is a no-op instead of duplicating
      // every row.
      external_id: externalIds[i],
    }));

    // Use upsert on external_id (when present) so re-imports don't dupe.
    // Count server-side instead of measuring the returned rows — the
    // representation is subject to the same 1000-row cap as selects, so
    // a big paste would under-report inserts.
    const { count: insertedCount, error } = await supabase
      .from("expenses")
      .upsert(payload, {
        onConflict: "external_id",
        ignoreDuplicates: true,
        count: "exact",
      });
    if (error) throw new Error(error.message);

    const inserted = insertedCount ?? 0;
    const duplicates = parsed.rows.length - inserted;
    revalidatePath("/finance");
    return {
      ok: true,
      inserted,
      duplicates: Math.max(0, duplicates),
      creditsSkipped: parsed.skipped.credits,
      unparseableSkipped: parsed.skipped.unparseable,
    };
  } catch (e: any) {
    return { ok: false, error: e?.message || "Import failed" };
  }
}

export type DeleteResult = { ok: true } | { ok: false; error: string };

export async function deleteExpenseAction(id: string): Promise<DeleteResult> {
  await requireAdmin();
  try {
    const supabase = await createClient();
    const { error } = await supabase.from("expenses").delete().eq("id", id);
    if (error) throw new Error(error.message);
    revalidatePath("/finance");
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message || "Delete failed" };
  }
}

export async function createExpenseAction(formData: FormData) {
  await requireAdmin();
  const supabase = await createClient();
  const date = String(formData.get("date") || "").trim();
  const amountRaw = String(formData.get("amount") || "").trim();
  const description = String(formData.get("description") || "").trim();
  const category = String(formData.get("category") || "").trim() || null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Pick a valid date");
  const amount = Math.abs(Number(amountRaw));
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error("Amount must be a positive number");
  }
  if (!description) throw new Error("Description is required");

  const { error } = await supabase.from("expenses").insert({
    date,
    amount,
    description,
    // Honor an explicit category typed into the form; otherwise let the
    // rules tag it for us.
    category: category || categorizeExpense(description),
    source: "manual",
  });
  if (error) throw new Error(error.message);
  revalidatePath("/finance");
}

export type RecategorizeResult =
  | { ok: true; updated: number; total: number }
  | { ok: false; error: string };

/**
 * Runs the categorization rules over the expenses that have NO category
 * yet (null, blank, or "Uncategorized"). A category already on a row,
 * whether set by hand or by an earlier pass, is never overwritten.
 * `total` is the number of uncategorized rows checked.
 */
export async function recategorizeAllExpensesAction(): Promise<RecategorizeResult> {
  await requireAdmin();
  try {
    const supabase = await createClient();
    // Expenses crossed 1000 rows in mid-2026 — an unbounded select here
    // silently skipped everything past the cap, so page through.
    const rows = await fetchAllRows<{
      id: string;
      description: string;
      category: string | null;
    }>((from, to) =>
      supabase
        .from("expenses")
        .select("id, description, category")
        .order("id")
        .range(from, to),
    );

    const uncategorized = (rows ?? []).filter((r) => {
      const c = (r.category ?? "").trim();
      return c === "" || c.toLowerCase() === "uncategorized";
    });

    let updated = 0;
    for (const r of uncategorized) {
      const next = categorizeExpense(r.description);
      if (r.category === next) continue;
      const { error } = await supabase
        .from("expenses")
        .update({ category: next })
        .eq("id", r.id);
      if (error) throw new Error(error.message);
      updated += 1;
    }

    revalidatePath("/finance");
    return { ok: true, updated, total: uncategorized.length };
  } catch (e: any) {
    return { ok: false, error: e?.message || "Recategorize failed" };
  }
}
