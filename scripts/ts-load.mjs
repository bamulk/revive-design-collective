// Loads a src/ TypeScript module, and everything it imports from src/,
// for the plain-node test scripts. Each file is compiled with the
// typescript devDependency into node_modules/.cache/ts-load/<run>/, with
// "@/..." and relative imports pointed at the compiled copies, so
// packages (pdf-lib, ...) still resolve from node_modules.
//
//   const mod = await loadTs("src/lib/signature-status.ts");
//   const mod = await loadTs("src/lib/x.ts", { stubs: { "@/lib/supabase/server": "export const createClient = () => { throw new Error('stub'); };" } });
//
// A stub replaces a module (by its import specifier) with the given source.

import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";

export const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const SPEC_RE = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])([^"']+)\2/g;

function resolveSource(spec, fromFile) {
  let base;
  if (spec.startsWith("@/")) base = join(root, "src", spec.slice(2));
  else if (spec.startsWith("./") || spec.startsWith("../")) base = resolve(dirname(fromFile), spec);
  else return null; // a package
  for (const cand of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")]) {
    if (existsSync(cand) && !cand.endsWith("/")) {
      try {
        readFileSync(cand);
        return cand;
      } catch {
        // a directory
      }
    }
  }
  throw new Error(`ts-load: cannot resolve ${spec} from ${fromFile}`);
}

export async function loadTs(entry, { stubs = {} } = {}) {
  const outRoot = join(root, "node_modules", ".cache", "ts-load", `${process.pid}-${Date.now()}`);
  mkdirSync(outRoot, { recursive: true });
  process.on("exit", () => rmSync(outRoot, { recursive: true, force: true }));
  const done = new Map(); // source path -> output path

  const outFor = (src) => join(outRoot, relative(root, src).replace(/\.tsx?$/, ".mjs"));

  function stubFile(spec) {
    const out = join(outRoot, "__stubs", `${spec.replace(/[^a-z0-9]+/gi, "_")}.mjs`);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, stubs[spec]);
    return out;
  }

  function compile(src) {
    if (done.has(src)) return done.get(src);
    const out = outFor(src);
    done.set(src, out);
    const { outputText } = ts.transpileModule(readFileSync(src, "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2020,
        jsx: ts.JsxEmit.ReactJSX,
      },
      fileName: src,
    });
    const code = outputText.replace(SPEC_RE, (m, lead, q, spec) => {
      let target;
      if (Object.prototype.hasOwnProperty.call(stubs, spec)) target = stubFile(spec);
      else {
        const dep = resolveSource(spec, src);
        if (!dep) return m;
        target = compile(dep);
      }
      let rel = relative(dirname(out), target);
      if (!rel.startsWith(".")) rel = `./${rel}`;
      return `${lead}${q}${rel}${q}`;
    });
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, code);
    return out;
  }

  const out = compile(resolve(root, entry));
  return import(pathToFileURL(out).href);
}
