// node scripts/test-invoice-number.mjs
// Stage invoice numbers: a number already printed is what every page
// shows, and a new invoice made in a Pacific evening is dated that day.
import assert from "node:assert/strict";
import { loadLib } from "./_load-ts.mjs";

const n = await loadLib("invoice-number");
let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}
const id = "3f2a9c10-1111-2222-3333-444455556666";
// What the dashboard Outstanding list and the client page show (their
// code is unchanged): invoiceNumberFor(id, invoice_generated_at.slice(0, 10)).
const shown = (generatedAt) => n.invoiceNumberFor(id, String(generatedAt).slice(0, 10));

test("an invoice already issued shows the number that was printed", () => {
  // Old code printed invoiceNumberFor(id, new Date().toISOString().slice(0, 10))
  // and stored invoice_generated_at = that same moment; PostgREST returns it in UTC.
  for (const moment of ["2026-12-28T18:00:00.000Z", "2026-12-29T02:30:00.000Z", "2026-07-04T06:59:59.000Z"]) {
    const printed = n.invoiceNumberFor(id, new Date(moment).toISOString().slice(0, 10));
    const stored = moment.replace("Z", "+00:00").replace(".000", "");
    assert.equal(shown(stored), printed);
    // A regenerated PDF (resend) reuses invoice_generated_at: same number + date.
    assert.equal(n.invoiceNumberFor(id, n.stageInvoiceDate(stored)), printed);
  }
});

test("a new invoice made at 6 PM Pacific is dated that Pacific day everywhere", () => {
  const sixPm = new Date("2026-12-29T02:00:00.000Z"); // Dec 28, 6 PM PST
  const g = n.newInvoiceGeneratedAt(sixPm);
  assert.equal(g, "2026-12-28T23:59:59.999Z");
  assert.ok(new Date(g) <= sixPm, "never in the future");
  assert.equal(n.stageInvoiceDate(g), "2026-12-28");
  assert.equal(shown(g.replace("Z", "+00:00")), "INV-261228-3F2A9C");
});

test("a new invoice made in the morning keeps the real time", () => {
  const morning = new Date("2026-07-04T16:00:00.000Z"); // 9 AM PDT
  assert.equal(n.newInvoiceGeneratedAt(morning), morning.toISOString());
  assert.equal(n.stageInvoiceDate(morning.toISOString()), "2026-07-04");
});

test("number format", () => {
  assert.equal(n.invoiceNumberFor(id, "2026-01-05"), "INV-260105-3F2A9C");
});

console.log(`\n${passed} passed`);
