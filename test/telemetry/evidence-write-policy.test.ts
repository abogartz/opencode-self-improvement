// Pins what an evidence write does when it fails, and what survives to report
// it.
//
// The policy:
//   An evidence write is diagnostic telemetry about a feature, not a dependency
//   of it. On the capture path a failed line is counted and dropped; it never
//   throws, so it cannot cancel the pass that wrote it or end the subscription
//   that hands capture every later turn.
//   `record` and `recordSync` keep throwing for every other caller. A viewer
//   edit or a gate refusal that cannot write its audit line is a failed
//   operation the operator must see.
//   The counter is the only channel that can report a broken log — a line about
//   it cannot land either — so `memory_status` reads it from process memory.
//   It is keyed by the raw configured store root (unset or empty names the
//   default store), never by a path re-derived through the resolver, so a root
//   the resolver refuses still has a readable receipt. One store's broken log
//   is not another store's.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetState } from "../../src/core/state.ts";
import { setRepoScope } from "../../src/identity/repokey.ts";
import { resetCaptureCooldowns } from "../../src/index.ts";
import { evidenceDir, memoryRootKey } from "../../src/core/config/paths.ts";
import { guarded } from "../../src/core/hooks.ts";
import { dateStr } from "../../src/core/time.ts";
import {
  droppedEvidenceWrites,
  record,
  recordBestEffort,
  recordCaptureLagBestEffort,
  recordSync,
  recordSyncBestEffort,
  safeErrorMessage,
} from "../../src/telemetry/record.ts";
import { evidenceWriteLines } from "../../src/status/report.ts";
import { type LoadedPlugin, loadPlugin } from "../harness.ts";
import { readEvidenceLog, sleep } from "../helpers/logfmt.ts";
import { removeStore } from "../helpers/remove-store.ts";

let root: string;
let plugin: LoadedPlugin | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-evwrite-"));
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

async function settles(
  cond: () => boolean,
  timeoutMs = 3000,
): Promise<boolean> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) return false;
    await sleep(5);
  }
  return true;
}

/** The day file, created by a first successful write and then made unwritable. */
async function unwritableDayFile(): Promise<string> {
  await record("baseline", {});
  const file = join(evidenceDir(), `${dateStr()}.logfmt`);
  expect(existsSync(file)).toBe(true);
  chmodSync(file, 0o400);
  return file;
}

test("a failed async evidence write is counted and never thrown", async () => {
  const file = await unwritableDayFile();
  try {
    await recordBestEffort("capture_cost", { session: "ses_a" });
    const lost = droppedEvidenceWrites();
    expect(lost?.dropped).toBe(1);
    expect(lost?.lastEvent).toBe("capture_cost");
    // The code a read-only file reports depends on the platform: EACCES on
    // POSIX, EPERM on Windows. Both are the same fact here — the append was
    // refused — so the counter is pinned and the code name is not.
    expect(String(lost?.lastError)).toMatch(/EACCES|EPERM/);
  } finally {
    chmodSync(file, 0o600);
  }
});

test("a failed synchronous evidence write is counted and never thrown", () => {
  mkdirSync(evidenceDir(), { recursive: true });
  const file = join(evidenceDir(), `${dateStr()}.logfmt`);
  writeFileSync(file, "ev=baseline\n");
  chmodSync(file, 0o400);
  try {
    recordSyncBestEffort("auto_capture_start", { trigger: "idle" });
    const lost = droppedEvidenceWrites();
    expect(lost?.dropped).toBe(1);
    expect(lost?.lastEvent).toBe("auto_capture_start");
  } finally {
    chmodSync(file, 0o600);
  }
});

test("a failed lag receipt is counted under the event it writes", async () => {
  const file = await unwritableDayFile();
  try {
    await recordCaptureLagBestEffort("ses_a", 1200, "empty");
    const lost = droppedEvidenceWrites();
    expect(lost?.lastEvent).toBe("capture_lag");
  } finally {
    chmodSync(file, 0o600);
  }
});

test("the strict writer still throws and stays out of the counter", async () => {
  const file = await unwritableDayFile();
  try {
    await expect(record("write_promoted", { mem: "ts" })).rejects.toThrow();
    // The policy lives in the wrappers alone: a strict failure is the caller's
    // own error, not a dropped diagnostic line.
    expect(droppedEvidenceWrites()).toBe(null);
  } finally {
    chmodSync(file, 0o600);
  }
});

test("a failed hook_error mirror increments the shared drop counter once", async () => {
  plugin = await loadPlugin(root, { autoCapture: false });
  const file = await unwritableDayFile();
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await recordBestEffort("capture_cost");
    await guarded("fixture", async () => {
      throw new Error("private hook failure");
    });
    const lost = droppedEvidenceWrites();
    expect(lost).toMatchObject({ dropped: 2, lastEvent: "hook_error" });
    expect(lost?.lastError).toMatch(/EACCES|EPERM/);
    expect(lost?.lastError).not.toContain("private hook failure");
  } finally {
    warn.mockRestore();
    chmodSync(file, 0o600);
  }
});

test("one store's lost writes are not another store's", async () => {
  const file = await unwritableDayFile();
  try {
    await recordBestEffort("capture_cost", {});
    expect(droppedEvidenceWrites()?.dropped).toBe(1);
    const other = mkdtempSync(join(tmpdir(), "osi-evwrite-other-"));
    const previous = process.env.OPENCODE_MEMORY_DIR;
    process.env.OPENCODE_MEMORY_DIR = join(other, "memory");
    try {
      expect(droppedEvidenceWrites()).toBe(null);
    } finally {
      process.env.OPENCODE_MEMORY_DIR = previous;
      removeStore(other);
    }
    expect(droppedEvidenceWrites()?.dropped).toBe(1);
  } finally {
    chmodSync(file, 0o600);
  }
});

test("the report names the loss and states that the log-derived lines under-count", () => {
  expect(evidenceWriteLines(null)).toEqual([]);
  expect(
    evidenceWriteLines({ dropped: 0, lastEvent: "", lastError: "" }),
  ).toEqual([]);
  const rendered = evidenceWriteLines({
    dropped: 3,
    lastEvent: "capture_cost",
    lastError: "EACCES: permission denied, open '/tmp/day.logfmt'",
  }).join("\n");
  expect(rendered).toContain("evidence writes dropped: 3");
  expect(rendered).toContain("capture_cost");
  expect(rendered).toContain("EACCES");
  expect(rendered).toContain("capture kept running");
  // A provider error string is unbounded; the report line is not.
  const long = evidenceWriteLines({
    dropped: 1,
    lastEvent: "capture_lag",
    lastError: "x".repeat(400),
  }).join("\n");
  expect(long).toContain(`${"x".repeat(160)}`);
  expect(long).not.toContain(`${"x".repeat(161)}`);
});

test("a credential-shaped path in a dropped write is scrubbed before it is kept", async () => {
  // The failure text an fs append carries is the path, so a token that ever
  // appeared in a store path would otherwise be rendered by memory_status from
  // process memory. Same scrub as every other mirrored error.
  const token = "sk-AbCdEfGhIjKlMnOpQrSt";
  process.env.OPENCODE_MEMORY_DIR = join(root, token);
  try {
    const file = await unwritableDayFile();
    try {
      await recordBestEffort("capture_cost", { session: "ses_a" });
    } finally {
      chmodSync(file, 0o600);
    }
    const lost = droppedEvidenceWrites();
    expect(lost?.dropped).toBe(1);
    expect(String(lost?.lastError)).not.toContain(token);
    expect(String(lost?.lastError)).toContain("[redacted]");
  } finally {
    process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  }
});

test("the console line and the failure receipt render one failure the same way", async () => {
  const loaded = await loadPlugin(root, {
    autoCapture: true,
    captureModel: "fake/model",
  });
  plugin = loaded;
  loaded.capture.context.messages = [
    {
      role: "user",
      content:
        "We finished the archive change. Remember that the nightly archive job keeps fourteen " +
        "days of tarballs, and the batch importer respects the staging rate limit of 120 " +
        "requests per minute per key, which matters for the importer.",
    },
  ];
  await waitFor(() => loaded.capture.events.subscribeCalls === 2);
  const token = "sk-AbCdEfGhIjKlMnOpQrSt";
  const prefix =
    "[opencode-self-improvement] auto-capture (idle) hook failed (ignored): ";
  const warned: string[] = [];
  const warn = spyOn(console, "warn").mockImplementation(
    (...args: unknown[]) => {
      warned.push(args.map((a) => String(a)).join(" "));
    },
  );
  try {
    loaded.capture.generate.throws = new Error(
      `provider rejected ${token} ${"y".repeat(300)}`,
    );
    loaded.capture.events.push({
      type: "session.execution.succeeded",
      data: { sessionID: "ses-warn" },
    });
    await waitFor(() => loaded.capture.generate.calls.length === 1);
    // Observe both channels before restoring the spy; receipt/console ordering
    // is not part of the rendering contract.
    await waitFor(
      () =>
        warned.some((line) => line.startsWith(prefix)) &&
        readEvidenceLog().some(
          (l) =>
            l.ev === "auto_capture_refused" && l.reason === "capture_threw",
        ),
    );
  } finally {
    warn.mockRestore();
    loaded.capture.generate.throws = undefined;
  }
  const line = warned.find((l) => l.startsWith(prefix)) ?? "";
  const receipt = readEvidenceLog().find(
    (l) => l.ev === "auto_capture_refused" && l.reason === "capture_threw",
  );
  // Neither channel may carry the credential, and neither carries the stack:
  // the message is the only thing either surface renders.
  expect(line).not.toContain(token);
  expect(line).toContain("[redacted]");
  // One computation feeds both, so the console tail and the receipt field are
  // the same string — the cap is whatever that one place applies, here and there.
  expect(line.slice(prefix.length)).toBe(String(receipt?.error));
  expect(String(receipt?.error).length).toBeLessThanOrEqual(200);
});

test("the mirrored failure text is scrubbed, capped and unthrowable", () => {
  const token = "sk-AbCdEfGhIjKlMnOpQrSt";
  const message = safeErrorMessage(
    new Error(`rejected ${token} ${"z".repeat(400)}`),
  );
  expect(message).not.toContain(token);
  expect(message).toContain("[redacted]");
  expect(message.length).toBe(200);
  // A rejection whose own toString throws must not escape the reporter.
  const hostile = {
    toString() {
      throw new Error("toString exploded");
    },
  };
  expect(safeErrorMessage(hostile)).toContain("unprintable object");
  // A Symbol needs no rescue: the explicit conversion handles it.
  expect(safeErrorMessage(Symbol("boom"))).toBe("Symbol(boom)");
});

test("memory_status reports dropped evidence writes after a broken log", async () => {
  const loaded = await loadPlugin(root, {
    autoCapture: true,
    captureModel: "fake/model",
  });
  plugin = loaded;
  loaded.capture.context.messages = [
    {
      role: "user",
      content:
        "We finished the archive change. Remember that the nightly archive job keeps fourteen " +
        "days of tarballs, and the batch importer respects the staging rate limit of 120 " +
        "requests per minute per key, which matters for the importer.",
    },
  ];
  loaded.capture.generate.response = "[]";
  await waitFor(() => loaded.capture.events.subscribeCalls === 2);
  const file = join(evidenceDir(), `${dateStr()}.logfmt`);
  await waitFor(() => existsSync(file), 3000);
  chmodSync(file, 0o400);
  try {
    loaded.capture.events.push({
      type: "session.execution.succeeded",
      data: { sessionID: "ses-broken" },
    });
    await waitFor(() => loaded.capture.generate.calls.length === 1);
    // Give the pass time to reach the receipt that fails after the model call.
    await settles(() => (droppedEvidenceWrites()?.dropped ?? 0) >= 1);
    const report = await loaded.tools.memory_status!.execute({});
    expect(report.content).toContain("evidence writes dropped:");
    expect(report.content).toContain("capture kept running");
  } finally {
    chmodSync(file, 0o600);
  }
});

// The misconfiguration shape: a caller coerces an unset value into the
// environment (a bare `process.env.X = undefined` yields the literal string)
// and the root arrives relative. A relative root resolves against the process
// working directory, so the first write would create the store inside whatever
// checkout the process happened to start in. Driven through the real writer,
// in a real git work tree, with every observed half collected into one defect
// list so a failing run names each broken invariant, not just the first.
test("a relative store root is refused before it writes into a checkout", () => {
  const scratch = mkdtempSync(join(tmpdir(), "osi-relroot-"));
  spawnSync("git", ["init", "-q", "."], { cwd: scratch });
  const previousCwd = process.cwd();
  const previousDir = process.env.OPENCODE_MEMORY_DIR;
  try {
    process.chdir(scratch);
    process.env.OPENCODE_MEMORY_DIR = "undefined";
    let strictError: unknown;
    try {
      recordSync("gate_start", {});
    } catch (err) {
      strictError = err;
    }
    recordSyncBestEffort("gate_start", {});
    const strayDir = existsSync(join(scratch, "undefined"));
    const status = spawnSync("git", ["status", "--porcelain"], {
      cwd: scratch,
      encoding: "utf8",
    }).stdout;
    const defects: string[] = [];
    if (!String(strictError).includes("absolute path"))
      defects.push(
        `strict writer did not refuse: ${String(strictError).slice(0, 80)}`,
      );
    if (!String(strictError).includes('"undefined"'))
      defects.push("the refusal does not name the offending value");
    if (strayDir)
      defects.push("the relative root created ./undefined in the work tree");
    if (status !== "") defects.push(`the work tree is not clean: ${status}`);
    expect(defects).toEqual([]);
  } finally {
    process.chdir(previousCwd);
    process.env.OPENCODE_MEMORY_DIR = previousDir;
    removeStore(scratch);
  }
});

// Receipt readability at a refused root: drop bookkeeping must not re-derive
// the refused root through the resolver, or the throw it exists to absorb
// escapes through its own handler. With the key being the raw configured
// value, the best-effort writer survives the refusal and the counter reports
// it. The message puts its fixed instruction ahead of the configured value, so
// the mirror keeps the part an operator can act on whatever the value's length.
test("the drop receipt stays readable while the store root is refused", () => {
  const previousDir = process.env.OPENCODE_MEMORY_DIR;
  try {
    process.env.OPENCODE_MEMORY_DIR = "relative-store";
    expect(() => recordSyncBestEffort("capture_cost", {})).not.toThrow();
    expect(() => recordSyncBestEffort("auto_capture_start", {})).not.toThrow();
    const lost = droppedEvidenceWrites();
    expect(lost?.dropped).toBe(2);
    expect(lost?.lastEvent).toBe("auto_capture_start");
    expect(String(lost?.lastError)).toContain("absolute path");
    expect(String(lost?.lastError)).toContain(
      "can create store files inside a checkout.",
    );
  } finally {
    process.env.OPENCODE_MEMORY_DIR = previousDir;
  }
});

// The same receipt for a value long enough to overflow the mirror. Before the
// message was ordered instruction-first, this is the case where the receipt
// reported a refusal with no instruction at all, and the short-value test above
// could not see it.
test("the drop receipt keeps the fix instruction for a long refused value", () => {
  const previousDir = process.env.OPENCODE_MEMORY_DIR;
  try {
    process.env.OPENCODE_MEMORY_DIR = `relative-${"y".repeat(300)}`;
    expect(() => recordSyncBestEffort("auto_capture_start", {})).not.toThrow();
    const lost = droppedEvidenceWrites();
    expect(lost?.dropped).toBe(1);
    const mirrored = String(lost?.lastError);
    // Capped, and still actionable: the cap trims the value, not the advice.
    expect(mirrored.length).toBeLessThanOrEqual(200);
    expect(mirrored).toContain("OPENCODE_MEMORY_DIR must be an absolute path");
    expect(mirrored).toContain("can create store files inside a checkout.");
    expect(mirrored).toContain("Refused value:");
  } finally {
    process.env.OPENCODE_MEMORY_DIR = previousDir;
  }
});

// Two spellings of one path are two keys by design, and the split is shown on
// writes rather than inferred from the key function. The roots here are absolute
// so nothing is refused by the guard: they name a path under a regular file, so
// every write fails identically whichever spelling made it, and the count
// recorded under one spelling is simply absent under the other.
test("re-spelling the store root starts a new drop bucket and does not move the old one", () => {
  const scratch = mkdtempSync(join(tmpdir(), "osi-evwrite-spell-"));
  const store = join(scratch, "store");
  mkdirSync(store);
  const fileRoot = join(scratch, "not-a-directory");
  writeFileSync(fileRoot, "a file where a store root belongs");
  const blocked = join(fileRoot, "sub");
  const previousDir = process.env.OPENCODE_MEMORY_DIR;
  try {
    process.env.OPENCODE_MEMORY_DIR = store;
    const firstEvidence = evidenceDir();
    process.env.OPENCODE_MEMORY_DIR = `${store}/.`;
    expect(evidenceDir()).toBe(firstEvidence);
    expect(memoryRootKey()).not.toBe(store);

    process.env.OPENCODE_MEMORY_DIR = blocked;
    expect(() => recordSyncBestEffort("auto_capture_start", {})).not.toThrow();
    expect(droppedEvidenceWrites()?.dropped).toBe(1);

    // Same path, respelled: the loss stays where it was met.
    process.env.OPENCODE_MEMORY_DIR = `${blocked}/.`;
    expect(droppedEvidenceWrites()).toBeNull();

    // And a refused value's losses never report against another root's bucket.
    process.env.OPENCODE_MEMORY_DIR = "refused-relative-spelling-probe";
    expect(() => recordSyncBestEffort("auto_capture_start", {})).not.toThrow();
    expect(droppedEvidenceWrites()?.dropped).toBe(1);
    process.env.OPENCODE_MEMORY_DIR = blocked;
    expect(droppedEvidenceWrites()?.dropped).toBe(1);
  } finally {
    process.env.OPENCODE_MEMORY_DIR = previousDir;
    removeStore(scratch);
  }
});

// The guard's predicate is absoluteness, not work-tree containment: a store
// root deliberately placed inside a live checkout is accepted and written to.
// The refusal message promises nothing about the store living outside any
// repository, and no future containment branch may start doing so silently.
test("an absolute store root inside a live checkout is accepted and written", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "osi-intree-"));
  spawnSync("git", ["init", "-q", "."], { cwd: scratch });
  const inTree = join(scratch, "store");
  const previousDir = process.env.OPENCODE_MEMORY_DIR;
  try {
    process.env.OPENCODE_MEMORY_DIR = inTree;
    await record("audit_fence", {});
    expect(readEvidenceLog().some((l) => l.ev === "audit_fence")).toBe(true);
    expect(droppedEvidenceWrites()).toBe(null);
  } finally {
    process.env.OPENCODE_MEMORY_DIR = previousDir;
    removeStore(scratch);
  }
});
