// node scripts/test-extension-offer.mjs
// The extension offer window (3 to 10 days, Pacific), the days-left
// wording, the reset-on-new-destage rule, and token validation.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { loadLib } from "./_load-ts.mjs";

const xo = await loadLib("extension-offer");
let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

test("window is destage 3 to 10 days after today, inclusive", () => {
  assert.deepEqual(xo.offerWindow("2026-12-28"), { from: "2026-12-31", to: "2027-01-07" });
  assert.deepEqual(xo.offerWindow("2027-02-25"), { from: "2027-02-28", to: "2027-03-07" });
  assert.deepEqual(xo.offerWindow("2028-02-25"), { from: "2028-02-28", to: "2028-03-06" }, "leap year");
});

test("a missed day is caught the next day; too-late and too-early are not sent", () => {
  const inWindow = (today, destage) => {
    const w = xo.offerWindow(today);
    return destage >= w.from && destage <= w.to;
  };
  const destage = "2027-01-10";
  assert.equal(inWindow("2026-12-31", destage), true, "10 days out");
  assert.equal(inWindow("2027-01-01", destage), true, "the run on the 31st failed: 9 days out still sends");
  assert.equal(inWindow("2027-01-07", destage), true, "3 days out");
  assert.equal(inWindow("2027-01-08", destage), false, "2 days out: too late");
  assert.equal(inWindow("2026-12-30", destage), false, "11 days out: too early");
});

test("days left is the true count, across DST and year ends", () => {
  assert.equal(xo.daysUntil("2026-12-28", "2027-01-07"), 10);
  assert.equal(xo.daysUntil("2027-03-10", "2027-03-17"), 7, "DST starts Mar 14 2027");
  assert.equal(xo.daysUntil("2026-11-01", "2026-11-04"), 3, "DST ends Nov 1 2026");
  assert.equal(xo.daysFromTodayPhrase(10), "10 days from today");
  assert.equal(xo.daysFromTodayPhrase(1), "1 day from today");
  assert.equal(xo.daysFromTodayPhrase(0), "today");
});

test("the sent flag is cleared only when the destage date changes", () => {
  assert.deepEqual(xo.offerResetPatch("2027-01-10", "2027-02-09"), { extension_email_sent_at: null });
  assert.deepEqual(xo.offerResetPatch("2027-01-10", "2027-01-10"), {});
  assert.deepEqual(xo.offerResetPatch(null, null), {});
  assert.deepEqual(xo.offerResetPatch(null, "2027-01-10"), { extension_email_sent_at: null });
  assert.deepEqual(xo.offerResetPatch("2027-01-10", null), { extension_email_sent_at: null });
});

test("real tokens pass validation", () => {
  // Same as newExtensionToken() in src/lib/extension-core.ts.
  for (let i = 0; i < 500; i++) {
    const t = randomBytes(24).toString("base64url");
    assert.equal(t.length, 32);
    assert.equal(xo.isValidExtensionToken(t), true, t);
  }
});

test("anything that could change a PostgREST filter fails validation", () => {
  for (const bad of [
    "",
    "short",
    "abc,extension_token.not.is.null",
    "aaaaaaaaaaaaaaaa,id.neq.0",
    "aaaaaaaaaaaaaaaa)",
    "aaaaaaaaaaaaaaaa.eq.x",
    "aaaaaaaaaaaaaaaa aaaa",
    "aaaaaaaaaaaaaaaa%2C",
    "aaaaaaaaaaaaaaa=",
    null,
    undefined,
    12345678901234567890,
  ]) {
    assert.equal(xo.isValidExtensionToken(bad), false, String(bad));
  }
});

console.log(`\n${passed} passed`);
