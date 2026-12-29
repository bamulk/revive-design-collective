// Runs src/lib/signature-send-core.ts (sendSignatureFromStage) end to end
// with SignatureAPI (fetch) and Supabase stubbed:
//   - success: the new envelope is saved, THEN the old one is cancelled
//   - the save fails: the new envelope is cancelled, the old one untouched
//   - cancelling the old one fails: the send still succeeds
//   - a signed stage without replaceSigned is refused, nothing is sent
//   - a signed stage with replaceSigned is replaced
//
//   node scripts/test-signature-send.mjs
//
// The contract PDF is really generated (pdf-lib); nothing leaves the machine.

import { loadTs } from "./ts-load.mjs";

process.env.SIGNATURE_API_KEY = "test-key-not-real";

const core = await loadTs("src/lib/signature-send-core.ts", {
  stubs: {
    // contract-template's DB reader; send-core only uses its defaults.
    "@/lib/supabase/server": "export async function createClient() { throw new Error('not in tests'); }",
  },
});

const NEW_ID = "11111111-1111-4111-8111-111111111111";
const OLD_ID = "22222222-2222-4222-8222-222222222222";

function baseStage(extra = {}) {
  return {
    id: "stage-1",
    address: "1 Test St",
    amount: 1500,
    stage_date: "2027-01-10",
    destage_date: "2027-03-11",
    stage_length_days: 60,
    package_key: null,
    add_ons: [],
    discount: 0,
    travel_fee: 0,
    line_items: [],
    extension_fee: null,
    staged_rooms: null,
    agent_note: null,
    co_signers: [],
    secondary_recipient_name: null,
    secondary_recipient_email: null,
    homeowner_name: null,
    homeowner_email: null,
    signature_envelope_id: OLD_ID,
    signature_status: "in_progress",
    signature_completed_at: null,
    client: { id: "c1", name: "Pat Agent", email: "pat@example.test", address: null },
    ...extra,
  };
}

/** A Supabase client that answers send-core's few calls. `seq` records
 *  the order of saves and SignatureAPI calls. */
function fakeSupabase(stage, seq, { saveError = null } = {}) {
  const saves = [];
  function from(table) {
    const st = { op: "select", payload: null };
    const result = () => {
      if (table === "stages" && st.op === "select") return { data: stage, error: null };
      if (table === "stages" && st.op === "update") {
        seq.push("save");
        saves.push(st.payload);
        return saveError ? { data: null, error: { message: saveError } } : { data: null, error: null };
      }
      return { data: null, error: null }; // contract_template: use the default
    };
    const b = {
      select: () => b,
      update: (p) => {
        st.op = "update";
        st.payload = p;
        return b;
      },
      eq: () => b,
      single: async () => result(),
      maybeSingle: async () => result(),
      then: (ok, bad) => Promise.resolve(result()).then(ok, bad),
    };
    return b;
  }
  return {
    from,
    saves,
    storage: {
      from: () => ({
        upload: async () => ({ data: {}, error: null }),
        getPublicUrl: (p) => ({ data: { publicUrl: `https://storage.test/${p}` } }),
      }),
    },
  };
}

/** fetch stub for SignatureAPI. cancelStatus: what POST .../cancel answers. */
function fakeFetch(seq, { cancelStatus = 200, cancelThrows = false } = {}) {
  return async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || "GET").toUpperCase();
    if (method === "POST" && u.endsWith("/v1/envelopes")) {
      seq.push("create");
      return new Response(JSON.stringify({ id: NEW_ID, status: "processing" }), { status: 201 });
    }
    const m = u.match(/\/v1\/envelopes\/([^/]+)\/cancel$/);
    if (method === "POST" && m) {
      seq.push(`cancel:${m[1] === NEW_ID ? "new" : m[1] === OLD_ID ? "old" : m[1]}`);
      if (cancelThrows) throw new TypeError("fetch failed");
      return new Response(cancelStatus === 200 ? JSON.stringify({ status: "canceled" }) : "{}", {
        status: cancelStatus,
      });
    }
    throw new Error(`unexpected fetch ${method} ${u}`);
  };
}

let failed = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
  if (!ok) failed++;
}

// Quiet the expected console.error / warn lines from the failure cases.
const quiet = { error: console.error, warn: console.warn, log: console.log };
async function run(stage, { saveError, cancelStatus, cancelThrows, opts } = {}) {
  const seq = [];
  const sb = fakeSupabase(stage, seq, { saveError });
  globalThis.fetch = fakeFetch(seq, { cancelStatus, cancelThrows });
  let error = null;
  console.error = console.warn = () => {};
  console.log = () => {};
  try {
    await core.sendSignatureFromStage(sb, stage.id, opts);
  } catch (e) {
    error = e;
  } finally {
    Object.assign(console, quiet);
  }
  return { seq, saves: sb.saves, error };
}

{
  const r = await run(baseStage());
  check("success: no error", !r.error, r.error?.message);
  check(
    "success: create, save, then cancel the old envelope",
    JSON.stringify(r.seq) === JSON.stringify(["create", "save", "cancel:old"]),
    JSON.stringify(r.seq),
  );
  check("success: the stage points at the new envelope", r.saves[0]?.signature_envelope_id === NEW_ID);
}

{
  const r = await run(baseStage(), { saveError: "connection reset" });
  check("save fails: the send fails", !!r.error, r.error?.message);
  check(
    "save fails: the new envelope is cancelled, the old one untouched",
    JSON.stringify(r.seq) === JSON.stringify(["create", "save", "cancel:new"]),
    JSON.stringify(r.seq),
  );
  check("save fails: says it was withdrawn", /withdrawn/.test(r.error?.message || ""), r.error?.message);
}

{
  const r = await run(baseStage(), { saveError: "connection reset", cancelStatus: 500 });
  check(
    "save fails and the withdrawal fails: tells staff to warn the signer",
    /could not be withdrawn/.test(r.error?.message || ""),
    r.error?.message,
  );
}

{
  // A just-created envelope is still being prepared and refuses to cancel.
  const r = await run(baseStage(), { saveError: "connection reset", cancelStatus: 409 });
  check(
    "save fails, the new envelope keeps refusing (409): tried 3 times, not called withdrawn",
    JSON.stringify(r.seq) === JSON.stringify(["create", "save", "cancel:new", "cancel:new", "cancel:new"]) &&
      /could not be withdrawn/.test(r.error?.message || ""),
    `${JSON.stringify(r.seq)} ${r.error?.message}`,
  );
}

{
  const r = await run(baseStage(), { cancelStatus: 500 });
  check("old cancel answers 500: the send still succeeds", !r.error, r.error?.message);
  check("old cancel answers 500: it was tried after the save", JSON.stringify(r.seq) === JSON.stringify(["create", "save", "cancel:old"]), JSON.stringify(r.seq));
}

{
  const r = await run(baseStage(), { cancelThrows: true });
  check("old cancel gets no answer: the send still succeeds", !r.error, r.error?.message);
}

{
  const r = await run(baseStage(), { cancelStatus: 409 });
  check("old cancel answers 409 (not in progress): the send succeeds", !r.error, r.error?.message);
}

{
  const r = await run(baseStage({ signature_envelope_id: null, signature_status: null }));
  check("first send: nothing to cancel", JSON.stringify(r.seq) === JSON.stringify(["create", "save"]), JSON.stringify(r.seq));
}

{
  const signed = baseStage({ signature_status: "signed", signature_completed_at: "2026-12-20T18:00:00Z" });
  const r = await run(signed);
  check("signed stage without the flag: refused", !!r.error && /already signed/.test(r.error.message), r.error?.message);
  check("signed stage without the flag: nothing sent or saved", r.seq.length === 0, JSON.stringify(r.seq));

  const manual = baseStage({ signature_envelope_id: null, signature_status: "signed", signature_completed_at: "2026-12-20T18:00:00Z" });
  const r2 = await run(manual);
  check("manually marked signed, no envelope: refused", !!r2.error && r2.seq.length === 0, JSON.stringify(r2.seq));

  const r3 = await run(signed, { opts: { replaceSigned: true } });
  check("signed stage with replaceSigned: sent", !r3.error, r3.error?.message);
  check("signed stage with replaceSigned: create, save, cancel old", JSON.stringify(r3.seq) === JSON.stringify(["create", "save", "cancel:old"]), JSON.stringify(r3.seq));
}

{
  const r = await run(baseStage({ signature_status: "partial" }));
  check("partly signed stage (not the whole agreement): may be replaced", !r.error, r.error?.message);
}

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
