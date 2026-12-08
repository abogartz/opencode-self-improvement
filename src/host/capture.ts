import type { SessionModelRef } from "../capture/session-model.ts";
import type { CaptureLifetime } from "./capture-lifetime.ts";
import type { SessionUsage } from "./observations.ts";

/** Public conversation text only; a blank slot preserves the transcript cursor. */
export interface CaptureMessage {
  readonly role?: "user" | "assistant";
  readonly text: string;
  readonly timestamp?: number;
}

/** One slot per source message, including empty and non-conversation records. */
export type CaptureTranscript = readonly CaptureMessage[];
export type CompactCapture = (
  sessionID: string,
  transcript: CaptureTranscript | undefined,
) => Promise<void> | undefined;

/**
 * One cadence tick per usage receipt that is new to the session's
 * accounting (the freshness rule lives in configureAutoCapture); a pass
 * fires every N ticks for a session. The receipt behind a tick is
 * adapter-dependent: opencode delivers one per assistant message and per
 * session-total update, pi/oh-my-pi one per lifecycle report whose session
 * total has grown.
 */
export type TurnCapture = (
  sessionID: string,
  usage: SessionUsage,
) => Promise<void> | undefined;

export interface CaptureTurnEnd {
  /** Missing identity is observable, but must never start capture. */
  readonly sessionID?: string;
}

/**
 * Capture-loss codes an adapter writes on `auto_capture_skipped`. The
 * human report renders each one (src/status/report.ts keys its rendering off
 * this list), so a new code must arrive with a rendering — the enumeration
 * test in test/status/status.test.ts refuses a code that borrows a
 * stranger's line. The core's ordinary skips (`session_moved`, verdict
 * reasons, `transcript_too_thin`) share the event and stay out of this list:
 * keying a report line on the event alone would accuse every idle session of
 * overflow.
 */
export const CAPTURE_DROP_REASONS = [
  "host_shutdown",
  "capture_unavailable",
  "queue_full",
  "binding_unavailable",
] as const;
export type CaptureDropReason = (typeof CAPTURE_DROP_REASONS)[number];

/**
 * Causes recorded when the adapter itself disables capture before any turn
 * runs. Each one doubles as the `plugin_load` heartbeat's `capture=` state so
 * the report names the plugin's own decision instead of blaming the user's
 * `autoCapture` switch. The human report renders each one (report.ts keys its
 * renderings off this list), so a new cause must arrive with a rendering:
 * unrendered, it falls through to the "another plugin version wrote it" line —
 * a claim this very build would be lying about, since it defines the cause.
 * The enumeration test in test/status/status.test.ts refuses a cause that
 * borrows a stranger's line.
 */
export const CAPTURE_DISABLED_REASONS = ["unverified_host_lifetime"] as const;
export type CaptureDisabledReason = (typeof CAPTURE_DISABLED_REASONS)[number];

export interface MemoryCaptureHost {
  readonly lifetime?: CaptureLifetime;
  /**
   * The adapter disabled capture itself; the cause rides into the heartbeat
   * ahead of any config-derived state.
   */
  readonly captureDisabledReason?: CaptureDisabledReason;
  /** Finite only when this invocation must finish inside a verified host grant. */
  requestGrantMs?: (sessionID: string) => number | null;
  /** Explicit host cancellation; cooperative disposal alone does not cancel. */
  readonly cancellation?: AbortSignal;
  /** Diagnostic names of the host events, not shared dispatch vocabulary. */
  readonly subscribedEvents: readonly string[];
  /** Optional diagnostic labels only; capabilities come from the methods below. */
  readonly capabilityLabels?: Partial<
    Record<"turnEndEvents" | "generateText" | "readTranscript", string>
  >;
  turnEndEvents?: (signal: AbortSignal) => AsyncIterable<CaptureTurnEnd>;
  readTranscript?: (
    sessionID: string,
  ) => Promise<CaptureTranscript | undefined>;
  /** Resolves with the answer; no post-answer work belongs in the adapter. */
  generateText?: (input: {
    sessionID: string;
    model: SessionModelRef;
    prompt: string;
    signal: AbortSignal;
  }) => Promise<string>;
  /** Token-free lookup; some hosts resolve their configured default asynchronously. */
  defaultModel?: (
    sessionID?: string,
  ) => SessionModelRef | null | Promise<SessionModelRef | null>;
}
