// node scripts/test-boa-import-ids.mjs
// BoA CSV import ids: a repeated identical charge in one file is kept,
// and ids of rows imported before the fix don't change.
import assert from "node:assert/strict";
import { loadLib } from "./_load-ts.mjs";

const ids = await loadLib("boa-import-ids");
let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

const coffee = { date: "2026-03-02", amount: 4.75, description: "STARBUCKS #123 ELK GROVE CA" };
const gas = { date: "2026-03-02", amount: 63.69, description: "SHELL OIL 574" };

test("the first row keeps the id it always had", () => {
  const [first] = ids.importExternalIds([coffee]);
  assert.equal(first, ids.syntheticExternalId(coffee.date, coffee.amount, coffee.description));
  assert.match(first, /^boa:[0-9a-f]{16}$/);
});

test("2nd and 3rd identical rows get an occurrence suffix", () => {
  const out = ids.importExternalIds([coffee, gas, { ...coffee }, { ...coffee }]);
  const base = ids.syntheticExternalId(coffee.date, coffee.amount, coffee.description);
  assert.deepEqual(out, [base, ids.syntheticExternalId(gas.date, gas.amount, gas.description), `${base}#2`, `${base}#3`]);
  assert.equal(new Set(out).size, 4, "all distinct, so none is dropped as a duplicate");
});

test("re-importing the same file gives the same ids (no duplicates)", () => {
  const file = [coffee, gas, coffee];
  assert.deepEqual(ids.importExternalIds(file), ids.importExternalIds(file));
});

test("an old file imported before the fix creates no duplicates", () => {
  // Before: every row got the plain id, and the repeat was dropped.
  const before = new Set([coffee, gas].map((r) => ids.syntheticExternalId(r.date, r.amount, r.description)));
  const now = ids.importExternalIds([coffee, gas, coffee]);
  // Only the repeat is new; the rows already on file keep their ids.
  assert.deepEqual(now.filter((id) => !before.has(id)).length, 1);
});

test("description spacing / case changes don't matter, amount and date do", () => {
  const a = ids.importExternalIds([coffee, { ...coffee, description: "starbucks  #123 elk grove ca " }]);
  assert.equal(a[1], `${a[0]}#2`);
  const b = ids.importExternalIds([coffee, { ...coffee, amount: 4.76 }, { ...coffee, date: "2026-03-03" }]);
  assert.equal(new Set(b).size, 3);
  assert.ok(!b[1].includes("#") && !b[2].includes("#"));
});

test("bank reference numbers are used as is, and repeats suffixed too", () => {
  const out = ids.importExternalIds([{ ...gas, externalId: "REF1" }, { ...gas, externalId: "REF2" }, { ...gas, externalId: "REF1" }]);
  assert.deepEqual(out, ["REF1", "REF2", "REF1#2"]);
});

console.log(`\n${passed} passed`);
