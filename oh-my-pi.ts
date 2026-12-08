// Shared entry for the manifest and the configured ./oh-my-pi extension.
import { bunFloorRefusal } from "./src/core/runtime.ts";

const bun = (globalThis as { Bun?: { version?: string } }).Bun;
const refusal = bunFloorRefusal(bun?.version);
if (refusal !== null) console.error(refusal);

type Extension = typeof import("./src/adapters/oh-my-pi/extension.ts");
const refused = async (): Promise<void> => {};

// Keep the public factory synchronous and defer loading the engine until
// the host calls the extension it returns.
export const createOhMyPiMemory: Extension["createOhMyPiMemory"] = (config) => {
  if (refusal !== null) return refused;
  return async (pi) => {
    const mod = await import("./src/adapters/oh-my-pi/extension.ts");
    await mod.createOhMyPiMemory(config)(pi);
  };
};

export default createOhMyPiMemory();
