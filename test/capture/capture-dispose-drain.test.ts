// Disposal awaits admitted work; request deadlines protect against hung hosts.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { type Fields, parseLine } from "../../src/core/logfmt/format.ts";
import { resetState } from "../../src/core/state.ts";
import { evidenceDir } from "../../src/core/config/paths.ts";
import { setRepoScope } from "../../src/identity/repokey.ts";
import { resetCaptureCooldowns } from "../../src/index.ts";
import { loadAll } from "../../src/store/files/load.ts";
import { isActive } from "../../src/store/model/predicates.ts";
import { safeErrorMessage } from "../../src/telemetry/record.ts";
import { type LoadedPlugin, loadPlugin } from "../harness.ts";
import { sleep } from "../helpers/logfmt.ts";
import { removeStore } from "../helpers/remove-store.ts";

let root: string;
let plugin: LoadedPlugin | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-211-dispose-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  process.env.OPENCODE_COMMANDS_DIR = join(root, "commands");
  mkdirSync(join(root, "repo"), { recursive: true });
  resetState();
  resetCaptureCooldowns();
  setRepoScope(null);
});

afterEach(async () => {
  await plugin?.cleanup();
  plugin = undefined;
  resetState();
  resetCaptureCooldowns();
  setRepoScope(null);
  delete process.env.OPENCODE_MEMORY_DIR;
  delete process.env.OPENCODE_COMMANDS_DIR;
  removeStore(root);
});

async function waitFor(cond: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await sleep(5);
  }
}

/**
 * The same, for a condition that needs an async read. Positive assertions
 * must WAIT for the effect, never guess a fixed sleep: under --parallel every
 * suite file shares one event loop, so a gate-plus-write chain that lands in
 * single-digit ms idle can stretch past 150 ms on a loaded runner. A 400 ms
 * loop-hog inside a 150 ms sleep reproduced the hosted-Windows `0 rows`
 * failure of the promotion control exactly.
 */
async function waitForAsync(
  cond: () => Promise<boolean>,
  timeoutMs = 10_000,
): Promise<void> {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await sleep(5);
  }
}

/** A generate call the test holds open, then releases after disposal. */
function parked(): { promise: Promise<void>; release: () => void } {
  const box = { promise: Promise.resolve(), release: () => {} };
  box.promise = new Promise<void>((resolve) => {
    box.release = resolve;
  });
  return box;
}

// Grounded so the canned candidate really would promote: the point of the
// first test is that NO row lands, which is only evidence when a row was
// available to land.
const CANDIDATE = JSON.stringify([
  {
    type: "context",
    scope: "batch",
    content: "The nightly archive job keeps fourteen days of tarballs.",
    status: "settled",
  },
]);

// A pre-compaction transcript thick enough to mine (>=200 chars).
function thickMessages(): unknown[] {
  return [
    {
      role: "user",
      content:
        "We finished the archive change. Remember that the nightly archive job keeps fourteen " +
        "days of tarballs, and the batch importer respects the staging rate limit of 120 " +
        "requests per minute per key as of October 2026, which matters for the importer.",
    },
    {
      role: "assistant",
      content:
        "Got it: fourteen days of tarballs in the nightly archive, and I will respect the " +
        "120 requests per minute staging limit while wiring the batch importer tooling.",
    },
  ];
}

async function ground(loaded: LoadedPlugin, sessionID: string): Promise<void> {
  await loaded["tool.execute.after"](
    { tool: "read", sessionID, callID: "C1", args: { filePath: "x.ts" } },
    { title: "read", output: "content", metadata: {} },
  );
}

function capturedRows() {
  return loadAll().then((rows) =>
    rows.filter(
      (r) => isActive(r) && r.tags?.includes("auto-capture") === true,
    ),
  );
}

/**
 * The day files this test's own store holds, oldest first. Pinned to `root`
 * rather than to `OPENCODE_MEMORY_DIR`: that variable is process-global and a
 * reader that follows it can be sent to another store, where it would measure
 * nothing and still report clean. Every file in the directory rather than
 * today's only, so a UTC midnight rollover mid-test cannot move the evidence
 * out from under a read.
 */
function ownEvidenceFiles(): string[] {
  const dir = join(root, "memory", "evidence");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.endsWith(".logfmt"))
    .sort()
    .map((n) => join(dir, n));
}

/** Every evidence byte the test's own store holds, in append order. */
function evidenceBytes(): Buffer {
  return Buffer.concat(ownEvidenceFiles().map((f) => readFileSync(f)));
}

/**
 * The bytes appended to the test's own store after `mark` was taken, as raw
 * text: `ev=… ts=… sid=…` lines, unfiltered. Disposal is bounded by taking the
 * mark when `cleanup()` resolves — from that instant the caller may remove the
 * store — and asserting nothing was appended. A clock cannot bound this: `ts`
 * is millisecond resolution, so a line the passing run wrote and a mark taken
 * in the same millisecond are indistinguishable, while the bytes are. The
 * return value is the text itself so a failure names the receipts it saw
 * instead of only that there were some.
 */
function appendedSince(mark: Buffer): string {
  const now = evidenceBytes();
  if (!now.subarray(0, mark.length).equals(mark)) {
    // The store changed BELOW the mark: truncation or a rewrite, the same
    // breach of "nothing after disposal", and the whole file is the evidence.
    return `evidence store changed before the mark:\n${now.toString("utf8")}`;
  }
  return now.subarray(mark.length).toString("utf8");
}

/**
 * The same pinned store, parsed: for the assertions that a receipt DID land.
 */
function ownEvidenceLog(): Fields[] {
  return ownEvidenceFiles()
    .flatMap((f) => readFileSync(f, "utf8").split("\n"))
    .filter(Boolean)
    .map((l) => parseLine(l))
    .filter((f): f is Fields => f !== null);
}

test("request timeout during compaction prevents late answers reaching the write gate", async () => {
  const loaded = await loadPlugin(root, {
    autoCapture: true,
    captureModel: "fake/model",
    captureRequestTimeoutMs: 1000,
  });
  plugin = loaded;
  const sid = "ses-dispose";
  await ground(loaded, sid);
  const park = parked();
  loaded.capture.generate.park = park.promise;
  loaded.capture.generate.response = CANDIDATE;
  await loaded.sessionHooks.compaction?.({
    sessionID: sid,
    system: [],
    messages: thickMessages(),
  });
  await waitFor(() => loaded.capture.generate.calls.length === 1);

  await loaded.cleanup();
  const mark = evidenceBytes(); // the disposal bound, in bytes
  park.release(); // the pass wakes AFTER disposal
  await sleep(100);

  expect(await capturedRows()).toEqual([]);
  expect(appendedSince(mark)).toBe("");
});

test("control: the same pass with no disposal does promote (so the check is what stops it)", async () => {
  const loaded = await loadPlugin(root, {
    autoCapture: true,
    captureModel: "fake/model",
    captureRequestTimeoutMs: 1000,
  });
  plugin = loaded;
  const sid = "ses-alive";
  await ground(loaded, sid);
  loaded.capture.generate.response = CANDIDATE;
  await loaded.sessionHooks.compaction?.({
    sessionID: sid,
    system: [],
    messages: thickMessages(),
  });
  await waitFor(() => loaded.capture.generate.calls.length === 1);
  await waitForAsync(async () => (await capturedRows()).length === 1);

  const rows = await capturedRows();
  expect(rows.length).toBe(1);
  expect(rows[0]?.content).toContain("fourteen days of tarballs");
});

test("a pass that already holds its answer is drained, not abandoned", async () => {
  const loaded = await loadPlugin(root, {
    autoCapture: true,
    captureModel: "fake/model",
    captureRequestTimeoutMs: 1000,
  });
  plugin = loaded;
  const sid = "ses-survive";
  await ground(loaded, sid);
  const park = parked();
  loaded.capture.generate.park = park.promise;
  loaded.capture.generate.response = CANDIDATE;
  await loaded.sessionHooks.compaction?.({
    sessionID: sid,
    system: [],
    messages: thickMessages(),
  });
  await waitFor(() => loaded.capture.generate.calls.length === 1);
  park.release();
  // `capture_cost` is the first line written after `generate.text` resolves and
  // before the gate, so its presence puts the pass inside the drain window
  // rather than leaving the release-to-cleanup ordering to chance.
  await waitFor(() =>
    ownEvidenceLog().some((l) => String(l.ev) === "capture_cost"),
  );

  await loaded.cleanup();

  // Deliberately no sleep first: on the CLI, cleanup resolving is the last
  // moment the store is guaranteed to exist. A pass that needs more than the
  // drain has lost, and this test must fail for that too.
  const rows = await capturedRows();
  expect(rows.length).toBe(1);
  expect(rows[0]?.content).toContain("fourteen days of tarballs");
  // The gate really ran, rather than a row appearing by some other route.
  // `write_promoted` is the gate's own line; the trigger-qualified receipt is
  // `auto_capture_compaction_promoted` here, not `auto_capture_promoted`.
  expect(ownEvidenceLog().some((l) => l.ev === "write_promoted")).toBe(true);
  expect(ownEvidenceLog().some((l) => l.ev === "capture_lag")).toBe(true);
});

test("a queued turn-end event is discarded when cleanup aborts before dispatch", async () => {
  const loaded = await loadPlugin(root, {
    autoCapture: true,
    captureModel: "fake/model",
    captureRequestTimeoutMs: 1000,
  });
  plugin = loaded;
  await waitFor(() => loaded.capture.events.subscribeCalls === 2);

  // The fake iterator yields queued events before honoring abort. Queue and
  // abort in the same turn, before the subscription can consume the event.
  loaded.capture.events.push({
    type: "session.execution.succeeded",
    data: { sessionID: "ses-queued-at-disposal" },
  });
  await loaded.cleanup();
  await setImmediate();

  expect(ownEvidenceLog().some((line) => line.ev === "auto_capture_seen")).toBe(
    false,
  );
  expect(loaded.capture.context.calls).toEqual([]);
});

test("request timeout during the context read prevents generation and late receipts", async () => {
  const loaded = await loadPlugin(root, {
    autoCapture: true,
    captureModel: "fake/model",
    captureRequestTimeoutMs: 1000,
  });
  plugin = loaded;
  loaded.capture.context.messages = thickMessages();
  const park = parked();
  loaded.capture.context.park = park.promise;
  loaded.capture.generate.response = "[]";
  await waitFor(() => loaded.capture.events.subscribeCalls === 2);
  loaded.capture.events.push({
    type: "session.execution.succeeded",
    data: { sessionID: "ses-ctx-dead" },
  });
  await waitFor(() => loaded.capture.context.calls.length === 1);

  await loaded.cleanup();
  const mark = evidenceBytes(); // the disposal bound, in bytes
  park.release(); // the context read resolves AFTER disposal
  await sleep(100);

  expect(loaded.capture.generate.calls.length).toBe(0);
  expect(appendedSince(mark)).toBe("");
});

test("compaction provider rejection after request timeout cannot append after disposal", async () => {
  const loaded = await loadPlugin(root, {
    autoCapture: true,
    captureModel: "fake/model",
    captureRequestTimeoutMs: 1000,
  });
  plugin = loaded;
  const sid = "ses-compact-dead";
  await ground(loaded, sid);
  const park = parked();
  loaded.capture.generate.park = park.promise;
  loaded.capture.generate.throws = new Error("model gone");
  await loaded.sessionHooks.compaction?.({
    sessionID: sid,
    system: [],
    messages: thickMessages(),
  });
  await waitFor(() => loaded.capture.generate.calls.length === 1);

  await loaded.cleanup();
  const mark = evidenceBytes(); // the disposal bound, in bytes
  park.release(); // the parked call REJECTS after cleanup returned
  await sleep(100);

  expect(appendedSince(mark)).toBe("");
});

// The receipt itself stays: a compaction failure with a live plugin is exactly
// the invisible-failure class the receipt exists for, so suppressing it
// to teardown and nothing else.
test("control: a compaction failure with no disposal still reports hook_error", async () => {
  const loaded = await loadPlugin(root, {
    autoCapture: true,
    captureModel: "fake/model",
    captureRequestTimeoutMs: 1000,
  });
  plugin = loaded;
  const sid = "ses-compact-alive";
  await ground(loaded, sid);
  loaded.capture.generate.throws = new Error("model gone");
  await loaded.sessionHooks.compaction?.({
    sessionID: sid,
    system: [],
    messages: thickMessages(),
  });
  await waitFor(() => loaded.capture.generate.calls.length === 1);
  await waitForAsync(async () =>
    ownEvidenceLog().some((l) => l.ev === "hook_error"),
  );

  const errors = ownEvidenceLog().filter((l) => l.ev === "hook_error");
  expect(errors.length).toBe(1);
  expect(String(errors[0]?.hook)).toContain("compaction");
});

test("idle provider rejection after request timeout cannot append after disposal", async () => {
  const loaded = await loadPlugin(root, {
    autoCapture: true,
    captureModel: "fake/model",
    captureRequestTimeoutMs: 1000,
  });
  plugin = loaded;
  loaded.capture.context.messages = thickMessages();
  const park = parked();
  loaded.capture.generate.park = park.promise;
  loaded.capture.generate.throws = new Error("model gone");
  await waitFor(() => loaded.capture.events.subscribeCalls === 2);
  loaded.capture.events.push({
    type: "session.execution.succeeded",
    data: { sessionID: "ses-idle-dead" },
  });
  await waitFor(() => loaded.capture.generate.calls.length === 1);

  await loaded.cleanup();
  const mark = evidenceBytes(); // the disposal bound, in bytes
  park.release(); // the parked call throws AFTER disposal
  await sleep(100);

  // No auto_capture_refused, no capture_lag, nothing at all after cleanup.
  expect(appendedSince(mark)).toBe("");
});

test("cleanup awaits a slow unanswered capture beyond both former teardown bounds", async () => {
  const loaded = await loadPlugin(root, {
    autoCapture: true,
    captureModel: "fake/model",
    captureRequestTimeoutMs: 10_000,
  });
  plugin = loaded;
  const sid = "slow-capture";
  await ground(loaded, sid);
  const park = parked();
  loaded.capture.generate.park = park.promise;
  loaded.capture.generate.response = CANDIDATE;
  await loaded.sessionHooks.compaction?.({
    sessionID: sid,
    system: [],
    messages: thickMessages(),
  });
  await waitFor(() => loaded.capture.generate.calls.length === 1);
  let disposed = false;
  const cleanup = Promise.resolve(loaded.cleanup()).then(() => {
    disposed = true;
  });
  try {
    await sleep(1700);
    expect(disposed).toBe(false);
  } finally {
    park.release();
    await cleanup;
  }
  expect((await capturedRows()).map((r) => r.content)).toEqual([
    "The nightly archive job keeps fourteen days of tarballs.",
  ]);
  expect(
    ownEvidenceLog()
      .filter((l) => l.ev === "auto_capture_finish")
      .map((l) => l.reason),
  ).toEqual(["completed"]);
  const mark = evidenceBytes();
  await sleep(50);
  expect(appendedSince(mark)).toBe("");
});

test("dispose of an idle instance completes when the store root becomes refused", async () => {
  const loaded = await loadPlugin(root, {
    autoCapture: true,
    captureModel: "fake/model",
  });
  plugin = loaded;
  const configured = process.env.OPENCODE_MEMORY_DIR;
  const warnings: string[] = [];
  const warn = spyOn(console, "warn").mockImplementation(
    (...args: unknown[]) => {
      warnings.push(args.join(" "));
    },
  );
  try {
    // The heartbeat's existence check resolves the store root, so a root
    // refused at dispose time must not turn cleanup into a rejection.
    process.env.OPENCODE_MEMORY_DIR = "oops";
    await loaded.cleanup();
    plugin = undefined;
  } finally {
    warn.mockRestore();
    process.env.OPENCODE_MEMORY_DIR = configured;
  }
  expect(
    warnings.some(
      (line) =>
        line.includes("auto-capture dispose heartbeat failed") &&
        line.includes("must be an absolute path"),
    ),
  ).toBe(true);
});

test("dispose names a long refused store root within the mirrored error bound", async () => {
  const loaded = await loadPlugin(root, {
    autoCapture: true,
    captureModel: "fake/model",
  });
  plugin = loaded;
  const configured = process.env.OPENCODE_MEMORY_DIR;
  const warnings: string[] = [];
  const warn = spyOn(console, "warn").mockImplementation(
    (...args: unknown[]) => {
      warnings.push(args.join(" "));
    },
  );
  const prefix =
    "[opencode-self-improvement] auto-capture dispose heartbeat failed (ignored): ";
  // The bound read from the function that applies it, so this test cannot
  // drift from the report path it is describing.
  const cap = safeErrorMessage(new Error("x".repeat(1000))).length;
  try {
    process.env.OPENCODE_MEMORY_DIR = `oops/${"relative".repeat(40)}`;
    await loaded.cleanup();
    plugin = undefined;
  } finally {
    warn.mockRestore();
    process.env.OPENCODE_MEMORY_DIR = configured;
  }
  const line = warnings.find((candidate) => candidate.startsWith(prefix)) ?? "";
  // Both halves of the claim on the surface that carries it: the refusal class
  // is named whatever the configured value's length, and the line stays inside
  // the mirrored bound rather than growing with the value.
  expect(line.startsWith(prefix)).toBe(true);
  expect(line.includes("must be an absolute path")).toBe(true);
  expect(line.length).toBeLessThanOrEqual(prefix.length + cap);
  expect(cap).toBeLessThan(1000);
});

test("dispose of an idle instance completes when the store root is not a directory", async () => {
  const loaded = await loadPlugin(root, {
    autoCapture: true,
    captureModel: "fake/model",
  });
  plugin = loaded;
  const configured = process.env.OPENCODE_MEMORY_DIR;
  const fileRoot = join(root, "not-a-directory");
  writeFileSync(fileRoot, "a file where a store root belongs");
  const warnings: string[] = [];
  const warn = spyOn(console, "warn").mockImplementation(
    (...args: unknown[]) => {
      warnings.push(args.join(" "));
    },
  );
  // Ask the gate what this host does instead of remembering an answer. The
  // heartbeat's own condition is `existsSync(evidenceDir())`, so this call is
  // the same one disposal makes: where it refuses, the wrapped heartbeat owes a
  // trace naming the code it met; where it does not — a win32 host tightens no
  // directory, so resolution succeeds and the gate simply reads false — the
  // heartbeat is legitimately skipped and must not be invented. Either way the
  // invariant under test holds: cleanup completes, and no store is created
  // under a root that cannot hold one.
  process.env.OPENCODE_MEMORY_DIR = fileRoot;
  let refusedHere = true;
  let refusalCode = "";
  try {
    evidenceDir();
    refusedHere = false;
  } catch (err) {
    refusalCode = String((err as NodeJS.ErrnoException).code ?? "");
  }
  try {
    await loaded.cleanup();
    plugin = undefined;
  } finally {
    warn.mockRestore();
    process.env.OPENCODE_MEMORY_DIR = configured;
  }
  const traced = warnings.filter((line) =>
    line.startsWith(
      "[opencode-self-improvement] auto-capture dispose heartbeat failed",
    ),
  );
  if (refusedHere) {
    expect(refusalCode.length > 0).toBe(true);
    expect(traced.length).toBe(1);
    expect(traced[0]).toContain(refusalCode);
  } else {
    expect(traced.length).toBe(0);
  }
  expect(existsSync(join(fileRoot, "evidence"))).toBe(false);
});
