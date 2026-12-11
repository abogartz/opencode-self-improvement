// One real process on the real auto-capture admission path
// (configureAutoCapture) against a fake seat that counts concurrent in-flight
// model calls. The cross-process test spawns these sharing one store root and
// one seat-events file; the events file is what the test measures. Same shape
// as the architect's repro child, extended with the seams the gate tests
// need: the limit/timeout options under test, a retry loop on the turn-cadence
// trigger (the idle trigger's cooldown is recorded at fire time and not
// refunded, so a deferred pass retries through cadence, not through another
// idle event), and a crash mode that kills the process mid-model-call so its
// claim is orphaned for the TTL to reap.
//
// Startup is separated from execution: the child writes a boot marker as its
// first act and a ready marker once the capture subscription is armed, then
// parks its first turn-end until the runner writes its release file. The
// runner waits for the ready markers (its own budget) and releases the
// children one at a time, so slow startup is absorbed by the ready wait and
// the race always starts from a common line — and a child that never reaches
// ready is named as such by the markers, never a silent gap.
//
// Usage: spawned by test/capture/seat-gate-cross-process.test.ts. Env:
//   OSI_CHILD_SID, OSI_CHILD_EVENTS, OSI_CHILD_HOLD_MS, OSI_CHILD_REPO,
//   OSI_CHILD_CTRL (harness control dir: boot-/ready-/go-<sid> files),
//   OSI_CHILD_LIMIT (captureSeatLimit; "default" omits it),
//   OSI_CHILD_MODEL (captureModel; defaults to "fake/seat" — the shared-seat
//   test varies it so children hold DIFFERENT model refs),
//   OSI_CHILD_TIMEOUT_MS (captureRequestTimeoutMs),
//   OSI_CHILD_CADENCE (captureEveryNTurns, default 1 — enables the retry loop),
//   OSI_CHILD_RETRIES (turn receipts to fire after the first pass; 0 = stop),
//   OSI_CHILD_RETRY_GAP_MS, OSI_CHILD_CRASH_AFTER_MS (SIGKILL self this many
//   ms into the model call), OSI_CHILD_DEADLINE_MS,
//   OSI_CHILD_STARTUP_DELAY_MS (repro seam: sleep this long before the first
//   act, to reproduce a slow-startup run deterministically; 0 = off).
// OPENCODE_MEMORY_DIR / OPENCODE_COMMANDS_DIR point at the test's mkdtemp
// store root, never an operator store.

import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { configureAutoCapture } from "../../src/runtime/capture.ts";

const sid = process.env.OSI_CHILD_SID ?? "ses-child";
const eventsFile = process.env.OSI_CHILD_EVENTS ?? "";
const holdMs = Number(process.env.OSI_CHILD_HOLD_MS ?? "500");
const repoDir = process.env.OSI_CHILD_REPO ?? process.cwd();
const crashAfterMs = Number(process.env.OSI_CHILD_CRASH_AFTER_MS ?? "0");
const retries = Number(process.env.OSI_CHILD_RETRIES ?? "0");
const retryGapMs = Number(process.env.OSI_CHILD_RETRY_GAP_MS ?? "300");
const deadlineMs = Number(process.env.OSI_CHILD_DEADLINE_MS ?? "10000");
const startupDelayMs = Number(process.env.OSI_CHILD_STARTUP_DELAY_MS ?? "0");
const ctrlDir = process.env.OSI_CHILD_CTRL ?? "";
const bootFile = ctrlDir ? join(ctrlDir, `boot-${sid}`) : "";
const readyFile = ctrlDir ? join(ctrlDir, `ready-${sid}`) : "";
const goFile = ctrlDir ? join(ctrlDir, `go-${sid}`) : "";
const goSeenFile = ctrlDir ? join(ctrlDir, `go-seen-${sid}`) : "";

// The release backstop: if the runner never writes the release file, the
// child names its exit in the summary instead of parking forever. The cap
// sits below the test timeout so the summary still lands and is read. It
// must also outlast the crash test's sequential release: a sibling waits
// here while the crash holder is admitted (its re-fire window, up to
// 20000 ms) and killed, after ready (15000 ms) and with margin.
const GO_WAIT_CAP_MS = 45_000;

// The claim-release anomaly bound for the pre-cleanup settle: the pass's
// epilogue releases the seat claim within the product's 500 ms release-retry
// budget plus its terminal-receipt write, and the poller's next 25 ms sample
// is the observable proof it landed. The bound is generous over that window
// and an anomaly detector, never a failure: on expiry the child names it and
// proceeds to cleanup — a stranded claim expires on its own TTL, the same
// recovery a crash gets. It also stays below the runner's kill-and-report
// budget so an anomalous child still exits with its summary inside it.
const CLAIM_GONE_BOUND_MS = 2_000;

let modelCalls = 0;
let passDone = false;
let passStarted = false;
let startTs: number | null = null;
let endTs: number | null = null;
let bootTs: number | null = null;
let readyTs: number | null = null;
let goSeenTs: number | null = null;

// The markers are diagnostics: a write failure here must never crash the
// child or stall the pass under test.
function writeMarker(file: string): number | null {
  if (!file) return null;
  const ts = Date.now();
  try {
    appendFileSync(file, `${JSON.stringify({ sid, pid: process.pid, ts })}\n`);
  } catch {
    // The runner reads absence as "never got here" either way.
  }
  return ts;
}

// Park until the runner releases this child. Returns false if the cap lands
// first — the caller then skips the race and reports goSeenTs = null.
async function waitForGo(): Promise<boolean> {
  if (!goFile) return true; // No control channel: race immediately.
  const cap = Date.now() + GO_WAIT_CAP_MS;
  for (;;) {
    if (existsSync(goFile)) {
      goSeenTs = Date.now();
      // The go-seen marker names the release in the runner's dump even for
      // a child the runner later kills: a killed child never prints its
      // summary, and the markers are the only record that survives it.
      writeMarker(goSeenFile);
      return true;
    }
    if (Date.now() >= cap) return false;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// Diagnostics state, riding in the summary JSON: warnings captured from the
// production path, and a claim-table timeline read from the gate database.
// Both are best-effort — nothing here may throw into the pass under test.
const warns: string[] = [];
const origWarn = console.warn.bind(console);
const origError = console.error.bind(console);
console.warn = (...args: unknown[]) => {
  captureWarn(args);
  origWarn(...args);
};
console.error = (...args: unknown[]) => {
  captureWarn(args);
  origError(...args);
};
function captureWarn(args: unknown[]): void {
  if (warns.length >= 20) return;
  warns.push(
    args
      .map((a) => String(a))
      .join(" ")
      .slice(0, 300),
  );
}

interface ClaimRow {
  seat_key: string;
  holder_pid: number;
  claim_id: string;
  acquired_at: number;
  expires_at: number;
}
const gateDbPath = process.env.OPENCODE_MEMORY_DIR
  ? join(process.env.OPENCODE_MEMORY_DIR, ".capture-gate.sqlite")
  : "";
const ownPid = process.pid;
const claimTransitions: Array<{ ts: number; pids: number[] }> = [];
let claimSnapshotAtAdmission: ClaimRow[] | null = null;
let claimFirstSeenTs: number | null = null;
let claimGoneTs: number | null = null;
let polling = false;

// The claim-table timeline, one read-only sample every 25 ms: when this
// process's claim first appears (admission, to poll granularity) and first
// disappears (release, to poll granularity), plus the full claim set at each
// change. Read-only opens never create the file and never write; a poll that
// meets a lock or a missing file is skipped — the diagnostics must never
// change the behavior under test.
async function pollGateDb(): Promise<void> {
  if (!gateDbPath || !existsSync(gateDbPath)) return;
  try {
    const db = new DatabaseSync(gateDbPath, { readOnly: true });
    let rows: ClaimRow[];
    try {
      rows = db
        .prepare(
          "SELECT seat_key, holder_pid, claim_id, acquired_at, expires_at FROM capture_claims",
        )
        .all() as unknown as ClaimRow[];
    } finally {
      db.close();
    }
    const ts = Date.now();
    const pids = rows.map((r) => r.holder_pid).sort((a, b) => a - b);
    const last = claimTransitions[claimTransitions.length - 1];
    if (!last || last.pids.join(",") !== pids.join(",")) {
      claimTransitions.push({ ts, pids });
    }
    if (pids.includes(ownPid)) {
      claimGoneTs = null;
      if (claimFirstSeenTs === null) {
        claimFirstSeenTs = ts;
        claimSnapshotAtAdmission = rows;
      }
    } else if (claimFirstSeenTs !== null && claimGoneTs === null) {
      // First successful read without our claim after seeing it: the release
      // ran somewhere between the previous poll and this one.
      claimGoneTs = ts;
    }
  } catch {
    // A locked or missing file mid-poll: skip this sample.
  }
}

function logEvent(ev: "start" | "end", model: string): void {
  if (!eventsFile) return;
  const ts = Date.now();
  if (ev === "start") startTs = ts;
  else endTs = ts;
  appendFileSync(
    eventsFile,
    JSON.stringify({ ev, pid: process.pid, sid, model, ts }) + "\n",
  );
}

// The fake seat: every generateText call is one capture model call against
// the shared seat. Start/end brackets are appended to the shared events
// file; the hold keeps the call in flight long enough for sibling processes to
// overlap it. Crash mode kills the process mid-call — the claim this process
// holds is orphaned, and only its TTL can release the seat.
const host = {
  subscribedEvents: ["session.execution.succeeded"],
  turnEndEvents: async function* (signal: AbortSignal) {
    // The first turn-end is held until the runner releases this child, so
    // every child's pass starts from the same line and the race the test
    // measures is the gate's, not the spawn schedule's.
    const released = await waitForGo();
    if (!released || signal.aborted) return;
    yield { sessionID: sid };
    // Park until disposal so the process outlives the pass like a real
    // resident server would; cleanup() aborts this.
    await new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
  },
  readTranscript: async () => [
    { role: "user" as const, text: "x".repeat(300) },
    { role: "assistant" as const, text: "y".repeat(300) },
  ],
  generateText: async (input: {
    sessionID: string;
    model: { providerID: string; id: string };
    prompt: string;
    signal: AbortSignal;
  }) => {
    modelCalls++;
    passStarted = true;
    const modelTag = `${input.model.providerID}/${input.model.id}`;
    logEvent("start", modelTag);
    if (crashAfterMs > 0) {
      // A crash the gate must survive: no cleanup, no release, no end event.
      setTimeout(() => process.kill(process.pid, "SIGKILL"), crashAfterMs);
    }
    try {
      await new Promise((resolve) => setTimeout(resolve, holdMs));
      input.signal.throwIfAborted();
      // A zero-candidate answer: the pass runs to completion without any
      // store write, so the measurement is about admission, not storage.
      return "[]";
    } finally {
      logEvent("end", modelTag);
      passDone = true;
    }
  },
  defaultModel: () => null,
};

const options: Record<string, unknown> = {
  autoCapture: true,
  captureModel: process.env.OSI_CHILD_MODEL ?? "fake/seat",
};
const limitOpt = process.env.OSI_CHILD_LIMIT;
if (limitOpt !== undefined && limitOpt !== "default") {
  options.captureSeatLimit = Number(limitOpt);
}
const timeoutOpt = process.env.OSI_CHILD_TIMEOUT_MS;
if (timeoutOpt !== undefined) {
  options.captureRequestTimeoutMs = Number(timeoutOpt);
}
if (retries > 0) options.captureEveryNTurns = 1;

// The startup-delay seam simulates a slow spawn/exec/init: everything after
// it — boot marker, ready marker, release wait, race — lands later by the
// injected amount. A run with the delay set reproduces a loaded runner's
// startup exhaustion without loading a runner.
if (startupDelayMs > 0) {
  await new Promise((resolve) => setTimeout(resolve, startupDelayMs));
}
bootTs = writeMarker(bootFile);

// Start the claim-table poller before admission can happen, so the first
// sample window covers the pass's whole claim lifetime.
polling = true;
const poller = (async () => {
  try {
    while (polling) {
      await pollGateDb();
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  } catch {
    // Diagnostics must never crash the child.
  }
})();

const capture = configureAutoCapture(host as never, options, {
  instanceDir: repoDir,
  gateContext: (sessionID?: string) => ({
    liveRoot: repoDir,
    evidenceCalls: [],
    hasGateCheck: false,
    ...(sessionID ? { sessionID } : {}),
  }),
  guarded: async (_name: string, fn: () => Promise<void>) => {
    await fn();
  },
});

// The subscription is armed: this child is ready to race. The ready marker
// is what the runner's readiness wait polls for.
readyTs = writeMarker(readyFile);

// The release gate anchors the child's clock: the execution deadline counts
// from the runner's release, not from spawn, so slow startup eats the ready
// budget (the runner's) and never the execution budget (the child's). A child
// never released skips the race and names goSeenTs = null in its summary.
const released = await waitForGo();
const deadline = Date.now() + deadlineMs;

// The turn-end loop awaits each pass inline, so by the time the seat fake has
// finished and returned, this process's pass is complete or nearly so. When
// retries are configured, the first pass was the idle trigger's — and its
// cooldown is not refunded — so the retry loop fires turn-cadence receipts
// (no time cooldown: the counter is the cadence) until a pass completes.
if (!released) {
  // Never released: nothing to race. Fall through to the summary, which
  // names the missing release.
} else if (retries > 0 && capture.onTurnCapture) {
  for (let i = 0; i < retries && !passDone && Date.now() < deadline; i++) {
    await new Promise((resolve) => setTimeout(resolve, retryGapMs));
    if (passDone || Date.now() >= deadline) break;
    await capture.onTurnCapture(sid, {
      sessionID: sid,
      messageID: `${sid}-receipt-${i}`,
      input: 1,
      read: 0,
      write: 0,
      output: 1,
    });
  }
} else {
  while (!passDone && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
// The settle is condition-driven, not a timer: by the time the loop above
// exits the pass's epilogue is still landing — the runtime releases the seat
// claim and writes its terminal receipt after passDone flips — and cleanup's
// abort/drain must not race it. The poller's claimGoneTs is the observable
// proof the release reached the database. When no claim was ever observed
// (a child the runner never released, or a poller that skipped every
// sample) there is no epilogue to wait for and the settle is a no-op.
if (claimFirstSeenTs !== null) {
  const goneBound = Date.now() + CLAIM_GONE_BOUND_MS;
  while (claimGoneTs === null && Date.now() < goneBound) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  if (claimGoneTs === null) {
    console.warn(
      `[seat-gate-child] anomaly: the seat claim was not observed released within ${CLAIM_GONE_BOUND_MS}ms of the pass completing (pid=${process.pid}, sid=${sid}) — proceeding to cleanup; the claim will expire on its own TTL`,
    );
  }
}
await capture.cleanup?.();

// Stop the poller and let its last in-flight sample land before the summary.
polling = false;
await poller;

console.log(
  JSON.stringify({
    pid: process.pid,
    sid,
    modelCalls,
    passStarted,
    passDone,
    startTs,
    endTs,
    bootTs,
    readyTs,
    goSeenTs,
    claimFirstSeenTs,
    claimGoneTs,
    claimSnapshotAtAdmission,
    claimTransitions,
    warns,
  }),
);
