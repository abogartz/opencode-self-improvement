import {
  assertAdapterApiVersion,
  type MemoryHost,
} from "opencode-self-improvement/host";
import { openCodeCapabilities } from "./capabilities.ts";
import { createOpenCodeCapture } from "./capture.ts";
import {
  ensureCommand,
  ensureInitCommand,
  ensureMemoryReportCommand,
} from "./commands.ts";
import type { PluginCtx } from "./context.ts";
import { createOpenCodeHost } from "./host.ts";
import { createOpenCodeLifecycle } from "./lifecycle.ts";

const REQUIRED_API_VERSION = "0.1.0";

/** Translate OpenCode services into the same ports used by every memory host. */
export function createOpenCodeMemoryHost(ctx: PluginCtx): MemoryHost {
  assertAdapterApiVersion(REQUIRED_API_VERSION);
  return {
    apiVersion: REQUIRED_API_VERSION,
    harness: "opencode",
    get capabilities() {
      return openCodeCapabilities(ctx);
    },
    tools: createOpenCodeHost(ctx),
    lifecycle: createOpenCodeLifecycle(ctx),
    // Hook registration may attach APIs, so inspect capture afterward.
    get capture() {
      return createOpenCodeCapture(ctx);
    },
    async installCommands() {
      await ensureInitCommand();
      await ensureMemoryReportCommand();
      await ensureCommand("review-memories");
    },
  };
}
