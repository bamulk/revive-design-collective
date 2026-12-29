// Test helper: load pure TypeScript modules from src/lib in plain node.
// Transpiles each module (and the src/lib modules it imports) with the
// installed `typescript` package into a temp folder, then imports it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const libDir = path.join(root, "src", "lib");
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "rdc-test-"));

function compile(name, seen) {
  if (seen.has(name)) return;
  seen.add(name);
  const src = fs.readFileSync(path.join(libDir, `${name}.ts`), "utf8");
  const deps = [];
  const out = ts
    .transpileModule(src, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
    })
    .outputText.replace(
      /from\s+["'](?:\.\/|@\/lib\/)([\w-]+)["']/g,
      (_m, dep) => {
        deps.push(dep);
        return `from "./${dep}.mjs"`;
      },
    );
  fs.writeFileSync(path.join(outDir, `${name}.mjs`), out);
  for (const d of deps) compile(d, seen);
}

/** import a src/lib module by name, e.g. await loadLib("finance-income") */
export async function loadLib(name) {
  compile(name, new Set());
  return import(pathToFileURL(path.join(outDir, `${name}.mjs`)).href);
}
