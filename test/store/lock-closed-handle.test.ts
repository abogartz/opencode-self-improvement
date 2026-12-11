// The handle, not the store: what happens when a connection is closed while
// its own acquisition is still waiting.
//
// An acquisition that backs off under contention has NOT entered a section, and
// this module is allowed to close any connection that is not holding a section
// — `closeAllLockDatabases` on teardown does exactly that, and the LRU cache
// does it on eviction. The retry loop is then left holding a closed database,
// and the failure it raises carries a Node code with no SQLite number at all,
// which is a third class beside "someone holds it" and "the file moved": it is
// repaired by reopening, not by waiting and not by refusing.
//
// Everything here is driven through the module's reachable surface — a rival
// process that really holds the kernel lock, and the exported teardown that
// closes the handle mid-retry — so the classification is proven by the write
// that needed it, not only by a predicate answering for an error object.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeAllLockDatabases,
  heldLockDatabases,
  isClosedLockHandle,
  isLockContention,
  isStaleLockHandle,
  lockDatabaseFor,
  withStoreLock,
} from "../../src/store/lock.ts";
import { childHolder } from "../helpers/hold-cross-process.ts";
import { sleep } from "../helpers/logfmt.ts";
import { removeStore } from "../helpers/remove-store.ts";
import { waitFor, WaitTimeout } from "../helpers/wait-for.ts";

const roots: string[] = [];
function tmp(): string {
  const root = mkdtempSync(join(tmpdir(), "osi-lock-closed-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  closeAllLockDatabases();
  for (const r of roots.splice(0)) removeStore(r);
});

// Poll with an answer rather than an exception: these tests assert on the
// premise itself, so a repair that never happened reads as the premise that
// failed instead of a timeout with no subject. Only the timeout is an answer:
// a predicate that throws still propagates.
async function watch(cond: () => boolean, ms: number): Promise<boolean> {
  try {
    await waitFor(cond, { boundMs: ms });
    return true;
  } catch (err) {
    if (err instanceof WaitTimeout) return false;
    throw err;
  }
}

interface Outcome {
  ok: boolean;
  value?: string;
  message?: string;
}
function settle(promise: Promise<string>): Promise<Outcome> {
  return promise.then(
    (value) => ({ ok: true, value }),
    (err: unknown) => ({
      ok: false,
      message: String((err as Error).message ?? err),
    }),
  );
}

// The budget is far longer than any wait these tests stage, so a refusal that
// arrives early arrives because something refused it, not because the clock ran
// out under a loaded runner.
const BUDGET_MS = 6000;

describe("closed lock handle", () => {
  test("a handle closed under a live retry reconnects and completes the write", async () => {
    const file = join(tmp(), "a.logfmt");
    const dbPath = lockDatabaseFor(file);
    let ran = 0;
    const holder = await childHolder(file);
    const writer = settle(
      withStoreLock(
        file,
        async () => {
          ran++;
          return "section-ran";
        },
        { timeoutMs: BUDGET_MS },
      ),
    );
    let closedUnderRetry = false;
    try {
      // The premise: this writer has a cached connection and cannot begin,
      // because the child holds the lock. Three backoff cycles, so the retry
      // loop is demonstrably in flight before anything is taken away.
      expect(
        await watch(() => heldLockDatabases().includes(dbPath), 3000),
      ).toBe(true);
      await sleep(30);
      closeAllLockDatabases();
      closedUnderRetry = !heldLockDatabases().includes(dbPath);
      // The reconnect is observable before the rival lets go: the writer is
      // still waiting, and what it waits on is a fresh connection.
      expect(
        await watch(() => heldLockDatabases().includes(dbPath), 3000),
      ).toBe(true);
    } finally {
      await holder.release();
    }
    expect(closedUnderRetry).toBe(true);
    expect(await writer).toEqual({ ok: true, value: "section-ran" });
    expect(ran).toBe(1);
  });

  test("genuine contention still backs off, reports the deadline, and never runs the writer", async () => {
    // The closed-handle class must not become a way to treat every failure as
    // repairable. Someone else holding the lock is not a broken connection:
    // waiting is the only correct answer, and waiting past the budget is a
    // refusal the caller hears — never a section that ran unlocked.
    const file = join(tmp(), "busy.logfmt");
    const holder = await childHolder(file);
    const events: string[] = [];
    let ran = 0;
    const started = performance.now();
    let result: Outcome;
    try {
      result = await settle(
        withStoreLock(
          file,
          async () => {
            ran++;
            return "section-ran";
          },
          { timeoutMs: 250, onEvent: (event) => events.push(event) },
        ),
      );
    } finally {
      await holder.release();
    }
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/busy/);
    expect(result.message).not.toMatch(
      /database is not open|store lock unavailable/,
    );
    expect(ran).toBe(0);
    expect(events).toEqual(["timeout"]);
    // The refusal came at the deadline, which is what a waited-out budget looks
    // like; a repair or an early throw would have answered in milliseconds.
    expect(performance.now() - started).toBeGreaterThanOrEqual(240);
    // Nothing was poisoned on the way out: the next writer takes the lock.
    expect(
      await withStoreLock(file, async () => "next", { timeoutMs: BUDGET_MS }),
    ).toBe("next");
  });

  test("a second closed handle after the repair surfaces its code", async () => {
    // Reopening is one-shot per acquisition. Whatever keeps taking the handle
    // away — a teardown in a loop, a store being deleted under a live session —
    // the second failure is reported, code and all, rather than spending the
    // budget reopening forever.
    const file = join(tmp(), "a.logfmt");
    const dbPath = lockDatabaseFor(file);
    let ran = 0;
    const holder = await childHolder(file);
    const writer = settle(
      withStoreLock(
        file,
        async () => {
          ran++;
          return "section-ran";
        },
        { timeoutMs: BUDGET_MS },
      ),
    );
    let reopened = false;
    try {
      expect(
        await watch(() => heldLockDatabases().includes(dbPath), 3000),
      ).toBe(true);
      await sleep(30);
      closeAllLockDatabases();
      reopened = await watch(() => heldLockDatabases().includes(dbPath), 3000);
      // The rival still holds, so the fresh connection is idle in the same
      // wait, and it can be taken away exactly the same way.
      closeAllLockDatabases();
    } finally {
      await holder.release();
    }
    expect(reopened).toBe(true);
    const result = await writer;
    expect(result.ok).toBe(false);
    expect(result.message).toContain("ERR_INVALID_STATE");
    expect(result.message).toContain("store lock unavailable");
    expect(ran).toBe(0);
    // Reported, not wedged: with the rival gone the store writes normally.
    expect(
      await withStoreLock(file, async () => "next", { timeoutMs: BUDGET_MS }),
    ).toBe("next");
  });

  test("an unrelated error surfaced by the repair surfaces instead of looping", async () => {
    // The repair reopens, and the reopen can meet something that is nobody
    // holding the lock and not a closed handle either. It must surface as
    // itself: no busy refusal, no section running unlocked, and no second
    // attempt — the budget is not a licence to retry a vandalised database.
    const file = join(tmp(), "a.logfmt");
    const dbPath = lockDatabaseFor(file);
    let ran = 0;
    const holder = await childHolder(file);
    const started = performance.now();
    const writer = settle(
      withStoreLock(
        file,
        async () => {
          ran++;
          return "section-ran";
        },
        { timeoutMs: BUDGET_MS },
      ),
    );
    try {
      expect(
        await watch(() => heldLockDatabases().includes(dbPath), 3000),
      ).toBe(true);
      await sleep(30);
      // Vandalise the lock database while the retry is in flight, then close
      // the handle: the repair's reopen is what meets the damage.
      writeFileSync(dbPath, "this is not a sqlite database file");
      closeAllLockDatabases();
    } finally {
      await holder.release();
    }
    const result = await writer;
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(
      /not a database|corrupt|malformed|CANTOPEN|IOERR|EACCES|EPERM|EBUSY/i,
    );
    // Neither of the two refusals this loop knows how to repair: the damage was
    // reported as itself.
    expect(result.message).not.toMatch(/busy/);
    expect(result.message).not.toMatch(/database is not open/);
    expect(ran).toBe(0);
    // A refusal, not a loop: an acquisition that reopened repeatedly would have
    // spent the whole budget before answering.
    expect(performance.now() - started).toBeLessThan(BUDGET_MS - 1000);
  });

  test("the closed-handle class stays separate from busy and stale", () => {
    // The predicate table. The behaviours above are driven for real, but the
    // boundary — which class owns which shape — is not scheduling-dependent, so
    // it gets pinned directly: a shape with no number in it belongs to the
    // reopen class alone, and every shape that carries a number keeps the owner
    // it had.
    const shape = (props: Record<string, unknown>) =>
      Object.assign(new Error("boom"), props);
    // Measured on both runtimes: `code` only, no `errcode`, no `errno`.
    const closed = shape({ code: "ERR_INVALID_STATE" });
    expect(isClosedLockHandle(closed)).toBe(true);
    expect(isLockContention(closed)).toBe(false);
    expect(isStaleLockHandle(closed)).toBe(false);
    // Busy family: waited for, never reopened.
    expect(isClosedLockHandle(shape({ code: "SQLITE_BUSY", errno: 5 }))).toBe(
      false,
    );
    expect(
      isClosedLockHandle(shape({ code: "SQLITE_BUSY_RECOVERY", errno: 261 })),
    ).toBe(false);
    expect(isClosedLockHandle({ errcode: 5 })).toBe(false);
    // Stale-handle family: repaired, but by its own recogniser.
    expect(
      isClosedLockHandle(shape({ code: "SQLITE_IOERR_VNODE", errno: 266 })),
    ).toBe(false);
    expect(isClosedLockHandle({ errno: 266 })).toBe(false);
    expect(
      isStaleLockHandle(shape({ code: "SQLITE_IOERR_VNODE", errno: 266 })),
    ).toBe(true);
    // Unrecognised: thrown, with its own code, by every classifier.
    expect(isClosedLockHandle(new Error("boom"))).toBe(false);
    expect(isClosedLockHandle({})).toBe(false);
    expect(isClosedLockHandle(undefined)).toBe(false);
    expect(isClosedLockHandle(shape({ code: "ERR_INVALID_HANDLE" }))).toBe(
      false,
    );
    expect(
      isClosedLockHandle(shape({ code: "SQLITE_READONLY", errcode: 8 })),
    ).toBe(false);
    expect(isClosedLockHandle(shape({ code: 7 }))).toBe(false);
  });
});
