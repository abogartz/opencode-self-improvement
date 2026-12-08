// The root shim for loose plugin discovery: `<config>/plugins/<name>/index.ts`.
// Package installs resolve `package.json` `exports` "." here too.
//
// The import is dynamic and guarded because a loose copy carries no
// `node_modules`. An unresolvable runtime dependency — `zod`, imported eagerly
// by `src/tools/schema.ts` — then throws during evaluation, and the host blames
// the export instead: "Plugin must export a default definition with an id and an
// effect or setup function". Catching keeps the definition valid and logs the
// package that could not be resolved.
//
// The floor gate runs before that import. The engine graph imports
// node:sqlite, which Bun first ships in 1.4.0, so a below-floor Bun fails the
// engine import with a ResolveMessage the dependency advice cannot explain;
// the gate prints the accurate refusal line instead and never imports the
// engine.
import { fileURLToPath } from "node:url";
import type { Plugin } from "@opencode/plugin/promise/plugin";

// The Node-safe Bun read, the same shape src/runtime/setup.ts uses: on a Node
// host there is no Bun, the Bun floor is not the host's contract, and the gate
// stays silent.
const bun = (globalThis as { Bun?: { version?: string } }).Bun;

// The floor module is pure — zero imports — so a complete copy always reaches
// it. The import stays dynamic because a static one would resolve before this
// file evaluates: a copy missing the module would fail the whole entry, while
// the guard degrades to the dependency path below. The gate never blocks what
// it cannot prove broken.
let refusal: string | null = null;
if (bun !== undefined) {
  try {
    refusal = (await import("./src/core/runtime.ts")).bunFloorRefusal(
      bun.version,
    );
  } catch {
    refusal = null;
  }
}
if (refusal !== null) {
  console.error(refusal);
}

let loaded: typeof import("./src/index.ts") | undefined;
let loadError: unknown;
if (refusal === null) {
  try {
    loaded = await import("./src/index.ts");
  } catch (err) {
    loadError = err;
  }
}

if (loadError) {
  // Runs before any hook exists, so the host log is the only surface. The
  // directory names which copy of the plugin failed.
  const where = fileURLToPath(new URL(".", import.meta.url));
  const detail =
    loadError instanceof Error ? loadError.message : String(loadError);
  console.error(
    `opencode-self-improvement: failed to load from ${where}: ${detail}`,
  );
  console.error(
    "opencode-self-improvement: a loose copy under <config>/plugins/ needs its runtime dependencies — run `bun install` in that directory, or install the package with `opencode plugin add opencode-self-improvement`.",
  );
}

// Only used when the import failed. The id is a literal, not `PLUGIN_ID`,
// because it has to be right in exactly the case where that module never
// evaluated — the host keys storage, status and diagnostics on it.
const unloaded: Plugin = {
  id: "opencode-self-improvement",
  async setup() {
    console.error(
      "opencode-self-improvement: loaded with no tools and no hooks — the module failed to evaluate, so nothing is active. Clear the load error above; the store stays empty until it is gone.",
    );
  },
};

// The floor path must not reuse `unloaded`: its setup line tells the user to
// clear "the load error above", and below the floor there is no load error —
// the engine import was never attempted. The refusal line already told the
// whole story, so setup stays silent and the definition only keeps the shape
// the host requires: a valid default export with an id and a setup function.
const refused: Plugin = {
  id: "opencode-self-improvement",
  async setup() {},
};

export const SelfImprovement: Plugin =
  refusal !== null ? refused : (loaded?.SelfImprovement ?? unloaded);
export default SelfImprovement;
