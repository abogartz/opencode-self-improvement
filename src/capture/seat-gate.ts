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
 * SQLITE_BUSY means another process's admission transaction is in flight —
 * contention, waited for within the admission budget. Anything else is a
 * mechanism failure the caller fails open on. Same classification as the
 * store lock's: the result code is the truth, not the message.
 */
function contention(err: unknown): boolean {
  const e = err as { code?: string; errno?: number; errcode?: number } | null;
  if (typeof e?.code === "string" && e.code.startsWith("SQLITE_")) {
    return e.code === "SQLITE_BUSY" || e.code.startsWith("SQLITE_BUSY_");
  }
  if (typeof e?.errcode === "number") return (e.errcode & 0xff) === 5;
  return typeof e?.errno === "number" && (e.errno & 0xff) === 5;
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
    // contention, and this is not).
    const info = err as { code?: string };
    throw new Error(
      `[capture seat gate] cannot open ${dbPath}: [${info.code ?? "SQLITE_CANTOPEN"}] ${(err as Error).message}`,
    );
  }
  try {
    // Before anything that can be refused: SQLite's own wait sleeps inside C
    // and would park the host's event loop. The wait policy stays ours —
    // async, bounded by the admission wait's budget.
    db.exec("PRAGMA busy_timeout = 0");
    // Rollback journal, like the store locks: WAL sidecars (-wal, -shm) would
    // sit beside the file for the life of the connection, paying for nothing
    // these small transactions do not need.
    db.exec("PRAGMA journal_mode = DELETE");
    db.exec(
      `CREATE TABLE IF NOT EXISTS capture_claims (
        claim_id TEXT PRIMARY KEY,
        seat_key TEXT NOT NULL,
        holder_pid INTEGER NOT NULL,
        acquired_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )`,
    );
    db.exec(
      `CREATE INDEX IF NOT EXISTS capture_claims_seat_expiry
       ON capture_claims (seat_key, expires_at)`,
    );
  } catch (err) {
    db.close();
    throw err;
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
 * deferral until the budget runs out, then defer. The wait is the retry loop
 * itself — there is no queue, no FIFO hand-off, and one claim per pass, never
 * two (a pass holds at most one key and never holds one while waiting for
 * another), which is what makes the gate deadlock-free against every other
 * wait in the pipeline.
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
    let db: DatabaseSync;
    try {
      db = await openGateDb(gateDbPath());
    } catch (err) {
      return { outcome: "failed_open", error: err };
    }
    let result: { admitted?: string; deferred?: number } | undefined;
    try {
      result = admitOnce(db, opts.seatKey, opts.limit, opts.ttlMs, Date.now());
    } catch (err) {
      if (!contention(err)) return { outcome: "failed_open", error: err };
      // Contention: another process's transaction is in flight. Retry within
      // the budget; the seat's state was never read, so `holders` stays as
      // it was.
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

/**
 * Release a claim: one delete by claim id, in the pass's finally. Best-effort
 * by design — a refused release costs the seat a TTL window (the claim
 * expires and the next admission reaps it), which is the same bound a crash
 * gets, so it is named on the console and never fatal. A process with no open
 * connection for the store does NOT open one to release: recreating the file
 * would resurrect a store root the caller may have removed during disposal.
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
  try {
    db.prepare("DELETE FROM capture_claims WHERE claim_id = ?").run(claimId);
  } catch (err) {
    console.warn(
      `[opencode-self-improvement] auto-capture seat claim release failed (ignored): ${safeErrorMessage(err)}`,
    );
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
