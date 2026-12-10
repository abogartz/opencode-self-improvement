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

interface ChildHandle {
  sid: string;
  out: string;
  done: Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    out: string;
  }>;
  proc: ReturnType<typeof spawn>;
}

function spawnChild(
  root: string,
  eventsFile: string,
  env: ChildEnv,
): ChildHandle {
  const child = spawn("bun", [childScript], {
    cwd: repoRoot,
    env: {
      ...process.env,
      OPENCODE_MEMORY_DIR: join(root, "memory"),
      OPENCODE_COMMANDS_DIR: join(root, "commands"),
      OSI_CHILD_SID: env.sid,
      OSI_CHILD_EVENTS: eventsFile,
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
  return { sid: env.sid, out, done, proc: child };
}

function childSummary(result: { out: string }): Record<string, unknown> {
  const line = result.out
    .trim()
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .pop();
  return line ? (JSON.parse(line) as Record<string, unknown>) : {};
}

async function waitForEvent(
  eventsFile: string,
  predicate: (e: SeatEvent) => boolean,
  timeoutMs: number,
): Promise<SeatEvent> {
  const start = Date.now();
  for (;;) {
    const hit = readEvents(eventsFile).find(predicate);
    if (hit) return hit;
    if (Date.now() - start > timeoutMs)
      throw new Error(`waitForEvent timed out after ${timeoutMs}ms`);
    await sleep(25);
  }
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
          children: results.map((r, i) => ({
            sid: children[i]?.sid,
            code: r.code,
            signal: r.signal,
            outTail: r.out.slice(-300),
          })),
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

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-seat-gate-xp-"));
  eventsFile = join(root, "seat-events.jsonl");
  mkdirSync(join(root, "memory"), { recursive: true });
  mkdirSync(join(root, "commands"), { recursive: true });
  mkdirSync(join(root, "repo"), { recursive: true });
});

afterEach(() => {
  removeStore(root);
});

describe("cross-process seat gate", () => {
  test("N=1 keeps three processes on one seat at peak concurrency 1 without dropping a pass", async () => {
    const K = 3;
    const children: ChildHandle[] = [];
    for (let i = 0; i < K; i++) {
      children.push(
        spawnChild(root, eventsFile, {
          sid: `ses-gate-${i}`,
          // The default limit: no OSI_CHILD_LIMIT, the gate is on at 1.
          holdMs: 400,
          // The wait budget (half the request timeout) must outlast the
          // serialized queue: three 400 ms holds plus backoff overshoot
          // still fit the 2000 ms budget a pass waits with.
          timeoutMs: 4000,
          // Budget ladder: the child self-exits at 15 s (naming itself in
          // the summary), the runner kills and reports at 20 s, the test
          // timeout is 30 s — so a hung child is always reported before the
          // test dies and its store root gets torn down mid-diagnostics.
          deadlineMs: 15_000,
        }),
      );
      // Stagger so all K passes are inside the seat hold window together.
      if (i < K - 1) await sleep(150);
    }
    // The runner budget stays below the test timeout: a hung child gets
    // killed and named in the report before the test itself can die and
    // tear the store root down mid-diagnostics.
    const results = await allSettledOrTimeout(children, 20_000);
    const events = readEvents(eventsFile);
    const starts = events.filter((e) => e.ev === "start");
    const peak = peakConcurrency(events);
    const summaries = results.map(childSummary);
    dumpSeatGateDiagnostics(children, results, events, peak);
    expect(starts.length).toBe(K);
    expect(peak).toBeLessThanOrEqual(1);
    for (const s of summaries) {
      expect(s.passDone).toBe(true);
      expect(s.modelCalls).toBe(1);
    }
    expect(results.every((r) => r.code === 0)).toBe(true);
  }, 30_000);

  test("N=0 leaves the seat unbounded — today's behavior at peak concurrency K", async () => {
    const K = 3;
    const children: ChildHandle[] = [];
    for (let i = 0; i < K; i++) {
      children.push(
        spawnChild(root, eventsFile, {
          sid: `ses-open-${i}`,
          holdMs: 800,
          limit: "0",
          timeoutMs: 4000,
        }),
      );
      if (i < K - 1) await sleep(150);
    }
    // The runner budget stays below the test timeout: a hung child gets
    // killed and named in the report before the test itself can die and
    // tear the store root down mid-diagnostics.
    const results = await allSettledOrTimeout(children, 20_000);
    const events = readEvents(eventsFile);
    const starts = events.filter((e) => e.ev === "start");
    const peak = peakConcurrency(events);
    dumpSeatGateDiagnostics(children, results, events, peak);
    expect(starts.length).toBe(K);
    // The unlimited arm is the regression's other half: a gate that
    // bounds at N=0 has not just mis-tuned, it has stopped being opt-out.
    expect(peak).toBe(K);
    expect(results.every((r) => r.code === 0)).toBe(true);
    for (const r of results) {
      expect(childSummary(r).passDone).toBe(true);
    }
  }, 30_000);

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
        spawnChild(root, eventsFile, {
          sid: `ses-refs-${i}`,
          model: models[i],
          holdMs: 400,
          timeoutMs: 4000,
        }),
      );
      if (i < K - 1) await sleep(150);
    }
    // The runner budget stays below the test timeout: a hung child gets
    // killed and named in the report before the test itself can die and
    // tear the store root down mid-diagnostics.
    const results = await allSettledOrTimeout(children, 20_000);
    const events = readEvents(eventsFile);
    const peak = peakConcurrency(events);
    dumpSeatGateDiagnostics(children, results, events, peak);
    expect(peak).toBeLessThanOrEqual(1);
    // Every child still completed: the gate serializes, it does not drop.
    expect(results.every((r) => r.code === 0)).toBe(true);
    for (const r of results) {
      const s = childSummary(r);
      expect(s.passDone).toBe(true);
      expect(s.modelCalls).toBe(1);
    }
    // And the three model refs really were different — the measurement is
    // about refs, not three copies of one ref.
    const startModels = new Set(
      events.filter((e) => e.ev === "start").map((e) => e.model),
    );
    expect(startModels.size).toBe(K);
  }, 30_000);

  test("a holder killed mid-model-call frees the seat within the claim TTL, never before", async () => {
    // The crashed-holder bound: the request timeout is 250 ms here, so the
    // claim TTL is 250 + 5000 ms. The sibling's admission must land in
    // [TTL - slack, TTL + retry slack]: before the lower bound the gate
    // reaped a LIVE claim (the seat runs 2 under real stacking); after
    // the upper bound the gate is wedged by a dead process.
    const REQUEST_TIMEOUT_MS = 250;
    const TTL_MS = REQUEST_TIMEOUT_MS + 5_000;
    const crasher = spawnChild(root, eventsFile, {
      sid: "ses-crash-holder",
      holdMs: 1_500,
      timeoutMs: REQUEST_TIMEOUT_MS,
      // Die mid-call: no cleanup, no release, no end event — the claim is
      // orphaned for the TTL to reap.
      crashAfterMs: 50,
    });
    const startA = await waitForEvent(
      eventsFile,
      (e) => e.sid === "ses-crash-holder" && e.ev === "start",
      10_000,
    );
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

    // The sibling retries through the turn-cadence trigger: the idle
    // trigger's cooldown was recorded at fire time and is not refunded,
    // so cadence — no time cooldown, the counter is the cadence — is the
    // retry path a real session would take.
    const sibling = spawnChild(root, eventsFile, {
      sid: "ses-retry-sibling",
      holdMs: 100,
      timeoutMs: REQUEST_TIMEOUT_MS,
      retries: 20,
      retryGapMs: 300,
      deadlineMs: 12_000,
    });
    const results = await allSettledOrTimeout([sibling], 16_000);
    // Both children in one dump: the crasher's exit and the sibling's claim
    // timeline are the two halves of the story a timing failure here tells.
    const crashEvents = readEvents(eventsFile);
    dumpSeatGateDiagnostics(
      [crasher, sibling],
      [crashResult, results[0]],
      crashEvents,
      peakConcurrency(crashEvents),
    );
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
  }, 30_000);
});
