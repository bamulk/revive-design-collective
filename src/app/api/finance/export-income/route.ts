import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { fetchIncome } from "@/lib/finance-income-fetch";
import { incomeInYear, sumIncome, type IncomeKind } from "@/lib/finance-income";
import { pacificYMD } from "@/lib/time";

export const dynamic = "force-dynamic";

/**
 * Income register CSV — every payment received in the tax year, one row
 * per transaction (cash basis). This is the transaction-level detail a
 * CPA reconciles against bank deposits and 1099-Ks; the P&L export is
 * the monthly rollup of the same data.
 *
 * `GET /api/finance/export-income?year=2026`
 *
 * Rows come from lib/finance-income.ts (shared with the Finance page
 * and the P&L export): stage payments on the day received (a December
 * deposit and a January balance land in different tax years), stages
 * marked paid with no payment record, paid extension fees, paid arrival
 * fees, and standalone-invoice payments.
 *
 * Columns: Date, Type, Client, Property, Method, Note, Amount.
 * Admins only.
 */
export async function GET(req: NextRequest) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  }
  const { data: profile } = await supabase
    .from("profiles")
    .select("role")
    .eq("id", user.id)
    .maybeSingle();
  if (profile?.role !== "admin") {
    return NextResponse.json({ error: "Admin only" }, { status: 403 });
  }

  const yearParam = Number(req.nextUrl.searchParams.get("year") ?? "");
  const year =
    Number.isInteger(yearParam) && yearParam >= 2000 && yearParam <= 9999
      ? yearParam
      : pacificYMD().year;

  // The shared income rows (lib/finance-income.ts) — the same rows the
  // Finance page and the P&L export total, so all three agree.
  const { rows: allIncome } = await fetchIncome(supabase);
  const TYPE: Record<IncomeKind, string> = {
    stage: "Stage payment",
    extension: "Extension",
    fee: "Arrival fee",
    invoice: "Invoice",
  };
  const entries = incomeInYear(allIncome, year).map((r) => ({
    date: r.date,
    type: TYPE[r.kind],
    client: r.client,
    property: r.property,
    method: r.method,
    note: r.note,
    amount: r.amount,
  }));

  function esc(v: string | number): string {
    const s = String(v);
    if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  }

  // Neutralize spreadsheet formula injection in free-text cells (names,
  // addresses, notes) — the file is opened in Excel by the CPA. Amount
  // stays raw so it sums.
  function neutralize(v: string): string {
    return /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  }

  const rows: (string | number)[][] = [
    ["Date", "Type", "Client", "Property", "Method", "Note", "Amount"],
  ];
  for (const e of entries) {
    rows.push([
      e.date,
      e.type,
      neutralize(e.client),
      neutralize(e.property),
      neutralize(e.method),
      neutralize(e.note),
      e.amount.toFixed(2),
    ]);
  }
  const total = sumIncome(incomeInYear(allIncome, year));
  rows.push([]);
  rows.push([`Total ${year}`, "", "", "", "", "", total.toFixed(2)]);

  const csv = rows.map((r) => r.map(esc).join(",")).join("\n") + "\n";
  const filename = `revive-design-collective-income-${year}.csv`;

  return new NextResponse(csv, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
    },
  });
}
