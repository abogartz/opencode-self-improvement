// The gate's transient-lock classification, pinned shape by shape: the
// classifier is the only decision point between "wait for the seat" and
// "fail open", and a misroute here admits a second pass ungated — the bound
// violation this file exists to prevent. Every shape that carries a lock
// (SQLITE_* names, the numeric result classes, the exact canonical messages)
// and every shape that must NOT read as one (mechanism failures) gets a
// direct pin, plus the two end-to-end behaviors that ride on it: admission
// retries a real busy within its budget, and a release that meets a lock
// retries instead of stranding the claim on the first refusal.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  admitCaptureSeat,
  closeAllGateDatabases,
  contention,
  describeGateError,
  releaseSeatClaim,
} from "../../src/capture/seat-gate.ts";

let root: string;

function gateDbPath(): string {
  return join(root, "memory", ".capture-gate.sqlite");
}

function readClaims(): Array<Record<string, unknown>> {
  const db = new DatabaseSync(gateDbPath(), { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT claim_id, seat_key, holder_pid, acquired_at, expires_at FROM capture_claims",
      )
      .all() as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-contention-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
});

afterEach(() => {
  closeAllGateDatabases();
  delete process.env.OPENCODE_MEMORY_DIR;
  rmSync(root, { recursive: true, force: true });
});

describe("transient-lock classification", () => {
  test("the busy family reads as contention from every shape that carries it", () => {
    // bun:sqlite puts the extended NAME on code.
    expect(contention({ code: "SQLITE_BUSY" })).toBe(true);
    expect(contention({ code: "SQLITE_BUSY_TIMEOUT" })).toBe(true);
    expect(contention({ code: "SQLITE_BUSY_RECOVERY" })).toBe(true);
    // node:sqlite puts the extended NUMBER on errcode; plain busy is 5 and
    // every extension is 5 | (kind << 8), so the low byte is the class.
    expect(contention({ errcode: 5 })).toBe(true);
    expect(contention({ errcode: 261 })).toBe(true);
    expect(contention({ errno: 5 })).toBe(true);
    // The locked family: a table-level lock conflict — a holder has the lock
    // right now, the same semantics as busy.
    expect(contention({ code: "SQLITE_LOCKED" })).toBe(true);
    expect(contention({ errcode: 6 })).toBe(true);
    expect(contention({ errno: 6 })).toBe(true);
    // The node:sqlite shape end to end: generic name on code, the number on
    // errcode, the canonical message alongside.
    expect(
      contention({
        code: "ERR_SQLITE_ERROR",
        errcode: 5,
        message: "database is locked",
      }),
    ).toBe(true);
  });

  test("mechanism failures never read as contention", () => {
    expect(
      contention({ code: "SQLITE_IOERR", message: "disk I/O error" }),
    ).toBe(false);
    expect(
      contention({
        code: "SQLITE_CANTOPEN",
        message: "unable to open database file",
      }),
    ).toBe(false);
    expect(contention({ errcode: 14 })).toBe(false);
    expect(contention({ errno: 13 })).toBe(false);
    expect(
      contention({
        code: "ERR_SQLITE_ERROR",
        errcode: 14,
        message: "unable to open database file",
      }),
    ).toBe(false);
    expect(contention(new Error("boom"))).toBe(false);
    expect(contention(null)).toBe(false);
  });

  test("a codeless lock error is contention by its exact message alone", () => {
    // The Windows shape: the node:sqlite shim delivered neither code nor
    // errcode — a real busy arrived message-only and was misrouted to
    // fail-open. The exact canonical strings are the last-resort classifier;
    // SQLite's error text comes from its own string table and is identical
    // on every platform.
    expect(contention(new Error("database is locked"))).toBe(true);
    expect(contention({ message: "database is locked" })).toBe(true);
    expect(contention(new Error("database table is locked"))).toBe(true);
    // Never a substring, never a paraphrase: a message that merely contains
    // the phrase, or a different mechanism failure, still reads as a
    // mechanism failure and fails open.
    expect(contention({ message: "unable to open database file" })).toBe(false);
    expect(contention({ message: "database is locked (read-only)" })).toBe(
      false,
    );
    expect(contention({ message: "disk I/O error" })).toBe(false);
    expect(contention({ message: "DATABASE IS LOCKED" })).toBe(false);
  });
});

describe("the failed-open error shape", () => {
  test("the report carries constructor, classifier fields, own keys, message, and cause chain", () => {
    const described = describeGateError(
      Object.assign(new Error("database is locked"), { errcode: 5 }),
    );
    expect(described).toContain("ctor=Error");
    expect(described).toContain("errcode=5");
    expect(described).toContain("own-keys=");
    expect(described).toContain("database is locked");
    const chained = describeGateError(
      new Error("outer", { cause: new Error("inner") }),
    );
    expect(chained).toContain("cause[0]=Error");
    expect(chained).toContain("inner");
  });
});

describe("admission under a real lock", () => {
  test("a busy met at admission retries within the budget and defers — it never fails open", async () => {
    // Warm the schema the way an admission would, then release it.
    const warm = await admitCaptureSeat({
      seatKey: "global",
      limit: 1,
      ttlMs: 60_000,
      waitBudgetMs: 100,
    });
    if (warm.outcome !== "admitted") {
      throw new Error(`expected an admitted warm pass, got ${warm.outcome}`);
    }
    await releaseSeatClaim(warm.claimId);

    // A second connection holds the write lock (BEGIN IMMEDIATE, and the
    // gate's own connections run busy_timeout = 0) while the gate tries to
    // admit. The wait budget is shorter than the hold, so the retries run
    // out and the pass defers — on the lock family, not on a mechanism
    // failure.
    const holder = new DatabaseSync(gateDbPath());
    holder.exec("BEGIN IMMEDIATE");
    const holdUntil = Date.now() + 400;
    try {
      const outcome = await admitCaptureSeat({
        seatKey: "global",
        limit: 1,
        ttlMs: 60_000,
        waitBudgetMs: 150,
      });
      expect(outcome.outcome).toBe("deferred");
    } finally {
      while (Date.now() < holdUntil) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      holder.exec("COMMIT");
      holder.close();
    }
  });
});

describe("release under a real lock", () => {
  test("a release that meets a lock retries and releases the claim instead of stranding it", async () => {
    const warm = await admitCaptureSeat({
      seatKey: "global",
      limit: 1,
      ttlMs: 60_000,
      waitBudgetMs: 100,
    });
    if (warm.outcome !== "admitted") {
      throw new Error(`expected an admitted warm pass, got ${warm.outcome}`);
    }

    // The sibling transaction that puts pressure on the delete: a write
    // lock held for a quarter second, then released.
    const holder = new DatabaseSync(gateDbPath());
    holder.exec("BEGIN IMMEDIATE");
    const releaseHold = setTimeout(() => {
      try {
        holder.exec("COMMIT");
      } catch {
        // The finally below owns the rollback if the hold outlived us.
      }
    }, 250);
    try {
      await releaseSeatClaim(warm.claimId);
      // The retry window outlasts the hold: the claim is gone, not stranded.
      expect(readClaims()).toEqual([]);
    } finally {
      clearTimeout(releaseHold);
      try {
        holder.exec("ROLLBACK");
      } catch {
        // Already committed by the hold timer.
      }
      holder.close();
    }
  });

  test("a lock held past the retry budget strands the claim and names the failure", async () => {
    const warm = await admitCaptureSeat({
      seatKey: "global",
      limit: 1,
      ttlMs: 60_000,
      waitBudgetMs: 100,
    });
    if (warm.outcome !== "admitted") {
      throw new Error(`expected an admitted warm pass, got ${warm.outcome}`);
    }

    const holder = new DatabaseSync(gateDbPath());
    holder.exec("BEGIN IMMEDIATE");
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const started = Date.now();
      await releaseSeatClaim(warm.claimId);
      const elapsed = Date.now() - started;
      // Bounded: the retry window, not an unbounded wait — and long enough
      // that the retries actually ran.
      expect(elapsed).toBeLessThan(2_000);
      expect(elapsed).toBeGreaterThan(300);
      expect(
        warn.mock.calls
          .map((c) => String(c[0]))
          .some((m) => m.includes("release failed")),
      ).toBe(true);
      // The claim stranded to its TTL (the holder still holds the lock);
      // the next admission reaps it, the same recovery a crash gets.
      expect(readClaims().length).toBe(1);
    } finally {
      warn.mockRestore();
      try {
        holder.exec("ROLLBACK");
      } catch {
        // Best-effort cleanup.
      }
      holder.close();
    }
  });
});
