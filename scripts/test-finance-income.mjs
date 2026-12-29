// node scripts/test-finance-income.mjs
// Income rows (src/lib/finance-income.ts): what was received, on the day
// received, and the Finance page and both CSV exports totalling alike.
import assert from "node:assert/strict";
import { loadLib } from "./_load-ts.mjs";

const fi = await loadLib("finance-income");
let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

const stage = (address, client) => ({ address, clients: { name: client } });
const sources = {
  stagePayments: [
    // A: $2000 stage, $500 deposit in Dec 2025, $1500 balance Jan 2026.
    { id: "p1", stage_id: "A", amount: "500.00", paid_at: "2025-12-30", method: "zelle", note: "Deposit", stages: stage("1 Oak", "Ann") },
    { id: "p2", stage_id: "A", amount: 1500, paid_at: "2026-01-04", method: "check", note: null, stages: [stage("1 Oak", "Ann")] },
    // B: $3000 stage, part paid only.
    { id: "p3", stage_id: "B", amount: 1000, paid_at: "2026-03-10", method: "cash", stages: stage("2 Elm", "Bo") },
  ],
  paidStages: [
    // A is fully paid; its paid_at (trigger, UTC midnight) must NOT add $2000 again.
    { id: "A", amount: 2000, paid_at: "2026-01-04T00:00:00+00:00", payment_method: "check", address: "1 Oak", clients: { name: "Ann" } },
    // L: legacy, marked paid with no ledger rows: counts once at its amount.
    { id: "L", amount: 1800, paid_at: "2026-02-15T00:00:00+00:00", payment_method: "cash", address: "3 Pine", clients: [{ name: "Lee" }] },
    // Z: $0 internal stage marked paid: no income.
    { id: "Z", amount: 0, paid_at: "2026-02-01T00:00:00+00:00", address: "4 Fir", clients: null },
  ],
  extensions: [
    // Marked paid at 8 PM Pacific on Dec 31 2026 = Jan 1 2027 in UTC.
    { id: "x1", stage_id: "A", amount: 1000, paid_at: "2027-01-01T04:00:00+00:00", stages: stage("1 Oak", "Ann") },
    // Noon-UTC convention (manual / mark paid).
    { id: "x2", stage_id: "B", amount: "1500", paid_at: "2026-04-02T12:00:00+00:00", stages: stage("2 Elm", "Bo") },
  ],
  fees: [
    { id: "f1", stage_id: "B", amount: 100, paid_at: "2026-05-01T18:30:00+00:00", status: "paid", invoice_number: "INV-260420-ABCDEF-F1", stages: stage("2 Elm", "Bo") },
    // Sent, not paid: no income.
    { id: "f2", stage_id: "B", amount: 100, paid_at: null, status: "sent", stages: stage("2 Elm", "Bo") },
  ],
  invoicePayments: [
    { id: "i1", invoice_id: "INV1", amount: 250.5, paid_at: "2026-06-30", method: "card", note: null, invoices: { title: "Cleaning", reference: "5 Ash", bill_to_name: "Cy", invoice_number: "C-1" } },
  ],
};
const rows = fi.buildIncomeRows(sources);
const byKey = Object.fromEntries(rows.map((r) => [r.key, r]));

test("part payments count on the day each was received, never the full price", () => {
  assert.equal(byKey["pay:p1"].date, "2025-12-30");
  assert.equal(byKey["pay:p1"].amount, 500);
  assert.equal(byKey["pay:p2"].date, "2026-01-04");
  assert.equal(byKey["pay:p3"].amount, 1000);
  assert.equal(byKey["stage:A"], undefined, "a stage with ledger rows is not counted again");
  assert.equal(byKey["stage:B"], undefined);
});

test("a legacy paid stage with no ledger rows counts once at its amount", () => {
  assert.equal(byKey["stage:L"].amount, 1800);
  assert.equal(byKey["stage:L"].date, "2026-02-15");
  assert.equal(byKey["stage:L"].kind, "stage");
  assert.equal(byKey["stage:L"].client, "Lee");
  assert.equal(byKey["stage:Z"], undefined, "a $0 stage is not income");
  assert.equal(rows.filter((r) => r.key === "stage:L").length, 1);
});

test("paid extensions count on their Pacific day", () => {
  assert.equal(byKey["ext:x1"].date, "2026-12-31");
  assert.equal(byKey["ext:x2"].date, "2026-04-02");
  assert.equal(byKey["ext:x2"].amount, 1500);
});

test("only paid arrival fees count", () => {
  assert.equal(byKey["fee:f1"].amount, 100);
  assert.equal(byKey["fee:f1"].kind, "fee");
  assert.equal(byKey["fee:f1"].date, "2026-05-01");
  assert.equal(byKey["fee:f2"], undefined);
});

test("invoice payments count", () => {
  assert.equal(byKey["inv:i1"].amount, 250.5);
  assert.equal(byKey["inv:i1"].kind, "invoice");
  assert.equal(byKey["inv:i1"].stageId, null);
});

test("year boundary: the December deposit is 2025, the January balance 2026", () => {
  assert.equal(fi.sumIncome(fi.incomeInYear(rows, 2025)), 500);
  // 2026: 1500 + 1000 + 1800 + 1000 (x1, Dec 31 Pacific) + 1500 + 100 + 250.5
  assert.equal(fi.sumIncome(fi.incomeInYear(rows, 2026)), 7150.5);
  assert.equal(fi.sumIncome(fi.incomeInYear(rows, 2027)), 0);
});

test("page totals = P&L export total = income register total", () => {
  for (const year of [2025, 2026]) {
    const inYear = fi.incomeInYear(rows, year);
    // Finance page: YTD tile and the tax package split.
    const pageYtd = fi.sumIncome(inYear);
    const tax = fi.incomeSplit(inYear);
    // Finance page: the 4 quarters and the 12-month chart buckets.
    const byMonth = fi.incomeByMonth(inYear);
    const chart = [...byMonth.values()].reduce((a, b) => a + b, 0);
    // P&L export: sum of every month's three income columns.
    const pl = fi
      .incomeSplitByMonth(rows, year)
      .reduce((sum, m) => sum + m.staging + m.extension + m.other, 0);
    // Income register: one CSV row per income row, totalled.
    const register = fi.sumIncome(inYear);
    assert.equal(Math.round(pl * 100) / 100, pageYtd, `P&L ${year}`);
    assert.equal(Math.round(chart * 100) / 100, pageYtd, `chart ${year}`);
    assert.equal(tax.total, pageYtd, `tax package ${year}`);
    assert.equal(register, pageYtd, `register ${year}`);
  }
  const split2026 = fi.incomeSplit(fi.incomeInYear(rows, 2026));
  assert.deepEqual(
    { staging: split2026.staging, extension: split2026.extension, other: split2026.other, count: split2026.count },
    { staging: 4300, extension: 2500, other: 350.5, count: 7 },
  );
});

test("last 30 days window is inclusive and from the same rows", () => {
  assert.equal(fi.sumIncome(fi.incomeBetween(rows, "2026-12-01", "2026-12-31")), 1000);
  assert.equal(fi.sumIncome(fi.incomeBetween(rows, "2026-01-04", "2026-01-04")), 1500);
});

test("outstanding: balance left after part payments", () => {
  const paid = fi.ledgerTotals(sources.stagePayments);
  assert.equal(paid.get("A"), 2000);
  assert.equal(paid.get("B"), 1000);
  assert.equal(fi.stageBalance(3000, paid.get("B"), null), 2000);
  assert.equal(fi.stageBalance("2000", paid.get("A"), "2026-01-04"), 0);
  assert.equal(fi.stageBalance(2000, 2500, null), 0, "never below zero");
  assert.equal(fi.stageBalance(1200, 0, null), 1200);
});

test("cents add up exactly", () => {
  const many = fi.buildIncomeRows({
    ...{ paidStages: [], extensions: [], fees: [], invoicePayments: [] },
    stagePayments: Array.from({ length: 10 }, (_, i) => ({ id: `c${i}`, stage_id: `S${i}`, amount: 0.1, paid_at: "2026-07-01" })),
  });
  assert.equal(fi.sumIncome(many), 1);
  assert.equal(fi.incomeSplit(many).total, 1);
});

console.log(`\n${passed} passed`);
