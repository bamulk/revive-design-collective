// node scripts/tests/email-match.test.mjs
import assert from "node:assert/strict";
import { loadTs } from "./load-ts.mjs";

const m = await loadTs("src/lib/email-match.ts");

// Escaping: \ % _ each get a backslash; everything else is untouched.
assert.equal(m.escapeLikePattern("a_b@x.com"), "a\\_b@x.com");
assert.equal(m.escapeLikePattern("100%@x.com"), "100\\%@x.com");
assert.equal(m.escapeLikePattern("a\\b@x.com"), "a\\\\b@x.com");
assert.equal(m.escapeLikePattern("plain.name+tag@x.com"), "plain.name+tag@x.com");
assert.equal(m.emailIlikePattern("  A_B@X.com "), "a\\_b@x.com");
assert.equal(m.emailIlikePattern(null), "");

// The escaped pattern, read as SQL LIKE, matches only the address itself.
function likeToRegExp(pattern) {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\") re += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    else if (c === "%") re += ".*";
    else if (c === "_") re += ".";
    else re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, "i");
}
const pat = likeToRegExp(m.emailIlikePattern("a_b@x.com"));
assert.ok(pat.test("a_b@x.com"));
assert.ok(pat.test("A_B@X.COM"));
assert.ok(!pat.test("axb@x.com"), "underscore must not match any character");
assert.ok(likeToRegExp("a_b@x.com").test("axb@x.com"), "sanity: unescaped does");
assert.ok(!likeToRegExp(m.emailIlikePattern("%@x.com")).test("anyone@x.com"));

// Exact re-check.
assert.ok(m.sameEmail("Ann@X.com", " ann@x.com "));
assert.ok(!m.sameEmail("axb@x.com", "a_b@x.com"));
assert.ok(!m.sameEmail("", ""));
assert.ok(!m.sameEmail(null, undefined));

console.log("email-match: all checks passed");
