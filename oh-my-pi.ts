// The oh-my-pi entry, gated for a below-floor Bun before the engine import.
// omp runs this file (package.json "omp".extensions) on its own Bun and
// enforces no Bun floor of its own, while the extension statically imports
// the engine graph — which imports node:sqlite, which Bun first ships in
// 1.4.0. Below the floor this file prints the refusal line once at module
// evaluation and exports a no-op extension; at or above the floor its default
// loads the real extension. The gate lives at the root because the shipped
// import boundary keeps adapter files inside their own tree — an adapter-side
// wrapper could not import the pure floor module.
import type { OmpAPI } from "./src/adapters/oh-my-pi/context.ts";
import { bunFloorRefusal } from "./src/core/runtime.ts";

// The Node-safe Bun read, the same shape src/runtime/setup.ts uses: on a Node
// host there is no Bun, the Bun floor is not the host's contract, and the gate
// stays silent.
const bun = (globalThis as { Bun?: { version?: string } }).Bun;
const refusal = bun === undefined ? null : bunFloorRefusal(bun.version);
if (refusal !== null) {
  console.error(refusal);
}

// The extension loads only when the gate passes: a static import would pull
// the engine graph — and node:sqlite with it — into this file's own
// evaluation, which is exactly what a below-floor host cannot survive.
const forward = async (pi: OmpAPI): Promise<void> => {
  const mod = await import("./src/adapters/oh-my-pi/extension.ts");
  await mod.default(pi);
};

// The host requires a default export it can call; below the floor it calls a
// no-op instead of the engine that cannot load.
const refused = async (_pi: OmpAPI): Promise<void> => {};

export default refusal === null ? forward : refused;
