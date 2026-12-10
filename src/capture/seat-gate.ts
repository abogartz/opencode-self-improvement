// The cross-process seat gate: a claims table in a dedicated SQLite file under
// the store root, one transaction per admission attempt. The per-process
// coordination in runtime/capture.ts (cooldowns, turn cadence, the in-flight
// set) stops at the process boundary: every terminal sharing one store root
// runs its own copy and stacks its own passes. This gate is the cross-process
// half — a pass claims its seat before the model call, and the claim bounds
// how many passes may be in flight at that seat AT ONCE, across every process
// sharing the store root. The seat is a CONSTANT — `GLOBAL_SEAT_KEY`,
// model-independent and provider-independent: one seat for the whole opencode
// install, because a person may run dual models for one session and the
// plugin still must not use more than one seat at a time. The gate database
// lives under the store root, so the constant key inside a per-root database
// IS one seat per install. No endpoint is classified — with a constant key
// there is nothing to classify.
//
// The mechanism follows the store's own coordination conventions
// (src/store/lock.ts): node:sqlite — already a hard dependency of every
// store write — `PRAGMA busy_timeout = 0` with application-side bounded
// waiting, rollback journal mode so no -wal/-shm sidecars sit beside the
// file, owner-only 0600, and the connection lifecycle: cached connections
// close on a teardown export and an exit hook, mirroring
// `closeAllLockDatabases`, because an open handle is an undeletable file on
// Windows. The dot-prefixed name never matches the store's
// `*.logfmt` scan: claims are coordination state, not data. A claim left
// behind by a crashed process expires on its TTL and the next admission's
// transaction reaps it — no heartbeat, because a legitimate holder's model
// call is bounded by the capture request deadline, so
// request-timeout + margin is a sound upper bound on any hold. A TTL below
// the request timeout is the rot: it expires a LIVE holder's claim and a
// sibling admits under it.
//
// Local disk only, like the store locks: SQLite's locking is not dependable
// on network filesystems, and a gate that silently failed to serialise there
// was the worse option. A gate-mechanism failure never blocks capture: the
// caller fails OPEN (the pass runs ungated) and records the named reason.

import { chmod } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { memoryRoot } from "../core/config/paths.ts";
import { ensureDir } from "../core/logfmt/publish.ts";
import { safeErrorMessage } from "../telemetry/record.ts";

/**
 * The gate database for the WHOLE store root, beside the per-file
 * `.store-lock.*.sqlite` convention. One file, not one per seat: seats are
 * unbounded and churn with the registry, while the claims table partitions by
 * seat key inside one transaction.
 */
const GATE_DB_NAME = ".capture-gate.sqlite";

// The seat key is a constant: one seat for the whole install. The gate
// database lives under the store root, so every pass in the store root
// competes for the same single seat — a dual-model session consumes no more
// than one concurrent capture pass. Internal, never a config knob, and stable
// across the process lifetime, so every claim row reads the same.
export const GLOBAL_SEAT_KEY = "global";

// A long-lived process sees one store root per environment, but tests churn
// roots; the cache is bounded the way the cooldown map's is, oldest-inserted
// first.
const MAX_CACHED_GATE_DBS = 8;

// The admission wait's retry backoff. The store lock's bounds are for a
// sub-second section; a seat hold is bounded by the request deadline, so the
// wait polls on a coarser scale and spends its budget on retries, not on
// spinning.
const MIN_BACKOFF_MS = 25;
const MAX_BACKOFF_MS = 250;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Monotonic per process; the pid separates processes, so a claim id is unique
// without a UUID. Two passes of ONE process can hold claims on the same seat
// (the idle and compaction triggers use separate cooldown keys), which is
// exactly why release deletes by claim id and never by pid: a pid-keyed
// release would delete the sibling's live claim and admit a third pass under
// it.
let claimSeq = 0;

const gateDbs = new Map<string, DatabaseSync>();

function gateDbPath(): string {
  return join(memoryRoot(), GATE_DB_NAME);
}

/**
 * Is this error "someone else holds the lock — ask again"? The transient
 * family: SQLITE_BUSY and its extensions (another process's admission
 * transaction is in flight), plus SQLITE_LOCKED (a table-level lock
 * conflict — the same "a holder has the lock right now" semantics). Both
 * are waited for within the admission budget; anything else is a mechanism
 * failure the caller fails open on.
 *
 * Shape-independent on purpose. `node:sqlite` reports every SQLite failure
 * with the generic name `ERR_SQLITE_ERROR` on `code` and the extended
 * SQLite number on `errcode` (5 for plain busy, 6 for locked), so the code
 * check only consumes real `SQLITE_*` names; `bun:sqlite` puts the extended
 * name on `code` and the number on `errno`. But the Windows build of the
 * node:sqlite shim delivered neither field: a real busy arrived message-only
 * and was misrouted to fail-open, admitting a second pass ungated. So when
 * no code field survives, match the EXACT canonical lock messages —
 * SQLite's own error strings, identical on every platform — never a
 * substring: a message that merely contains the phrase is not the lock.
 * The store lock keeps the code-only classification; this fallback is the
 * gate's, because the gate's fail-open is a bound violation while the lock's
 * throw is a named failure.
 *
 * The extended LOCKED names mirror the extended BUSY names: an extension of
 * either family reads as contention by its prefix, so no extended name
 * short-circuits the numeric checks that would catch it. And a wrapped gate
 * error keeps the original as its cause: the open-path wraps name the
 * statement and preserve the fields when they exist, but a message-only lock
 * carries no fields — the classifier reads through the cause so the wrap
 * cannot turn a lock into a fail-open.
 */
export function contention(err: unknown): boolean {
  return isContention(err, 0);
}

// The cause walk is bounded the way describeGateError's cause chain is: a
// wrapped gate error keeps the original as its cause, one level deep is the
// wrap this module makes, and two levels cover a wrap of a wrap.
function isContention(err: unknown, depth: number): boolean {
  const e = err as {
    code?: unknown;
    errno?: unknown;
    errcode?: unknown;
    message?: unknown;
    cause?: unknown;
  } | null;
  if (typeof e?.code === "string" && e.code.startsWith("SQLITE_")) {
    return (
      e.code === "SQLITE_BUSY" ||
      e.code.startsWith("SQLITE_BUSY_") ||
      e.code === "SQLITE_LOCKED" ||
      e.code.startsWith("SQLITE_LOCKED_")
    );
  }
  if (typeof e?.errcode === "number") {
    return (e.errcode & 0xff) === 5 || (e.errcode & 0xff) === 6;
  }
  if (typeof e?.errno === "number") {
    return (e.errno & 0xff) === 5 || (e.errno & 0xff) === 6;
  }
  if (
    e?.message === "database is locked" ||
    e?.message === "database table is locked"
  ) {
    return true;
  }
  if (depth < 2 && e?.cause instanceof Error) {
    return isContention(e.cause, depth + 1);
  }
  return false;
}

/**
 * The full shape of a gate error as reportable text: constructor, the three
 * fields the classifier reads, own keys, the scrubbed message, and the cause
 * chain. The failed-open line carries this instead of the bare message, so a
 * future misroute self-diagnoses from the log: a bare message cannot show
 * which field was absent when the error was classified. Scrubbed and capped
 * at the message boundary, like every other mirrored error.
 */
export function describeGateError(err: unknown): string {
  const e = (err ?? {}) as Record<string, unknown>;
  const parts = [
    `ctor=${err instanceof Error ? err.constructor.name : typeof err}`,
    `code=${JSON.stringify(e["code"])}`,
    `errcode=${JSON.stringify(e["errcode"])}`,
    `errno=${JSON.stringify(e["errno"])}`,
  ];
  let keys: string[];
  try {
    keys = Object.keys(e);
  } catch {
    keys = [];
  }
  parts.push(`own-keys=[${keys.join(",")}]`);
  parts.push(`message=${JSON.stringify(safeErrorMessage(err))}`);
  let cause: unknown = e["cause"];
  for (let depth = 0; cause !== undefined && depth < 2; depth++) {
    parts.push(
      `cause[${depth}]=${
        cause instanceof Error ? cause.constructor.name : typeof cause
      }(${JSON.stringify(safeErrorMessage(cause))})`,
    );
    cause = (cause as Record<string, unknown>)["cause"];
  }
  return parts.join("; ");
}

async function openGateDb(dbPath: string): Promise<DatabaseSync> {
  const cached = gateDbs.get(dbPath);
  if (cached) {
    // Touch: in use, so it moves to the protected end of the eviction order.
    gateDbs.delete(dbPath);
    gateDbs.set(dbPath, cached);
    return cached;
  }
  await ensureDir(dirname(dbPath));
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath);
  } catch (err) {
    // SQLite flattens a refused open and drops the errno; name the file and
    // the cause instead (the store lock's lesson: a mystery error reads as
    // contention, and this is not). The original fields ride along on the
    // wrapped error: the classifier reads code/errcode/errno, and a wrapped
    // copy stripped of them would misroute a lock to fail-open. The original
    // error itself rides as the cause: a message-only lock carries no fields
    // to preserve, and the classifier reads through the cause, so the wrap
    // cannot turn a lock into a fail-open.
    const info = err as { code?: string; errno?: number; errcode?: number };
    const wrapped = new Error(
      `[capture seat gate] cannot open ${dbPath}: [${info.code ?? "SQLITE_CANTOPEN"}] ${(err as Error).message}`,
      { cause: err },
    );
    if (info.code !== undefined) {
      (wrapped as { code?: string }).code = info.code;
    }
    if (typeof info.errcode === "number") {
      (wrapped as { errcode?: number }).errcode = info.errcode;
    }
    if (typeof info.errno === "number") {
      (wrapped as { errno?: number }).errno = info.errno;
    }
    throw wrapped;
  }
  // The statement this connection is executing. A refusal in the block below
  // names the statement that failed, so an open-time misroute reads as
  // CREATE TABLE vs CREATE INDEX from the failed-open line instead of a bare
  // message.
  let statement = "open";
  try {
    // Before anything that can be refused: SQLite's own wait sleeps inside C
    // and would park the host's event loop. The wait policy stays ours —
    // async, bounded by the admission wait's budget.
    statement = "PRAGMA busy_timeout = 0";
    db.exec("PRAGMA busy_timeout = 0");
    // Rollback journal, like the store locks: WAL sidecars (-wal, -shm) would
    // sit beside the file for the life of the connection, paying for nothing
    // these small transactions do not need.
    statement = "PRAGMA journal_mode = DELETE";
    db.exec("PRAGMA journal_mode = DELETE");
    statement = "CREATE TABLE IF NOT EXISTS capture_claims";
    db.exec(
      `CREATE TABLE IF NOT EXISTS capture_claims (
        claim_id TEXT PRIMARY KEY,
        seat_key TEXT NOT NULL,
        holder_pid INTEGER NOT NULL,
        acquired_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )`,
    );
    statement = "CREATE INDEX IF NOT EXISTS capture_claims_seat_expiry";
    db.exec(
      `CREATE INDEX IF NOT EXISTS capture_claims_seat_expiry
       ON capture_claims (seat_key, expires_at)`,
    );
  } catch (err) {
    db.close();
    // The same wrap as the open above, and for the same reason: the original
    // fields ride along on the wrapped copy — the classifier reads
    // code/errcode/errno, and a wrapped copy stripped of them would misroute
    // a lock to fail-open — and the original rides as the cause, so a
    // message-only lock still classifies through the wrap. The statement name
    // goes in the message: the failed-open line says WHICH statement met the
    // refusal.
    const info = err as { code?: string; errno?: number; errcode?: number };
    const wrapped = new Error(
      `[capture seat gate] ${statement} failed on ${dbPath}: [${info.code ?? "SQLITE_ERROR"}] ${(err as Error).message}`,
      { cause: err },
    );
    if (info.code !== undefined) {
      (wrapped as { code?: string }).code = info.code;
    }
    if (typeof info.errcode === "number") {
      (wrapped as { errcode?: number }).errcode = info.errcode;
    }
    if (typeof info.errno === "number") {
      (wrapped as { errno?: number }).errno = info.errno;
    }
    throw wrapped;
  }
  while (gateDbs.size >= MAX_CACHED_GATE_DBS) {
    const oldest = gateDbs.keys().next();
    if (oldest.done) break;
    const evicted = gateDbs.get(oldest.value);
    gateDbs.delete(oldest.value);
    if (evicted) {
      try {
        evicted.close();
      } catch {
        // An evicted connection whose claims are still live: their TTL owns
        // the recovery, like any crashed holder's.
      }
    }
  }
  gateDbs.set(dbPath, db);
  // The store's privacy contract is owner-only files (README: new files
  // 0600). A refused chmod is not worth failing an admission over.
  await chmod(dbPath, 0o600).catch(() => undefined);
  return db;
}

function touchGateDb(dbPath: string): DatabaseSync | undefined {
  const cached = gateDbs.get(dbPath);
  if (!cached) return undefined;
  gateDbs.delete(dbPath);
  gateDbs.set(dbPath, cached);
  return cached;
}

/**
 * Test seam: the gate databases this process holds a handle to right now.
 *
 * The handle is the Windows-visible part of this design, exactly as in the
 * store lock: Windows will not delete a directory that contains an open
 * file, so a connection kept after the last writer finishes turns "delete
 * your store to reset it" into EBUSY — measured on the Windows runner for
 * the store lock, and the same rule applies here. That cannot be observed
 * portably by trying to delete the file — POSIX allows it either way — so
 * the seam reports the handle set directly.
 */
export function heldGateDatabases(): string[] {
  return [...gateDbs.keys()];
}

/**
 * Close every cached gate connection.
 *
 * The gate has no in-use notion to respect: a claim is a row, not a held
 * handle, and an admission wait still in flight reopens through the cache on
 * its next attempt. So the blanket close is the whole policy, and the
 * contract mirrors the store lock's — the real caller stops its sessions
 * first, and the test helper `removeStore` calls this before `rmSync`. A
 * release that later finds no cached connection is already the documented
 * best-effort path: the claim's TTL owns the recovery.
 */
export function closeAllGateDatabases(): void {
  for (const dbPath of [...gateDbs.keys()]) {
    const db = gateDbs.get(dbPath);
    gateDbs.delete(dbPath);
    try {
      db?.close();
    } catch {
      // Already gone. A leaked handle is strictly better than a stuck one.
    }
  }
}

// The store lock registers the same hook for the same reason: a process that
// exits without closing leaves its handles to the OS, and a teardown racing
// the exit sees them. Mirroring it here keeps one rule for every SQLite
// connection this plugin opens.
process.on("exit", closeAllGateDatabases);

/**
 * ONE admission attempt: reap this seat's expired claims, count the live
 * ones, insert if under the limit — all in one transaction, so two processes
 * cannot both read "seat free" and both insert. A claim id names the row for
 * release; a pid would not (two passes of one process can hold claims on one
 * seat).
 */
function admitOnce(
  db: DatabaseSync,
  seatKey: string,
  limit: number,
  ttlMs: number,
  now: number,
): { admitted?: string; deferred?: number } {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      "DELETE FROM capture_claims WHERE seat_key = ? AND expires_at <= ?",
    ).run(seatKey, now);
    const row = db
      .prepare("SELECT COUNT(*) AS n FROM capture_claims WHERE seat_key = ?")
      .get(seatKey) as { n?: number | bigint } | undefined;
    const live = Number(row?.n ?? 0);
    if (live >= limit) {
      db.exec("ROLLBACK");
      return { deferred: live };
    }
    const claimId = `${process.pid}:${++claimSeq}`;
    db.prepare(
      "INSERT INTO capture_claims (claim_id, seat_key, holder_pid, acquired_at, expires_at) VALUES (?, ?, ?, ?, ?)",
    ).run(claimId, seatKey, process.pid, now, now + ttlMs);
    db.exec("COMMIT");
    return { admitted: claimId };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // The connection is suspect; the next attempt's open or the caller's
      // fail-open owns the recovery.
    }
    throw err;
  }
}

export interface SeatGateAdmitOptions {
  /** The seat key: callers pass `GLOBAL_SEAT_KEY` — the constant install
   * seat. The gate never derives a key from a model, a provider or a
   * session. */
  seatKey: string;
  /** Concurrent-pass bound for this seat. Callers skip the gate entirely at
   * 0 (unlimited, today's behavior); this module never sees 0. */
  limit: number;
  /** Claim TTL: must exceed the request deadline that bounds a legitimate
   * hold (request timeout + margin). See the module header for the rot. */
  ttlMs: number;
  /** The admission wait's OWN budget: the request timer starts before the
   * gate, so a wait charged against it would eat the model call's deadline.
   * On exhaustion the pass defers — cursor untouched, window preserved. */
  waitBudgetMs: number;
  /** The pass's request signal. A dead request ends the wait (the pass is
   * giving up anyway); it never holds a claim. */
  signal?: AbortSignal;
  /** Fired once, at wait START — the moment the first admission attempt did
   * not admit. The caller names the wait in evidence here: without the line,
   * a pass waiting for a seat is byte-identical to a pass cut before the
   * model call, the exact ambiguity the seen/start pair exists to kill.
   * `holders` is the live-claim count when the attempt saw one, and absent
   * when the attempt met contention (another process's transaction was in
   * flight and the count was never read). */
  onWaitStart?: (holders: number | undefined) => void;
}

export type SeatAdmission =
  /** The claim was inserted: the caller holds the seat and must release. */
  | { outcome: "admitted"; claimId: string }
  /** The wait budget ran out, or the request died: the pass defers. The
   * cursor is untouched — the window is mined at a later boundary. */
  | { outcome: "deferred" }
  /** The gate mechanism failed (database unwritable, SQLite error beyond
   * contention): the caller admits the pass UNGATED, records the named
   * reason, and continues. Capture degrades to ungated, never stops. */
  | { outcome: "failed_open"; error: unknown };

/**
 * Bounded admission wait: try the claim transaction, retry on contention and
 * deferral until the budget runs out, then defer. A lock met while OPENING
 * the database — the cold root's schema init colliding with a sibling writer
 * — retries through the same budget and defers on exhaustion: a transient
 * lock never fails open, only a mechanism failure does. The wait is the
 * retry loop itself — there is no queue, no FIFO hand-off, and one claim per
 * pass, never two (a pass holds at most one key and never holds one while
 * waiting for another), which is what makes the gate deadlock-free against
 * every other wait in the pipeline.
 */
export async function admitCaptureSeat(
  opts: SeatGateAdmitOptions,
): Promise<SeatAdmission> {
  const started = Date.now();
  let waited = false;
  let holders: number | undefined;
  let backoff = MIN_BACKOFF_MS;
  for (;;) {
    if (opts.signal?.aborted) return { outcome: "deferred" };
    let db: DatabaseSync | undefined;
    try {
      db = await openGateDb(gateDbPath());
    } catch (err) {
      if (!contention(err)) return { outcome: "failed_open", error: err };
      // A lock met while opening: the cold root's first CREATE TABLE/INDEX
      // colliding with a sibling writer or a read-only poller. The loop
      // re-enters the open every iteration, so the retry is the next pass
      // through the wait tail below; on budget exhaustion the wait defers,
      // the same as a lock met at admission. A transient lock here must
      // never fail open — an ungated pass under a held seat is the bound
      // violation the gate exists to prevent.
    }
    let result: { admitted?: string; deferred?: number } | undefined;
    if (db !== undefined) {
      try {
        result = admitOnce(
          db,
          opts.seatKey,
          opts.limit,
          opts.ttlMs,
          Date.now(),
        );
      } catch (err) {
        if (!contention(err)) return { outcome: "failed_open", error: err };
        // Contention: another process's transaction is in flight. Retry within
        // the budget; the seat's state was never read, so `holders` stays as
        // it was.
      }
    }
    if (result?.admitted !== undefined) {
      return { outcome: "admitted", claimId: result.admitted };
    }
    if (result?.deferred !== undefined) holders = result.deferred;
    if (!waited) {
      waited = true;
      opts.onWaitStart?.(holders);
    }
    const remaining = opts.waitBudgetMs - (Date.now() - started);
    if (remaining <= 0) return { outcome: "deferred" };
    await sleep(Math.min(backoff, remaining));
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
  }
}

// The release's retry window: a lock met here is sibling passes' admission
// traffic finishing its transactions — measured in the hundreds of
// milliseconds under pressure on the Windows runner. The budget covers that
// window with margin; the common no-lock path returns on the first attempt
// and pays nothing. Bounded: after exhaustion the claim strands to its TTL,
// the same recovery a crash gets, and the console names it.
const RELEASE_RETRY_BUDGET_MS = 500;
const RELEASE_RETRY_MAX_BACKOFF_MS = 200;

/**
 * Release a claim: one delete by claim id, in the pass's finally. A lock met
 * here is retried within the bounded window above — a refused release on the
 * first attempt costs the seat a TTL window, so one retry pass covers the
 * pressure a sibling's transaction can put on the delete. Beyond that it is
 * best-effort by design: a claim that still cannot be released expires on
 * its own (the next admission reaps it), the same bound a crash gets, so it
 * is named on the console and never fatal. A process with no open connection
 * for the store does NOT open one to release: recreating the file would
 * resurrect a store root the caller may have removed during disposal.
 */
export async function releaseSeatClaim(claimId: string): Promise<void> {
  let dbPath: string;
  try {
    dbPath = gateDbPath();
  } catch {
    // A root this process refuses (relative OPENCODE_MEMORY_DIR): nothing to
    // release and nothing to say — the admission that made this claim ran
    // against a root this process accepted, and its TTL owns the recovery.
    return;
  }
  const db = touchGateDb(dbPath);
  if (!db) return;
  const started = Date.now();
  let backoff = MIN_BACKOFF_MS;
  for (;;) {
    try {
      db.prepare("DELETE FROM capture_claims WHERE claim_id = ?").run(claimId);
      return;
    } catch (err) {
      if (!contention(err)) {
        console.warn(
          `[opencode-self-improvement] auto-capture seat claim release failed (ignored): ${safeErrorMessage(err)}`,
        );
        return;
      }
      const remaining = RELEASE_RETRY_BUDGET_MS - (Date.now() - started);
      if (remaining <= 0) {
        console.warn(
          `[opencode-self-improvement] auto-capture seat claim release failed (ignored): ${safeErrorMessage(err)}`,
        );
        return;
      }
      await sleep(Math.min(backoff, remaining));
      backoff = Math.min(backoff * 2, RELEASE_RETRY_MAX_BACKOFF_MS);
    }
  }
}

/** True when the gate database file exists for this store root (tests and
 * diagnostics; never opens or creates anything). */
export function seatGateDbExists(): boolean {
  try {
    return existsSync(gateDbPath());
  } catch {
    return false;
  }
}
