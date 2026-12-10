// The cross-process regression runner: the ONLY test in the tree that spawns
// more than one process, and the only guard against the module-level-claim-
// cache rot — gate state that lives in a module-level map coordinates
// nothing across processes, and every child here is a separate process whose
// module state does not travel. Shape: the architect's repro, adapted into
// the test tree — K real child processes, each running the real auto-capture
// admission path (configureAutoCapture) against one fake seat that brackets
// every model call with start/end events in one shared file; all children
// share one mkdtemp store root via OPENCODE_MEMORY_DIR. The operator's store
// path appears in no child command or environment.
//
// Startup is separated from execution: children write boot and ready markers,
// the runner waits for the ready markers within its own budget, then releases
// them one at a time — so slow startup is absorbed by the ready wait instead
// of eating the execution budgets, the race starts from a common line, and a
// child that never reaches ready is named by marker stage in the dump. The
// release stagger stays far below the hold windows, so the children still
// genuinely race for the seat.
//
// Three properties are pinned:
//   - N=1 (the default): peak concurrency never exceeds 1, and every pass
//     still completes — the gate serializes, it does not drop.
//   - N=0: peak equals K — unlimited is today's behavior, byte for byte.
//   - a crashed holder: SIGKILL mid-model-call orphans its claim; a sibling
//     retries through the turn-cadence trigger and is admitted within the
//     claim TTL — never before (the bound is respected) and never much
//     after (the gate is not wedged).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { sleep } from "../helpers/logfmt.ts";
import { removeStore } from "../helpers/remove-store.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(dirname(here));
const childScript = join(here, "seat-gate-child.ts");

// The readiness/release harness. Startup is separated from execution: the
// child writes boot and ready markers, the runner waits for the ready
// markers within READY_BUDGET_MS, then releases the children one at a time
// RELEASE_STAGGER_MS apart — close enough that the arrivals still overlap
// the seat holds (the race stays real), far enough that the spawn schedule
// does not decide who meets an occupied seat. The budget ladder, top down:
// the ready wait (bounded here) happens first; the child's self-exit
// deadline (CHILD_DEADLINE_MS) counts from the release; the runner's
// kill-and-report budget (RUNNER_BUDGET_MS) also counts from the release
// and sits above the child deadline; the test timeout (45 s) bounds ready
// wait + release + runner budget with margin. So a slow child is always
// named — by marker stage, by self-exit summary, or by the runner's kill
// line — before the test can die and tear the root down.
//
// The execution budgets are sized for a runner under ~5x load (a CI leg
// where this same suite ran 208 s against ~39 s on an idle machine), not
// just for the idle path. The arithmetic, number by number:
//   - A single admission attempt waits half the request timeout (the
//     product's own fraction): 2000 ms at the 4000 ms timeout these tests
//     use. That is ALWAYS less than the claim TTL (timeout + 5000 = 9000
//     ms at this shape's timeout — the stranding span the loaded-runner
//     dumps show), so no single attempt can ride out a stranded claim.
//     Coverage of the serialized queue AND one worst-case stranding comes
//     from the retry window below, not from one long wait.
//   - CHILD_RETRY_GAP_MS (2500) exceeds the attempt's 2000 ms wait budget
//     with margin: the product's in-flight suppression covers cadence
//     passes, so a receipt fired inside the idle-triggered first pass's
//     resolution could admit a second pass from the same child; the gap
//     keeps receipts after that pass's wait window. The resolution bound
//     beyond the wait window is the hold (400 ms) plus the release's
//     bounded retry (500 ms) — wall-clock bounded, while the receipt gap
//     stretches with load, so the 2500 ms gap outruns the bound at any
//     load above ~1.2x, and at nominal the queue ends early enough that
//     the pass resolves inside the gap. Each child's modelCalls stays 1.
//   - CHILD_DEADLINE_MS (18000) covers the worst-case sibling admission:
//     a stranded claim reaps at its TTL (~9000 ms from the holder's
//     release), and the next receipt lands up to one retry cycle later
//     (gap 2500 + attempt 2000 = 4500), so ~13500 ms nominal, with margin
//     to 18000. Under the load ceiling the receipt sleeps stretch with
//     the load and land past the TTL anyway, so the first stretched
//     receipt (~12500 ms) still fits the deadline. CHILD_RETRIES (8) is a
//     non-binding cap — the deadline cuts the loop first.
//   - RUNNER_BUDGET_MS (20000) sits above the child self-exit (18000 +
//     summary + cleanup), so a hung child is killed and named before the
//     test can die.
//   - The crash test's waits are condition-driven, not budget-driven: the
//     primary waits end the moment the awaited event exists (the crash
//     holder's admission start line; the sibling's deterministic exit),
//     and the bounds below fire only on a genuine hang — a child alive
//     but never firing, or alive but never exiting. CRASH_HOLDER_DEADLINE_MS
//     (20000) is the crash holder's own reachability bound: its re-fire
//     window (gap 300 ms, ~66 fires against the gate db's read locks)
//     ends the child's admission attempts, and the runner's exit watch
//     turns window exhaustion into a fast named failure.
//     CRASH_START_BOUND_MS (30000) sits 10 s above the child deadline, so
//     only a frozen child (alive, never firing, never exiting) reaches
//     it. SIBLING_RUNNER_BUDGET_MS (30000) likewise sits far above the
//     sibling's 8000 ms self-exit: the sibling's exit is the awaited
//     condition, and the bound catches only a frozen sibling. The crash
//     test's timeout (90 s) contains the sequential worst case: ready
//     15000 + start bound 30000 + kill-and-await + sibling bound 30000
//     ≈ 76000, with margin.
const READY_BUDGET_MS = 15_000;
const RUNNER_BUDGET_MS = 20_000;
const CRASH_START_BOUND_MS = 30_000;
const SIBLING_RUNNER_BUDGET_MS = 30_000;
// The crash holder's re-fire window: the same turn-cadence path the
// contention children run. One turn-end pass is one coin flip against the
// gate db's read locks (busy_timeout 0, rollback journal: a reader
// mid-sample blocks the writer's commit promotion), and a deferred pass
// has no trigger of its own — the window is what makes the awaited
// admission event reachable under sustained lock pressure. The cap is
// non-binding: the deadline cuts the loop first.
const CRASH_HOLDER_RETRIES = 80;
const CRASH_HOLDER_RETRY_GAP_MS = 300;
const CRASH_HOLDER_DEADLINE_MS = 20_000;
const RELEASE_STAGGER_MS = 150;
// The retry window that carries the serialized queue and one worst-case
// stranding (arithmetic above): contention-test children re-attempt
// admission through turn-cadence receipts until their pass completes or
// the deadline anchored to the release lands.
const CHILD_RETRIES = 8;
const CHILD_RETRY_GAP_MS = 2_500;
const CHILD_DEADLINE_MS = 18_000;
// Non-vacuity floor: with the release stagger this small against the hold
// windows the contention tests use, at least one child must demonstrably
// have waited at the gate. A harness that staggered the release so widely
// that nobody ever waits would pass the peak bound trivially and stop
// guarding anything; this pin is what turns that harness red.
const MIN_OBSERVED_WAIT_MS = 100;

interface Readiness {
  sid: string;
  spawnTs: number;
  booted: boolean;
  bootTs: number | null;
  ready: boolean;
  readyTs: number | null;
}

type SeatEvent = {
  ev: "start" | "end";
  pid: number;
  sid: string;
  model: string;
  ts: number;
};

function readEvents(file: string): SeatEvent[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as SeatEvent];
      } catch {
        // A partial last line from a concurrent appender: skip it; the next
        // read sees the completed line.
        return [];
      }
    });
}

function peakConcurrency(events: SeatEvent[]): number {
  // Sweep line. Ties at the same millisecond order starts before ends: the
  // conservative direction for measuring stacking (an end-first tie would
  // shave the peak).
  const sorted = [...events].sort(
    (a, b) =>
      a.ts - b.ts || (a.ev === "start" ? 0 : 1) - (b.ev === "start" ? 0 : 1),
  );
  let cur = 0;
  let peak = 0;
  for (const e of sorted) {
    cur += e.ev === "start" ? 1 : -1;
    if (cur > peak) peak = cur;
  }
  return peak;
}

interface ChildEnv {
  sid: string;
  holdMs: number;
  limit?: string;
  model?: string;
  timeoutMs?: number;
  crashAfterMs?: number;
  retries?: number;
  retryGapMs?: number;
  deadlineMs?: number;
}

// Every spawned child, so afterEach can prove each one settled (its exit
// observed) before the store root is removed under it.
const liveChildren = new Set<ChildHandle>();

interface ChildHandle {
  sid: string;
  out: string;
  spawnTs: number;
  done: Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    out: string;
  }>;
  proc: ReturnType<typeof spawn>;
  settled: boolean;
}

function spawnChild(
  root: string,
  eventsFile: string,
  ctrlDir: string,
  env: ChildEnv,
): ChildHandle {
  const spawnTs = Date.now();
  const child = spawn("bun", [childScript], {
    cwd: repoRoot,
    env: {
      ...process.env,
      OPENCODE_MEMORY_DIR: join(root, "memory"),
      OPENCODE_COMMANDS_DIR: join(root, "commands"),
      OSI_CHILD_SID: env.sid,
      OSI_CHILD_EVENTS: eventsFile,
      OSI_CHILD_CTRL: ctrlDir,
      OSI_CHILD_HOLD_MS: String(env.holdMs),
      OSI_CHILD_REPO: join(root, "repo"),
      ...(env.limit !== undefined ? { OSI_CHILD_LIMIT: env.limit } : {}),
      ...(env.model !== undefined ? { OSI_CHILD_MODEL: env.model } : {}),
      ...(env.timeoutMs !== undefined
        ? { OSI_CHILD_TIMEOUT_MS: String(env.timeoutMs) }
        : {}),
      ...(env.crashAfterMs !== undefined
        ? { OSI_CHILD_CRASH_AFTER_MS: String(env.crashAfterMs) }
        : {}),
      ...(env.retries !== undefined
        ? { OSI_CHILD_RETRIES: String(env.retries) }
        : {}),
      ...(env.retryGapMs !== undefined
        ? { OSI_CHILD_RETRY_GAP_MS: String(env.retryGapMs) }
        : {}),
      ...(env.deadlineMs !== undefined
        ? { OSI_CHILD_DEADLINE_MS: String(env.deadlineMs) }
        : {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const done = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    out: string;
  }>((resolve) => {
    child.on("close", (code, signal) => resolve({ code, signal, out }));
  });
  const handle: ChildHandle = {
    sid: env.sid,
    out,
    spawnTs,
    done,
    proc: child,
    settled: false,
  };
  child.on("close", () => {
    handle.settled = true;
  });
  liveChildren.add(handle);
  return handle;
}

function childSummary(result: { out: string }): Record<string, unknown> {
  const line = result.out
    .trim()
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .pop();
  return line ? (JSON.parse(line) as Record<string, unknown>) : {};
}

// The marker files the child writes: one JSON line each, read best-effort.
// A marker that exists but does not parse still proves the child got there.
function markerTs(file: string): number | null {
  try {
    const lines = readFileSync(file, "utf8").trim().split("\n");
    const last = lines[lines.length - 1];
    if (!last) return null;
    const parsed = JSON.parse(last) as { ts?: number };
    return typeof parsed.ts === "number" ? parsed.ts : null;
  } catch {
    return null;
  }
}

// Wait for every child's ready marker, within the ready budget. Never
// throws: a child that is not ready by the deadline is reported as such,
// and the caller's assertions and dump name it — a readiness failure with
// no attribution material is the silence this harness exists to remove.
async function waitForReady(
  children: ChildHandle[],
  ctrlDir: string,
  budgetMs: number,
): Promise<Readiness[]> {
  const start = Date.now();
  for (;;) {
    const readiness = children.map((c) => {
      const bootFile = join(ctrlDir, `boot-${c.sid}`);
      const readyFile = join(ctrlDir, `ready-${c.sid}`);
      const booted = existsSync(bootFile);
      const ready = existsSync(readyFile);
      return {
        sid: c.sid,
        spawnTs: c.spawnTs,
        booted,
        bootTs: booted ? markerTs(bootFile) : null,
        ready,
        readyTs: ready ? markerTs(readyFile) : null,
      };
    });
    if (readiness.every((r) => r.ready) || Date.now() - start > budgetMs) {
      return readiness;
    }
    await sleep(10);
  }
}

// The staggered release: one release file per child, RELEASE_STAGGER_MS
// apart. The children still race — the stagger is far below the hold
// windows, so arrivals land inside other children's seat holds — but the
// spawn schedule no longer decides the order they meet the seat in.
async function releaseChildren(
  children: ChildHandle[],
  ctrlDir: string,
): Promise<void> {
  for (let i = 0; i < children.length; i++) {
    writeFileSync(join(ctrlDir, `go-${children[i].sid}`), String(Date.now()));
    if (i < children.length - 1) await sleep(RELEASE_STAGGER_MS);
  }
}

// How long this child actually waited at the gate: release seen to claim
// first observed. Null when either end is missing. This is the contention
// evidence — a child that arrived to an empty seat has a wait near zero;
// a child that queued behind a hold has a wait spanning it.
function observedWaitMs(summary: Record<string, unknown>): number | null {
  const go = summary.goSeenTs;
  const claim = summary.claimFirstSeenTs;
  if (typeof go !== "number" || typeof claim !== "number") return null;
  return claim - go;
}

// The stage a child died or stalled at, named from the markers and events
// alone: spawn (the process never ran), init (booted, never armed the
// subscription), model-call (a model call started but never ended),
// release (ready, release never seen), or admission (released, no model
// call started). "completed" when both brackets exist. The dump carries
// this so the next red names its stage without a re-run.
function hangStage(
  r: Readiness,
  goSeenTs: number | null,
  started: boolean,
  ended: boolean,
): string {
  if (!r.booted) return "spawn-hang";
  if (!r.ready) return "init-hang";
  if (started && !ended) return "model-call-hang";
  if (started && ended) return "completed";
  if (goSeenTs === null) return "release-hang";
  return "admission-hang";
}

// The runner's kill-and-report: a child that never exits must not eat the
// test's budget. A hung child used to consume the whole test timeout, and
// the teardown that follows deletes the store root out from under whatever
// diagnostics the test still owed. On timeout, kill the unsettled children,
// report what each emitted and how it died, and resolve with what exited so
// the assertions and diagnostics run with the full picture. The kill shows
// up as a signal-bearing exit in the report, never as a silent gap.
async function allSettledOrTimeout(
  children: ChildHandle[],
  timeoutMs: number,
): Promise<
  Array<{ code: number | null; signal: NodeJS.Signals | null; out: string }>
> {
  type Settled = {
    code: number | null;
    signal: NodeJS.Signals | null;
    out: string;
  };
  const settled: (Settled | undefined)[] = children.map(() => undefined);
  const donePromises = children.map((c, i) =>
    c.done.then((r) => {
      settled[i] = r;
      return r;
    }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("runner timeout")), timeoutMs);
  });
  try {
    return await Promise.race([Promise.all(donePromises), timeout]);
  } catch {
    const hung = children
      .map((c, i) => ({ c, i }))
      .filter(({ i }) => settled[i] === undefined);
    for (const { c } of hung) {
      console.log(
        `runner: killing a child that did not exit (sid=${c.sid}, pid=${c.proc.pid})`,
      );
      c.proc.kill("SIGKILL");
    }
    // A SIGKILL always produces a close, so the kills land quickly; if one
    // does not, the placeholder below still reports the gap.
    await Promise.allSettled(donePromises);
    return children.map(
      (c, i) =>
        settled[i] ?? {
          code: null,
          signal: null,
          out: `(no output; the runner killed this child at ${timeoutMs}ms)`,
        },
    );
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// Diagnostics dump: one JSON line in the log, whether a test passes
// or fails, and read-only and best-effort — a diagnostics error must
// never fail the test. The pieces map to the three suspects: the per-
// child claim timeline (claimFirstSeenTs/claimGoneTs/claimTransitions
// in each summary) separates a real double admission (overlapping claim
// intervals in the database) from a clean database with an overlapping
// or tied event timeline; the raw-vs-parsed line counts and the skipped
// lines catch a corrupted event line the sweep silently drops; the
// final claims table catches a release that never ran (stranded rows).
// Every test that spawns children carries the dump, before its assertions:
// a bound violation without attribution material is a red run that has to
// be reproduced to diagnose.
function dumpSeatGateDiagnostics(
  children: ChildHandle[],
  results: Array<{
    code: number | null;
    signal: NodeJS.Signals | null;
    out: string;
  }>,
  events: SeatEvent[],
  peak: number,
  readiness?: Readiness[],
): void {
  try {
    const rawLines = existsSync(eventsFile)
      ? readFileSync(eventsFile, "utf8").split("\n").filter(Boolean)
      : [];
    const skipped: string[] = [];
    for (const line of rawLines) {
      try {
        JSON.parse(line);
      } catch {
        skipped.push(line.slice(0, 160));
      }
    }
    // The store root's state at dump time: "root gone" and "file gone"
    // read differently, and a dump that runs after the root was deleted
    // reports an empty file where the children's own records are not
    // empty — the listings tell those apart.
    const rootExists = existsSync(root);
    const rootListing = rootExists ? readdirSync(root).sort() : [];
    const memoryDir = join(root, "memory");
    const memoryListing = existsSync(memoryDir)
      ? readdirSync(memoryDir).sort()
      : [];
    const gateDb = join(memoryDir, ".capture-gate.sqlite");
    let finalClaims: unknown = "no gate db file";
    if (existsSync(gateDb)) {
      const db = new DatabaseSync(gateDb, { readOnly: true });
      try {
        finalClaims = db
          .prepare(
            "SELECT seat_key, holder_pid, claim_id, acquired_at, expires_at FROM capture_claims",
          )
          .all();
      } finally {
        db.close();
      }
    }
    const summaries = results.map(childSummary);
    // Per-child readiness attribution: the marker stages and the observed
    // gate wait, so a red run names the hang stage (spawn / init / release /
    // admission / model-call) from this one line instead of a re-run. The
    // release reading comes from the child's go-seen marker, not its
    // summary: a child the runner kills never prints a summary, and its
    // markers are the only record that survives.
    const childAttribution = results.map((r, i) => {
      const summary = summaries[i] ?? {};
      const goSeenMarkFile = join(ctrlDir, `go-seen-${children[i]?.sid}`);
      const goSeen = existsSync(goSeenMarkFile)
        ? markerTs(goSeenMarkFile)
        : null;
      const started = events.some(
        (e) => e.sid === children[i]?.sid && e.ev === "start",
      );
      const ended = events.some(
        (e) => e.sid === children[i]?.sid && e.ev === "end",
      );
      const mark = readiness?.[i];
      return {
        sid: children[i]?.sid,
        code: r.code,
        signal: r.signal,
        outTail: r.out.slice(-300),
        booted: mark?.booted ?? null,
        bootTs: mark?.bootTs ?? null,
        ready: mark?.ready ?? null,
        readyTs: mark?.readyTs ?? null,
        readyLagMs:
          mark && typeof mark.readyTs === "number"
            ? mark.readyTs - mark.spawnTs
            : null,
        goSeenTs: goSeen,
        waitMs: observedWaitMs(summary as Record<string, unknown>),
        hangStage: mark
          ? hangStage(mark, goSeen, started, ended)
          : "no-readiness-record",
      };
    });
    console.log(
      "SEAT-GATE-DIAG " +
        JSON.stringify({
          rawLines: rawLines.length,
          parsedLines: events.length,
          skippedLines: skipped,
          peak,
          starts: events.filter((e) => e.ev === "start").length,
          rootExists,
          rootListing,
          memoryListing,
          eventsFileExists: existsSync(eventsFile),
          children: childAttribution,
          summaries,
          finalClaims,
        }),
    );
  } catch (diagErr) {
    console.log("SEAT-GATE-DIAG failed: " + String(diagErr).slice(0, 200));
  }
}

let root: string;
let eventsFile: string;
let ctrlDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-seat-gate-xp-"));
  eventsFile = join(root, "seat-events.jsonl");
  mkdirSync(join(root, "memory"), { recursive: true });
  mkdirSync(join(root, "commands"), { recursive: true });
  mkdirSync(join(root, "repo"), { recursive: true });
  // The harness control dir (boot/ready/release markers) lives outside the
  // store root: the dump's root listing stays a listing of the store.
  ctrlDir = mkdtempSync(join(tmpdir(), "osi-seat-gate-ctrl-"));
});

// Teardown hygiene: a child still running when the test ends writes into a
// store root being torn down, and its failure surfaces later as unattributed
// noise. Kill the unsettled, await their exits, and name them here so a leak
// fails the test that caused it.
afterEach(async () => {
  const unsettled = [...liveChildren].filter((c) => !c.settled);
  liveChildren.clear();
  if (unsettled.length > 0) {
    for (const c of unsettled) {
      console.log(
        `runner: killing a child still running at teardown (sid=${c.sid}, pid=${c.proc.pid})`,
      );
      c.proc.kill("SIGKILL");
    }
    await Promise.allSettled(unsettled.map((c) => c.done));
  }
  removeStore(root);
  rmSync(ctrlDir, { recursive: true, force: true });
  if (unsettled.length > 0) {
    throw new Error(
      `teardown integrity: ${unsettled.length} child process(es) were still running when the test ended: ${unsettled
        .map((c) => c.sid)
        .join(", ")}`,
    );
  }
});

describe("cross-process seat gate", () => {
  test("N=1 keeps three processes on one seat at peak concurrency 1 without dropping a pass", async () => {
    const K = 3;
    const children: ChildHandle[] = [];
    for (let i = 0; i < K; i++) {
      children.push(
        spawnChild(root, eventsFile, ctrlDir, {
          sid: `ses-gate-${i}`,
          // The default limit: no OSI_CHILD_LIMIT, the gate is on at 1.
          holdMs: 400,
          // timeoutMs 4000: the attempt's wait budget (half the timeout,
          // 2000 ms) covers one hold at the load ceiling; a heavier
          // stretch defers the attempt and the retry window re-fires. The
          // serialized queue and one worst-case stranding (this shape's
          // claim TTL is 9000 ms) are carried by the retry window — see
          // the ladder arithmetic at the constants.
          timeoutMs: 4000,
          retries: CHILD_RETRIES,
          retryGapMs: CHILD_RETRY_GAP_MS,
          deadlineMs: CHILD_DEADLINE_MS,
        }),
      );
    }
    // Readiness first: the ready wait carries the startup budget, so the
    // runner budget below only has to cover execution. The staggered
    // release keeps the race real — the arrivals still land inside each
    // other's seat holds.
    const readiness = await waitForReady(children, ctrlDir, READY_BUDGET_MS);
    await releaseChildren(children, ctrlDir);
    const results = await allSettledOrTimeout(children, RUNNER_BUDGET_MS);
    const events = readEvents(eventsFile);
    const starts = events.filter((e) => e.ev === "start");
    const peak = peakConcurrency(events);
    const summaries = results.map(childSummary);
    dumpSeatGateDiagnostics(children, results, events, peak, readiness);
    expect(readiness.every((r) => r.ready)).toBe(true);
    expect(starts.length).toBe(K);
    expect(peak).toBeLessThanOrEqual(1);
    for (const s of summaries) {
      expect(s.passDone).toBe(true);
      expect(s.modelCalls).toBe(1);
    }
    expect(results.every((r) => r.code === 0)).toBe(true);
    // Non-vacuity: the peak bound only guards something if the gate
    // actually serialized real arrivals — at least one child must have
    // waited at the seat, not strolled into an empty one.
    const waits = summaries
      .map((s) => observedWaitMs(s))
      .filter((w): w is number => w !== null);
    expect(Math.max(...waits)).toBeGreaterThanOrEqual(MIN_OBSERVED_WAIT_MS);
  }, 45_000);

  test("N=0 leaves the seat unbounded — today's behavior at peak concurrency K", async () => {
    const K = 3;
    const children: ChildHandle[] = [];
    for (let i = 0; i < K; i++) {
      children.push(
        spawnChild(root, eventsFile, ctrlDir, {
          sid: `ses-open-${i}`,
          holdMs: 800,
          limit: "0",
          timeoutMs: 4000,
        }),
      );
    }
    const readiness = await waitForReady(children, ctrlDir, READY_BUDGET_MS);
    await releaseChildren(children, ctrlDir);
    // The runner budget stays below the test timeout: a hung child gets
    // killed and named in the report before the test itself can die and
    // tear the store root down mid-diagnostics.
    const results = await allSettledOrTimeout(children, RUNNER_BUDGET_MS);
    const events = readEvents(eventsFile);
    const starts = events.filter((e) => e.ev === "start");
    const peak = peakConcurrency(events);
    dumpSeatGateDiagnostics(children, results, events, peak, readiness);
    expect(readiness.every((r) => r.ready)).toBe(true);
    expect(starts.length).toBe(K);
    // The unlimited arm is the regression's other half: a gate that
    // bounds at N=0 has not just mis-tuned, it has stopped being opt-out.
    expect(peak).toBe(K);
    expect(results.every((r) => r.code === 0)).toBe(true);
    for (const r of results) {
      expect(childSummary(r).passDone).toBe(true);
    }
  }, 45_000);

  test("different model refs under one store root share the one seat", async () => {
    // The owner's named case: a person may run dual models for one
    // session, and the plugin still must not use more than one seat at a
    // time. The key is a constant — model-independent — so children on
    // DIFFERENT model refs queue behind each other exactly like children
    // on the same ref.
    const K = 3;
    const models = ["fake/alpha", "fake/beta", "fake/gamma"];
    const children: ChildHandle[] = [];
    for (let i = 0; i < K; i++) {
      children.push(
        spawnChild(root, eventsFile, ctrlDir, {
          sid: `ses-refs-${i}`,
          model: models[i],
          holdMs: 400,
          // Same retry window as the N=1 shape: the seat is one for every
          // model ref, so the queue-and-stranding arithmetic is identical.
          timeoutMs: 4000,
          retries: CHILD_RETRIES,
          retryGapMs: CHILD_RETRY_GAP_MS,
          deadlineMs: CHILD_DEADLINE_MS,
        }),
      );
    }
    const readiness = await waitForReady(children, ctrlDir, READY_BUDGET_MS);
    await releaseChildren(children, ctrlDir);
    // The runner budget stays below the test timeout: a hung child gets
    // killed and named in the report before the test itself can die and
    // tear the store root down mid-diagnostics.
    const results = await allSettledOrTimeout(children, RUNNER_BUDGET_MS);
    const events = readEvents(eventsFile);
    const peak = peakConcurrency(events);
    const summaries = results.map(childSummary);
    dumpSeatGateDiagnostics(children, results, events, peak, readiness);
    expect(readiness.every((r) => r.ready)).toBe(true);
    expect(peak).toBeLessThanOrEqual(1);
    // Every child still completed: the gate serializes, it does not drop.
    expect(results.every((r) => r.code === 0)).toBe(true);
    for (const s of summaries) {
      expect(s.passDone).toBe(true);
      expect(s.modelCalls).toBe(1);
    }
    // And the three model refs really were different — the measurement is
    // about refs, not three copies of one ref.
    const startModels = new Set(
      events.filter((e) => e.ev === "start").map((e) => e.model),
    );
    expect(startModels.size).toBe(K);
    // Non-vacuity: the peak bound only guards something if the gate
    // actually serialized real arrivals — at least one child must have
    // waited at the seat, not strolled into an empty one.
    const waits = summaries
      .map((s) => observedWaitMs(s))
      .filter((w): w is number => w !== null);
    expect(Math.max(...waits)).toBeGreaterThanOrEqual(MIN_OBSERVED_WAIT_MS);
  }, 45_000);

  test("a holder killed mid-model-call frees the seat within the claim TTL, never before", async () => {
    // The crashed-holder bound: the request timeout is 250 ms here, so the
    // claim TTL is 250 + 5000 ms. The sibling's admission must land in
    // [TTL - slack, TTL + retry slack]: before the lower bound the gate
    // reaped a LIVE claim (the seat runs 2 under real stacking); after
    // the upper bound the gate is wedged by a dead process.
    const REQUEST_TIMEOUT_MS = 250;
    const TTL_MS = REQUEST_TIMEOUT_MS + 5_000;
    // Both children spawn up front; only the release is sequential. The
    // crash holder carries the re-fire window (see the constants): without
    // it its single turn-end pass is one coin flip against the gate db's
    // read locks, and one deferral under pressure leaves the holder with
    // no trigger of its own — the admission event below would never fire.
    const crasher = spawnChild(root, eventsFile, ctrlDir, {
      sid: "ses-crash-holder",
      holdMs: 1_500,
      timeoutMs: REQUEST_TIMEOUT_MS,
      // Die mid-call: no cleanup, no release, no end event — the claim is
      // orphaned for the TTL to reap.
      crashAfterMs: 50,
      retries: CRASH_HOLDER_RETRIES,
      retryGapMs: CRASH_HOLDER_RETRY_GAP_MS,
      deadlineMs: CRASH_HOLDER_DEADLINE_MS,
    });
    const sibling = spawnChild(root, eventsFile, ctrlDir, {
      sid: "ses-retry-sibling",
      holdMs: 100,
      timeoutMs: REQUEST_TIMEOUT_MS,
      retries: 20,
      retryGapMs: 300,
      deadlineMs: 8_000,
    });
    const children = [crasher, sibling];
    const readiness = await waitForReady(children, ctrlDir, READY_BUDGET_MS);
    // Sequential release: the crash holder goes first and alone. The
    // sibling is released only after the crash holder is admitted and
    // killed, so the sibling's first admission attempt always meets the
    // orphaned claim — the TTL bound's ordering (sibling after crasher)
    // is guaranteed by the harness, not assumed from the spawn schedule.
    await releaseChildren([crasher], ctrlDir);
    // Condition wait — the crash holder's admission event: the start line
    // appended when its model call begins. The wait ends the moment the
    // event exists, however long that takes. Two deterministic terminators
    // precede the outer bound: the child settling without the event (its
    // re-fire window exhausted — a named failure carrying the child's
    // exit), and the bound itself (a child alive but never firing: a
    // genuine hang).
    let startA: SeatEvent | undefined;
    const startBoundAt = Date.now() + CRASH_START_BOUND_MS;
    for (;;) {
      startA = readEvents(eventsFile).find(
        (e) => e.sid === "ses-crash-holder" && e.ev === "start",
      );
      if (startA || crasher.settled || Date.now() >= startBoundAt) break;
      await sleep(25);
    }
    if (!startA) {
      // The crash holder never admitted. Kill AND await BOTH children
      // before teardown — a sibling left running writes into the store
      // root this test's afterEach removes. Dump with the attribution
      // material this test owes even when the crash never happens, and
      // fail by name instead of running the test timeout out.
      crasher.proc.kill("SIGKILL");
      sibling.proc.kill("SIGKILL");
      const [deadResult, siblingResult] = await Promise.all([
        crasher.done,
        sibling.done,
      ]);
      const evs = readEvents(eventsFile);
      dumpSeatGateDiagnostics(
        children,
        [deadResult, siblingResult],
        evs,
        peakConcurrency(evs),
        readiness,
      );
      if (crasher.settled) {
        throw new Error(
          `crash-holder exited (code ${deadResult.code}, signal ${deadResult.signal}) without reaching its model call — its ${CRASH_HOLDER_DEADLINE_MS}ms re-fire window expired under admission pressure`,
        );
      }
      throw new Error(
        `crash-holder admission never fired within ${CRASH_START_BOUND_MS}ms of release — the child is alive but never started a model call`,
      );
    }
    crasher.proc.kill("SIGKILL");
    const crashResult = await crasher.done;
    // A SIGKILLed child exits on a signal, not a code; what matters is
    // that it died while holding, before its hold could finish.
    expect(crashResult.code === null || crashResult.code !== 0).toBe(true);
    expect(
      readEvents(eventsFile).some(
        (e) => e.sid === crasher.sid && e.ev === "end",
      ),
    ).toBe(false);

    // The sibling's release is the last step of the crasher's teardown:
    // its first admission attempt then meets the orphaned claim, and its
    // retry window spans the stranding to the TTL reap.
    await releaseChildren([sibling], ctrlDir);
    // Condition wait — the sibling's completion. The sibling exits on its
    // own deterministic path (its deadline, anchored to its release, cuts
    // the retry loop; then cleanup, summary, exit); the wait ends on that
    // exit. The bound fires only on a genuine hang (a frozen child): the
    // helper kills the child, awaits it, and returns a placeholder so the
    // assertions and dump below still run. The sibling retries through
    // the turn-cadence trigger: the idle trigger's cooldown was recorded
    // at fire time and is not refunded, so cadence — no time cooldown,
    // the counter is the cadence — is the retry path a real session would
    // take.
    const results = await allSettledOrTimeout(
      [sibling],
      SIBLING_RUNNER_BUDGET_MS,
    );
    // Both children in one dump: the crasher's exit and the sibling's claim
    // timeline are the two halves of the story a timing failure here tells.
    const crashEvents = readEvents(eventsFile);
    dumpSeatGateDiagnostics(
      children,
      [crashResult, results[0]],
      crashEvents,
      peakConcurrency(crashEvents),
      readiness,
    );
    expect(readiness.every((r) => r.ready)).toBe(true);
    const summary = childSummary(
      results[0] as { code: number | null; out: string },
    );
    expect(summary.passDone).toBe(true);
    expect(summary.modelCalls).toBe(1);

    const startB = readEvents(eventsFile).find(
      (e) => e.sid === sibling.sid && e.ev === "start",
    );
    expect(startB).toBeDefined();
    const deltaMs = (startB as SeatEvent).ts - startA.ts;
    // Never before the claim could have expired: a live claim (even an
    // orphaned one) is the bound, and reaping it early is the rot.
    expect(deltaMs).toBeGreaterThanOrEqual(TTL_MS - 300);
    // And never wedged: the next admission after expiry takes it.
    expect(deltaMs).toBeLessThanOrEqual(TTL_MS + 2_500);
  }, 90_000);
});
