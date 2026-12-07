// Shared entry for loose discovery and the package's ./tui export.
import { bunFloorRefusal } from "./src/core/runtime.ts";

const bun = (globalThis as { Bun?: { version?: string } }).Bun;
const refusal = bunFloorRefusal(bun?.version);
if (refusal !== null) console.error(refusal);

type TuiDefinition =
  typeof import("./src/adapters/opencode/tui/panel.tsx").default;
const panel: TuiDefinition =
  refusal === null
    ? (await import("./src/adapters/opencode/tui/panel.tsx")).default
    : { id: "self-improvement.tui", setup() {} };

export default panel;
