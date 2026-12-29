// Tests src/lib/signature-completion.ts, the decision the signature webhook
// makes: is the AGREEMENT signed, or did one of several signers finish?
//
//   node scripts/test-signature-completion.mjs
//
// The .ts file is compiled here with the typescript devDependency, so plain
// node runs it. Nothing is called: no SignatureAPI, no database.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import ts from "typescript";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(join(root, "src/lib/signature-completion.ts"), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 },
});
const mod = await import(
  "data:text/javascript;base64," + Buffer.from(outputText).toString("base64")
);
const { decideSignatureEvent } = mod;

let failed = 0;
function check(name, input, expected) {
  const got = decideSignatureEvent(input);
  const ok = expected === "not signed" ? got !== "signed" : got === expected;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${got}${ok ? "" : ` (expected ${expected})`}`);
  if (!ok) failed++;
}

// The envelope as SignatureAPI would answer the re-fetch.
function refetch(recipientStatuses, status = "in_progress") {
  return {
    refetched: true,
    envelopeStatus: status,
    recipientsAllDone:
      recipientStatuses.length > 0 && recipientStatuses.every((s) => s === "completed"),
  };
}
const failedRefetch = { refetched: false, envelopeStatus: "", recipientsAllDone: false };

check(
  "3 signers, first recipient.completed, re-fetch in_progress",
  { signals: ["recipient.completed"], ...refetch(["completed", "pending", "pending"]) },
  "not signed",
);
check(
  "3 signers, second recipient.completed, re-fetch in_progress",
  { signals: ["recipient.completed", "completed"], ...refetch(["completed", "completed", "pending"]) },
  "not signed",
);
check(
  "3 signers, last recipient.completed, every recipient completed",
  { signals: ["recipient.completed"], ...refetch(["completed", "completed", "completed"]) },
  "signed",
);
check(
  "envelope.completed, re-fetch completed",
  { signals: ["envelope.completed"], ...refetch(["completed", "completed"], "completed") },
  "signed",
);
check(
  "envelope.completed, re-fetch failed",
  { signals: ["envelope.completed"], ...failedRefetch },
  "retry",
);
check(
  "recipient.completed, re-fetch failed",
  { signals: ["recipient.completed"], ...failedRefetch },
  "not signed",
);
check(
  "single signer, recipient.completed, recipient completed",
  { signals: ["recipient.completed"], ...refetch(["completed"]) },
  "signed",
);
check(
  "single signer, envelope.completed, re-fetch completed",
  { signals: ["envelope.completed"], ...refetch(["completed"], "completed") },
  "signed",
);
check(
  'envelope status "incomplete", recipients outstanding',
  { signals: ["envelope.completed"], ...refetch(["completed", "pending"], "incomplete") },
  "not signed",
);
check(
  'payload claims "completed", re-fetch in_progress',
  { signals: ["envelope.completed", "completed"], ...refetch(["completed", "pending"]) },
  "unconfirmed",
);
check(
  "recipient.sent, re-fetch in_progress",
  { signals: ["recipient.sent"], ...refetch(["pending", "pending"]) },
  "status_only",
);

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
