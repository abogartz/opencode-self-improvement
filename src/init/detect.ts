// detect — split from src/init.ts. Declaration bodies are unchanged.
// Repository init: re-derive build/test command memories through the write gate.
// Deterministic (no model calls): manifests are parsed locally and every write
// goes through the 4-gate pipeline with the `trusted` flag (plugin-authored
// bookkeeping, not model claims). Degrades gracefully when git is absent, so
// install-from-scratch still writes script memories.
// The codebase-memory graph integration was removed: no read or gate
// path ever consumed the index, and spawning a pinned third-party binary in
// the user's repository was a supply-chain surface with no consumer.
import { join } from "node:path";
import { existsSync, statSync } from "node:fs";
import { readTextFile } from "../core/runtime/fs.ts";
import { runCommandSync } from "../core/runtime/proc.ts";

export interface ScriptRecord {
  key: string;
  cmd: string;
  source: string;
}

const NOTABLE_KEYS = [
  "test",
  "e2e",
  "lint",
  "typecheck",
  "check",
  "build",
  "format",
];

function isNotable(key: string): boolean {
  return (
    NOTABLE_KEYS.includes(key) || NOTABLE_KEYS.some((k) => key.startsWith(k))
  );
}

function runSync(cmd: string[], cwd: string): { ok: boolean; out: string } {
  try {
    const p = runCommandSync(cmd, { cwd });
    const out = p.stdout?.toString() ?? "";
    const err = p.stderr?.toString() ?? "";
    return { ok: p.exitCode === 0, out: (out || err).trim() };
  } catch {
    return { ok: false, out: "" };
  }
}

export async function gitRootOf(dir: string): Promise<string> {
  const r = runSync(["git", "rev-parse", "--show-toplevel"], dir);
  return r.ok && r.out ? r.out : dir;
}

export async function gitHead(root: string): Promise<string> {
  const r = runSync(["git", "rev-parse", "--short", "HEAD"], root);
  return r.ok && r.out ? r.out : "-";
}

async function readText(root: string, file: string): Promise<string | null> {
  const p = join(root, file);
  if (!existsSync(p)) return null;
  try {
    return await readTextFile(p);
  } catch {
    return null;
  }
}

// A script key becomes the command a later session is told to run, so it may
// only be an identifier: no whitespace and no shell metacharacter can survive
// into the run command. `:` and `.` are allowed because `test:ci` and
// `lint.fix` are ordinary npm keys (this is wider than literal
// `[A-Za-z0-9_-]+`, which would drop them; the rejection this ticket is about —
// `test && echo SYNTHETIC` — is rejected either way). Make/Just targets use the
// narrower class already, and a Make target cannot contain `:` in any case.
const SCRIPT_KEY = /^[A-Za-z0-9_.:-]+$/;

const LOCKFILES = {
  bun: ["bun.lock", "bun.lockb"],
  pnpm: ["pnpm-lock.yaml"],
  yarn: ["yarn.lock"],
  npm: ["package-lock.json", "npm-shrinkwrap.json"],
};

export const packageRunners = Object.keys(LOCKFILES);

function packageRunner(root: string, declared: unknown): string {
  // Only a known executable can reach the command. A version or Corepack
  // integrity suffix belongs to the declaration, never to the shell.
  if (typeof declared === "string") {
    const name = /^([a-z]+)(?:@[0-9][\w.+-]*)?$/.exec(declared)?.[1];
    if (name && packageRunners.includes(name)) return name;
  }
  const families = Object.entries(LOCKFILES).filter(([, names]) =>
    names.some((file) => {
      try {
        return statSync(join(root, file), { throwIfNoEntry: false })?.isFile();
      } catch {
        return false;
      }
    }),
  );
  const [first, second] = families;
  return first && !second ? first[0] : "npm";
}

async function detectPackageScripts(
  root: string,
  records: ScriptRecord[],
): Promise<void> {
  const text = await readText(root, "package.json");
  if (!text) return;
  let pkg: Record<string, unknown>;
  try {
    pkg = JSON.parse(text);
  } catch {
    return;
  }
  if (!pkg.scripts || typeof pkg.scripts !== "object") return;
  const runner = packageRunner(root, pkg.packageManager);
  const seen = new Set<string>();
  for (const name of Object.keys(pkg.scripts as Record<string, unknown>)) {
    if (seen.has(name) || !isNotable(name.toLowerCase())) continue;
    if (!SCRIPT_KEY.test(name)) continue; // crafted key: skip the record
    seen.add(name);
    records.push({
      key: name,
      cmd: `${runner} run ${name}`,
      source: "package.json",
    });
  }
}

async function detectMakeTargets(
  root: string,
  records: ScriptRecord[],
): Promise<void> {
  const targetRe = /^([A-Za-z0-9_-]+)\s*:/;
  const seen = new Set<string>();
  for (const file of ["Makefile", "Justfile"]) {
    const text = await readText(root, file);
    if (!text) continue;
    for (const line of text.split("\n")) {
      if (/^[\t ]|^\s*#|^\./.test(line)) continue;
      const m = targetRe.exec(line);
      if (!m) continue;
      const name = m[1].toLowerCase();
      if (!isNotable(name) || seen.has(name)) continue;
      seen.add(name);
      const runner = file === "Justfile" ? "just" : "make";
      records.push({ key: name, cmd: `${runner} ${m[1]}`, source: file });
    }
  }
}

async function detectLangManifests(
  root: string,
  records: ScriptRecord[],
): Promise<void> {
  if (existsSync(join(root, "Cargo.toml"))) {
    records.push({ key: "test", cmd: "cargo test", source: "Cargo.toml" });
  }
  const py = await readText(root, "pyproject.toml");
  if (py && /pytest|tool\.pytest|\[tool\]\.poetry/.test(py)) {
    records.push({ key: "test", cmd: "pytest", source: "pyproject.toml" });
  }
}

export async function detectScripts(root: string): Promise<ScriptRecord[]> {
  const records: ScriptRecord[] = [];
  await detectPackageScripts(root, records);
  await detectMakeTargets(root, records);
  await detectLangManifests(root, records);
  return records.slice(0, 8);
}
