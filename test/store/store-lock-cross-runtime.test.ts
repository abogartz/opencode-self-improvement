// The store's mutex is a SQLite write transaction, and one store is shared by
// processes that do not run the same interpreter: a Pi session locks through
// Node's `node:sqlite`, the harness and its tooling through Bun's, and the
// viewer can be either. The unit suite classifies acquisition errors through
// the shim Bun provides and pins killed-holder release inside one runtime;
// this file drives the boundary itself. Two live processes, ONE lock database,
// `PRAGMA busy_timeout = 0`, both interpreters on both sides:
//
//   - every holder/waiter combination must refuse the waiter immediately with
//     the busy class (low byte 5), and the module's own classifier must agree
//     with what the wire really returned — an assertion on the raw number
//     alone would survive a classifier that forgot how to read that shape;
//   - a holder killed with SIGKILL between BEGIN IMMEDIATE and rollback must
//     release the lock to a fresh waiter from the OTHER runtime;
//   - a connection whose lock file was replaced underneath it must answer with
//     the stale-handle class (low byte 10) and must be classified as stale,
//     not busy — the repair path reopens on that class, and waiting on it
//     would hang a rebuild that is already over.
//
// The children are plain `.mjs` scripts importing only `node:sqlite`, so they
// run unchanged under both interpreters with no loader; this file only spawns
// them and judges what comes back. Lock databases live in fresh absolute
// scratch directories and the children refuse anything else, so a misdirected
// leg can never reach a real memory root.
import { afterAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { isLockContention, isStaleLockHandle } from "../../src/store/lock.ts";

type Interpreter = "bun" | "node";

/** What the child scripts report about a SQLite error, in their own words. */
interface LockReport {
  acquired?: boolean;
  reacquired?: boolean;
  rolledBack?: boolean;
  code: string | null;
  errcode: number | null;
  errno: number | null;
  message?: string;
}

const HOLDER = join(import.meta.dir, "store-lock-holder.mjs");
const WAITER = join(import.meta.dir, "store-lock-waiter.mjs");

/**
 * Node is the interpreter a Pi session really has, and >=22.19.0 is the floor
 * this package declares (`engines.node`) for its `node:sqlite` lock path. An
 * older Node is an environment problem, not a reason to skip.
 */
let nodeResolved: string | undefined;
function nodeBin(): string {
  if (nodeResolved) return nodeResolved;
  const candidates = [process.env.PI_TEST_NODE, Bun.which("node")].filter(
    (n): n is string => Boolean(n),
  );
  for (const node of candidates) {
    const probe = Bun.spawnSync([node, "--version"], { stdout: "pipe" });
    const version = probe.stdout.toString().trim();
    const [major, minor] = version.replace(/^v/, "").split(".").map(Number);
    if (major > 22 || (major === 22 && minor >= 19)) {
      nodeResolved = node;
      return node;
    }
  }
  throw new Error(
    `no Node >=22.19.0 found among ${candidates.join(", ") || "(none on PATH)"} — set PI_TEST_NODE or install a supported Node`,
  );
}

function interpreter(which: Interpreter): string {
  return which === "bun" ? process.execPath : nodeBin();
}

const scratchRoots: string[] = [];
function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "osi-cross-lock-"));
  scratchRoots.push(root);
  return root;
}
afterAll(() => {
  for (const root of scratchRoots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

/** Children get a memory root they could not mistake for a real one. */
function childEnv(dbPath: string): Record<string, string> {
  const root = dirname(dbPath);
  if (!isAbsolute(root))
    throw new Error(
      `lock databases live only in absolute scratch dirs: ${root}`,
    );
  return {
    ...(process.env as Record<string, string>),
    OPENCODE_MEMORY_DIR: root,
  };
}

async function runGuarded(argv: string[], dbPath: string, timeoutMs = 30_000) {
  const proc = Bun.spawn(argv, {
    stdout: "pipe",
    stderr: "pipe",
    env: childEnv(dbPath),
  });
  const killer = setTimeout(() => proc.kill(9), timeoutMs);
  try {
    const [exit, out, err] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { exit, out, err };
  } finally {
    clearTimeout(killer);
  }
}

/** Spawns a holder and resolves only once it has reported the open transaction. */
async function startHolder(
  which: Interpreter,
  dbPath: string,
  holdMs: number,
  probe = false,
) {
  rmSync(`${dbPath}.held`, { force: true });
  const proc = Bun.spawn(
    [
      interpreter(which),
      HOLDER,
      dbPath,
      String(holdMs),
      ...(probe ? ["probe"] : []),
    ],
    { stdout: "pipe", stderr: "pipe", env: childEnv(dbPath) },
  );
  const deadline = Date.now() + 15_000;
  while (!existsSync(`${dbPath}.held`)) {
    if (proc.exitCode !== null) {
      const err = await new Response(proc.stderr).text();
      throw new Error(
        `${which} holder exited ${proc.exitCode} before holding: ${err.trim()}`,
      );
    }
    if (Date.now() > deadline) {
      proc.kill(9);
      throw new Error(`${which} holder never reported the open transaction`);
    }
    await Bun.sleep(5);
  }
  return proc;
}

async function attemptAcquire(
  which: Interpreter,
  dbPath: string,
): Promise<{ exit: number; report: LockReport; err: string }> {
  const r = await runGuarded([interpreter(which), WAITER, dbPath], dbPath);
  let report: LockReport;
  try {
    report = JSON.parse(r.out.trim()) as LockReport;
  } catch {
    throw new Error(
      `${which} waiter (exit ${r.exit}) printed no JSON report: ${r.out || r.err}`,
    );
  }
  return { exit: r.exit, report, err: r.err };
}

// All six live legs share this one database — the combinations are exactly
// "who holds it, who asks", and the answers must not depend on a fresh file.
const DB = join(scratch(), "cross-runtime.lock.sqlite");

const COMBINATIONS: ReadonlyArray<readonly [Interpreter, Interpreter]> = [
  ["bun", "node"],
  ["node", "bun"],
  ["bun", "bun"],
  ["node", "node"],
];

for (const [holderRuntime, waiterRuntime] of COMBINATIONS) {
  test(`a ${holderRuntime} holder refuses a ${waiterRuntime} waiter with the busy class`, async () => {
    const holder = await startHolder(holderRuntime, DB, 60_000);
    try {
      const r = await attemptAcquire(waiterRuntime, DB);
      expect(r.exit, `waiter stderr: ${r.err}`).toBe(7);
      expect(r.report.acquired).toBe(false);
      // The refusal is the raw busy code, read from whichever numeric field
      // this runtime fills, and the module classifies the observed shape as
      // contention — never as a stale handle. Waiting is right here;
      // reopening the database is not.
      const numeric = r.report.errcode ?? r.report.errno;
      expect(numeric).toBeTypeOf("number");
      expect((numeric as number) & 0xff).toBe(5);
      expect(isLockContention(r.report)).toBe(true);
      expect(isStaleLockHandle(r.report)).toBe(false);
    } finally {
      holder.kill(9);
      await holder.exited;
    }
  });
}

for (const [holderRuntime, waiterRuntime] of [
  ["bun", "node"],
  ["node", "bun"],
] as const) {
  test(`a ${holderRuntime} holder killed with SIGKILL releases the lock to a ${waiterRuntime} waiter`, async () => {
    const holder = await startHolder(holderRuntime, DB, 60_000);
    // No ROLLBACK ever runs: the kernel drops the byte-range lock with the
    // holder's handles. A zero-write transaction journals nothing, so there is
    // no recovery to wait for either — the waiter gets one shot at busy
    // timeout zero, and one shot is all it needs.
    holder.kill(9);
    await holder.exited;
    const r = await attemptAcquire(waiterRuntime, DB);
    expect(r.exit, `waiter stderr: ${r.err}`).toBe(0);
    expect(r.report.acquired).toBe(true);
  });
}

for (const holderRuntime of ["node", "bun"] as const) {
  test.skipIf(process.platform === "win32")(
    `a ${holderRuntime} holder whose lock file was replaced underneath it carries the stale-handle class`,
    async () => {
      const root = scratch();
      const db = join(root, "replaced.lock.sqlite");
      // The holder wakes after the short hold and retries BEGIN IMMEDIATE on
      // the SAME connection (the probe). Rebuilding the directory while it
      // sleeps means the handle outlived its file: the retry answers with an
      // I/O error whose class must be the reopen trigger. Windows refuses the
      // delete under a live handle outright — the same platform boundary the
      // unit suite draws here.
      const holder = await startHolder(holderRuntime, db, 400, true);
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root, { recursive: true });
      await holder.exited;
      const probePath = `${db}.probe`;
      if (!existsSync(probePath))
        throw new Error("the holder exited without writing its probe line");
      const report = JSON.parse(readFileSync(probePath, "utf8")) as LockReport;
      expect(report.reacquired).toBe(false);
      const numeric = report.errcode ?? report.errno;
      expect(numeric).toBeTypeOf("number");
      expect((numeric as number) & 0xff).toBe(10);
      // The store's reopen-on-stale path reads the class off this shape. If
      // the classifier stops seeing it, every later write against a rebuilt
      // store fails instead of recovering, so the agreement is the pin.
      expect(isStaleLockHandle(report)).toBe(true);
      expect(isLockContention(report)).toBe(false);
    },
  );
}
