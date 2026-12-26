import { readFile } from "node:fs/promises";
import { memoryRoot } from "../core/config/paths.ts";
import { withHarness } from "../telemetry/harness.ts";
import { recordSyncBestEffort } from "../telemetry/record.ts";
import { CAPTURE_DROP_REASONS, type CaptureDropReason } from "./capture.ts";

/** Resolve the configured store and enforce its existing permission policy. */
export function memoryDirectory(): string {
  return memoryRoot();
}

const memoryCommands = [
  "repo-init",
  "memory-report",
  "review-memories",
] as const;
export type MemoryCommand = (typeof memoryCommands)[number];

/** Read a shipped command without making adapters depend on package layout. */
export function readMemoryCommand(name: MemoryCommand): Promise<string> {
  if (!memoryCommands.includes(name)) throw new Error("Unknown memory command");
  return readFile(new URL(`../../command/${name}.md`, import.meta.url), "utf8");
}

export type CaptureSkipReason = CaptureDropReason;

/** Adapter queue refusals carry attribution and an allowlisted reason only. */
export function reportCaptureSkipped(
  harness: string,
  sessionID: string,
  reason: CaptureSkipReason,
): void {
  if (!(CAPTURE_DROP_REASONS as readonly string[]).includes(reason))
    throw new Error("Unknown capture skip reason");
  withHarness(harness, () =>
    recordSyncBestEffort("auto_capture_skipped", { reason }, false, sessionID),
  );
}

/** A failed host probe disables capture without logging its raw error. */
export function reportCaptureDisabled(harness: string): void {
  withHarness(harness, () =>
    recordSyncBestEffort(
      "auto_capture_disabled",
      { reason: "unverified_host_lifetime" },
      false,
    ),
  );
}
