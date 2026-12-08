// Per-session in-memory state shared by the hooks and the gate pipeline.
// Deterministic: only tool results and tool invocations mutate it, never the
// model. Reset between scenario runs with resetState().
import { SESSION_CAP, SessionLru } from "./lru.ts";

export interface Finding {
  /** Exception type as printed, e.g. "TypeError". */
  type: string;
  /**
   * Message run after the type, trimmed at record time. A finding needs a
   * message with at least one alphanumeric character — the measured
   * false-positive class is shell output quoting source (`except TypeError:`),
   * whose message run is empty.
   */
  msg: string;
}

export interface ToolResult {
  call: string;
  tool: string;
  summary: string;
  ts: string;
  status: "FAIL" | "PASS" | null;
  cmd?: string;
  gateCheck?: boolean;
  // Input arg that identifies the target (command / pattern / path), kept for
  // memory attribution (src/attribution.ts): what the call was looking at.
  arg?: string;
  // Turn index (from markTurn) at the time of the call, for ordering.
  turn?: number;
  // Empirical exception observations extracted AT RECORD TIME from the full
  // redacted output, not from `summary` — the 80-char summary
  // truncates traceback-shaped exceptions. Bounded per call (FINDINGS_PER_CALL)
  // and per session (the findingsTotal budget, first-N-wins).
  findings?: Finding[];
}

export interface FirstTap {
  call: string;
  turn: number;
  ts: string;
}

export interface SessionState {
  sid: string;
  calls: ToolResult[];
  // Lifetime facts that outlive the CALLS_CAP tail: calls keeps only
  // the most recent CALLS_CAP entries, so counts and ever-seen signals are
  // recorded as they happen instead of being derived from the array.
  callsTotal: number;
  reDerives: number;
  // Findings recorded for this session, lifetime — outlives the
  // CALLS_CAP tail like callsTotal. First-N-wins budget: extraction stops
  // once FINDINGS_SESSION_BUDGET is reached, so a pathological resident
  // session cannot grow the findings ledger without bound.
  findingsTotal: number;
  firstCallTs?: string;
  sawEngagement: boolean;
  sawGateCheck: boolean;
  // Last observed status per tool, so a FAIL->PASS transition is visible.
  lastByTool: Map<
    string,
    { status: "FAIL" | "PASS"; call: string; emitted: boolean }
  >;
  // A pending completion-gate failure awaiting a later PASS.
  pendingGate: {
    call: string;
    cmd: string;
    chain: string[];
    count: number;
    fix?: { call: string; index: number };
  } | null;
  // Bounded provenance for write telemetry, independent of the full
  // calls ledger used by grounding, attribution, and convergence.
  writeEvidence?: {
    recent: string[];
    gateCheck?: string;
    gateRecovery?: [string, string, string];
    toolRecovery?: [string, string];
  };
  // Session-convergence tracking (time-to-frontier): completed-message count,
  // first activity time, and the first memory_recall that surfaced an open
  // thread. Deterministic: derived only from queued messages and tool results.
  turns: number;
  turnKey?: string;
  firstActivityTs?: string;
  firstTap?: FirstTap;
  finalized: boolean;
}

// Rows this session promoted, for the riding-bytes rule: a session must
// not pay a prompt-cache bust to be shown a fact it wrote itself, because that
// fact is already in its transcript. Filled where a write is promoted (the one
// place a row is created ON behalf of a named session — the viewer's own writes
// are deliberately not attributed), read by the epoch refresh.
//
// In-process on purpose. Persisting an author field would need a store
// migration and a privacy review (it records which session wrote what) to cover
// only the server-restart edge case, and a lost entry degrades to today's
// behavior — one bust — never to a wrong freeze. Bounded by the same cap as
// every other session-keyed ledger, so a resident server cannot grow it.
const authoredRows = new Map<string, Set<string>>();
const authoredOrder = new SessionLru(SESSION_CAP, (sid) => {
  authoredRows.delete(sid);
});
const NO_ROWS: ReadonlySet<string> = new Set();

export function noteAuthored(sid: string | undefined, ts: string): void {
  if (!sid || sid === "?") return;
  let rows = authoredRows.get(sid);
  if (!rows) {
    rows = new Set();
    authoredRows.set(sid, rows);
  }
  rows.add(ts);
  authoredOrder.touch(sid);
}

export function authoredFor(sid: string | undefined): ReadonlySet<string> {
  if (!sid) return NO_ROWS;
  return authoredRows.get(sid) ?? NO_ROWS;
}

// Newest message-bearing session seen this process. Opening a session finalizes
// the previous one (there is no session-end hook on the host surface).
let lastSeenSidVar: string | null = null;

export function lastSeenSid(): string | null {
  return lastSeenSidVar;
}

export function setLastSeenSid(sid: string): void {
  lastSeenSidVar = sid;
}

const sessions = new Map<string, SessionState>();

// Bounded like every other session-keyed ledger: a resident server must
// not retain a SessionState for every session it ever saw. An evicted session
// starts over — its retained call tail and lifetime counters are dropped, the
// same "starts over" cost lru.ts already accepts for the epoch caches.
const sessionOrder = new SessionLru(SESSION_CAP, (sid) => {
  sessions.delete(sid);
});

export function session(sid: string): SessionState {
  sessionOrder.touch(sid);
  let s = sessions.get(sid);
  if (!s) {
    s = {
      sid,
      calls: [],
      callsTotal: 0,
      reDerives: 0,
      findingsTotal: 0,
      sawEngagement: false,
      sawGateCheck: false,
      lastByTool: new Map(),
      pendingGate: null,
      turns: 0,
      finalized: false,
    };
    sessions.set(sid, s);
  }
  return s;
}

/**
 * Turn count for a session ALREADY being tracked, or undefined. Unlike
 * `session()` this neither creates state nor touches the LRU, so a telemetry
 * caller can stamp a turn without extending a session's residency.
 */
export function peekTurn(sid: string) {
  const s = sessions.get(sid);
  return s?.turnKey ? { turn: s.turns, key: s.turnKey } : undefined;
}

let current: { sid: string; call: string; tool: string } = {
  sid: "?",
  call: "?",
  tool: "?",
};

export function setCurrent(input: {
  sessionID?: unknown;
  callID?: unknown;
  tool?: unknown;
}): void {
  if (typeof input.sessionID === "string") current.sid = input.sessionID;
  if (typeof input.callID === "string") current.call = input.callID;
  if (typeof input.tool === "string") current.tool = input.tool;
}

export function getCurrent(): { sid: string; call: string; tool: string } {
  return current;
}

export function resetState(): void {
  sessions.clear();
  authoredRows.clear();
  current = { sid: "?", call: "?", tool: "?" };
  lastSeenSidVar = null;
}
