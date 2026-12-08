// Deterministic reflection triggers T1/T2/T4. Evidence capture is driven by
// tool results, never by a model decision. Nothing here injects into chat.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { listGlob } from "../core/runtime/glob.ts";
import { recordBestEffort } from "../telemetry/record.ts";
import { evidenceDir } from "../core/config/paths.ts";
import { parseLine } from "../core/logfmt/format.ts";
import { readLines } from "../core/logfmt/read.ts";
import { redactSecrets } from "../store/secrets.ts";
import { recordOutcome } from "../telemetry/ledger.ts";
import {
  session,
  setLastSeenSid,
  lastSeenSid,
  type SessionState,
  type ToolResult,
  type Finding,
} from "../core/state.ts";

export interface AfterInput {
  tool?: unknown;
  sessionID?: unknown;
  callID?: unknown;
  args?: unknown;
}

export interface AfterOutput {
  output?: unknown;
  metadata?: Record<string, unknown>;
}

// Code-touching tools. Seeing one of these in the session is evidence the model
// actually engaged with the code it later writes about (GATE-4's behavior-
// grounded injection): reading/grepping a shot of live code, editing it, or
// running commands. Empirical behavior substitutes for hand-copied refs.
const ENGAGEMENT_TOOLS = new Set([
  "grep",
  "glob",
  "read",
  "edit",
  "write",
  "bash",
  "shell",
]);

const RECENT_EVIDENCE_CALLS = 10;
// the retained call tail. A resident server must not grow one session's
// ledger without bound; past the cap the OLDEST entries drop. Everything the
// pipeline needs past the cap is recorded on SessionState as it happens
// (callsTotal, reDerives, firstCallTs, sawEngagement, sawGateCheck), so
// telemetry counts, grounding signals and ms_to_tap keep their full-session
// meaning; attribution (callsFor) sees the retained tail.
// The cap sits ABOVE the 2,000-call scale pinned by write-evidence.test.ts
// (the full ledger stays available at that scale), so that contract
// keeps holding; the bound is the point — a pathological resident session
// grows this to hundreds of thousands of entries, and 4,096 is where the
// tail is cut.
export const CALLS_CAP = 4096;

// ---- Attested findings ------------------------------------------------------
// Empirical runtime-behavior facts — what a probe printed, what exception a
// command surfaced — never reached the capture prompt: it rendered
// conversation text only, and the only ledger-measured channel covered gate
// failures. Measured on run29: 32 shell calls, every probe output absent from
// every capture prompt (the prompt even said "No command failed in this
// session"). These constants record the exception observations AT RECORD TIME,
// on the full redacted text.
export const FINDINGS_PER_CALL = 3;
// Session recording budget, first-N-wins: a pathological resident session
// cannot grow the findings ledger without bound (the CALLS_CAP philosophy —
// the bound is the point).
export const FINDINGS_SESSION_BUDGET = 24;
// The message run is capped at record time so a rendered entry stays bounded;
// the regex below is built from this constant, so the two cannot drift.
export const FINDING_MSG_CHARS = 160;
// The predicate the design was measured with (repro P3, run29 material): a
// capitalized identifier ending in Error/Exception, followed by a colon-or-
// space and a message run. `[:\s]+` may cross a newline — the stated residual
// is that source-quoted output can then carry a non-empty message; the
// message floor kills the measured empty-message class, the block frames
// observations for model judgment, and the availability layer refuses pure
// restatements at the write boundary.
const FINDING_RE = new RegExp(
  String.raw`\b([A-Z][A-Za-z0-9_]*(?:Error|Exception))\b[:\s]+([^\n]{0,${FINDING_MSG_CHARS}})`,
  "g",
);
// Dedupe key: type plus the first chars of the message, so dict/bytes/
// object/complex TypeErrors from one probe output all survive (a type-only
// dedupe collapses them — measured) while the same observation from a second
// probe does not ride twice.
const FINDING_DEDUPE_PREFIX = 40;

/**
 * Exception observations in one tool output, bounded at FINDINGS_PER_CALL.
 * TOTAL like the rest of capture: empty or non-string text yields []. A
 * finding needs a message with at least one alphanumeric character — the
 * measured false-positive class is shell output quoting source
 * (`except TypeError:`), whose message run is empty.
 */
export function extractFindings(text: string): Finding[] {
  if (!text) return [];
  const out: Finding[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(FINDING_RE)) {
    if (out.length >= FINDINGS_PER_CALL) break;
    const type = m[1];
    const msg = (m[2] ?? "").trim();
    if (!type || !/[A-Za-z0-9]/.test(msg)) continue;
    const key = findingKey({ type, msg });
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ type, msg });
  }
  return out;
}

/**
 * The dedupe key of a finding: type plus message prefix. Exported so the
 * window assembly (src/capture/policy.ts) dedupes with the SAME key the
 * extractor used at record time — two key definitions would drift.
 */
export function findingKey(f: Finding): string {
  return `${f.type}|${f.msg.slice(0, FINDING_DEDUPE_PREFIX)}`;
}

// Pending recovery stores IDs only; the full attribution ledger stays in calls.
function trackPending(s: SessionState, rec: ToolResult): void {
  const pending = s.pendingGate;
  if (!pending) return;
  pending.count++;
  if (rec.tool === "edit" || rec.tool === "write") {
    pending.fix = { call: rec.call, index: pending.count };
  }
  pending.chain.push(rec.call);
  if (pending.chain.length > RECENT_EVIDENCE_CALLS) pending.chain.shift();
}
// Recent engagement + latest gate check + FAIL/fix/PASS + tool FAIL/PASS.
export const MAX_WRITE_EVIDENCE_REFS = RECENT_EVIDENCE_CALLS + 1 + 3 + 2;

function trackCall(s: SessionState, rec: ToolResult): void {
  s.calls.push(rec);
  s.callsTotal++;
  if (["grep", "glob", "read"].includes(rec.tool)) s.reDerives++;
  if (!s.firstCallTs) s.firstCallTs = rec.ts;
  if (ENGAGEMENT_TOOLS.has(rec.tool)) s.sawEngagement = true;
  if (rec.gateCheck) s.sawGateCheck = true;
  if (s.calls.length > CALLS_CAP) s.calls.splice(0, s.calls.length - CALLS_CAP);
  s.writeEvidence ??= { recent: [] };
  const evidence = s.writeEvidence;
  if (ENGAGEMENT_TOOLS.has(rec.tool)) {
    evidence.recent.push(rec.call);
    if (evidence.recent.length > RECENT_EVIDENCE_CALLS) evidence.recent.shift();
  }
  if (rec.gateCheck) evidence.gateCheck = rec.call;
}

// True once the session has exercised the codebase (the FAIL->PASS signals use
// the same whitelist, so engagement == "a tool_result was recorded for a code
// tool"). Sticky: the CALLS_CAP tail dropping the original engagement
// call must not un-ground a session that demonstrably engaged.
export function hasEngagement(sid: string): boolean {
  return session(sid).sawEngagement;
}

// A gate is a command whose exit status is the repo's own verdict on the work:
// a test run, a typecheck, a lint, a build. `gateRecovered` (FAIL then PASS of
// the same family) is the strongest capture signal there is, and attested
// failure lessons are keyed on it.
//
// `test` was missing from this table, so `bun test`, `npm test` and `pytest`
// registered as no gate at all: a session could go red-green-red and the ledger
// would never see it. The matcher is anchored on the RUNNER rather than on the
// word, because the word appears everywhere in a repo that has a test directory
// — `ls src/test` and `cat test/fixtures/a.json` are not test runs.
const GATE_CMDS: [RegExp, string][] = [
  [/vitest/, "vitest"],
  [/playwright/, "playwright"],
  [/(?:^|[\s;&|(])(?:bun|npm|pnpm|yarn|deno|npx)\s+(?:run\s+)?test\b/, "test"],
  [/(?:^|[\s;&|(])(?:pytest|py\.test)\b/, "test"],
  [/(?:^|[\s;&|(])go\s+test\b/, "test"],
  [/(?:^|[\s;&|(])make\s+test\b/, "test"],
  [/lint/, "lint"],
  [/build:source|tsc\b/, "tsc"],
];

export function gateCmd(cmd: string): string | null {
  for (const [re, name] of GATE_CMDS) if (re.test(cmd)) return name;
  return null;
}

function argString(args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const a = args as Record<string, unknown>;
  const v = a.command ?? a.cmd ?? a.pattern ?? a.query ?? a.path ?? a.filePath;
  return typeof v === "string" ? v : "";
}

function exitCode(out: AfterOutput): number | undefined {
  const m = out.metadata;
  if (!m) return undefined;
  const v = m.exitCode ?? m.exit ?? m.code;
  return typeof v === "number" ? v : undefined;
}

function classify(tool: string, out: AfterOutput): "FAIL" | "PASS" {
  const text = typeof out.output === "string" ? out.output : "";
  if (tool === "bash" || tool === "shell") {
    const code = exitCode(out);
    if (typeof code === "number") return code === 0 ? "PASS" : "FAIL";
    if (/\b(failed|failure|error|not found|command failed)\b/i.test(text))
      return "FAIL";
    return "PASS";
  }
  if (tool === "grep" || tool === "glob") {
    if (/no (matches|files|results)|no output found|did not match/i.test(text))
      return "FAIL";
    if (/\d+\s+match/i.test(text)) return "PASS";
    return text.trim() ? "PASS" : "FAIL";
  }
  return "PASS";
}

function summarize(text: string, n = 80): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n) + "…" : one;
}

export async function afterTool(
  input: AfterInput,
  out: AfterOutput,
): Promise<void> {
  const tool = typeof input.tool === "string" ? input.tool : "?";
  const sid = typeof input.sessionID === "string" ? input.sessionID : undefined;
  const call = typeof input.callID === "string" ? input.callID : "?";
  const cmd = argString(input.args);
  const text = typeof out.output === "string" ? out.output : "";
  // Redact the COMPLETE tool text before folding/truncating: summarize
  // first would cut a token at the 80-char boundary or strip a PEM END marker,
  // and the surviving fragment would persist byte-for-byte in evidence.
  const safeText = text ? redactSecrets(text) : "";
  const status = classify(tool, out);
  const ts = new Date().toISOString();

  const s = session(sid ?? "?");
  const turnKey = s.turnKey;
  // Attested findings: exception observations from the FULL redacted
  // output, at record time — the stored summary truncates traceback-shaped
  // exceptions ("ImportEr…", measured), so the summary is not a source. Any
  // tool's output is mined, not a bash/shell whitelist: run29's ledger already
  // carried an "execute" probe tool, and a whitelist lets a host rename
  // silently escape extraction with no test failing. First-N-wins budget.
  const room = FINDINGS_SESSION_BUDGET - s.findingsTotal;
  const found = room > 0 ? extractFindings(safeText).slice(0, room) : [];
  const rec: ToolResult = {
    call,
    tool,
    summary: summarize(safeText),
    ts,
    status: null,
    arg: cmd || undefined,
    turn: s.turns,
    ...(found.length ? { findings: found } : {}),
  };
  if (found.length) s.findingsTotal += found.length;
  const family = tool === "bash" || tool === "shell" ? gateCmd(cmd) : null;

  // Generic capture (data, not chat). The output_summary is telemetry about
  // the call (tool name + a short, redacted glimpse); the session/repo scoping
  // of evidence reads is tracked separately ( acceptance,).
  if (
    ["grep", "glob", "read", "edit", "write", "bash", "shell"].includes(tool)
  ) {
    await recordBestEffort(
      "tool_result",
      {
        tool,
        title: tool,
        output_summary: summarize(safeText),
      },
      true,
      sid,
    );
    rec.status = status;
  }

  // ---- Completion gate FAIL -> PASS ----------------------------------------
  if (family) {
    rec.gateCheck = true;
    rec.cmd = family;
    await recordBestEffort("gate_check", { cmd: family, status }, true, sid);
    // the same fact in the use ledger, where a ride recorded on this
    // turn can be joined to it. Evidence is the audit trail — pruned and
    // quarantined on its own schedule — so the join cannot live there.
    if (sid && turnKey && rec.turn !== undefined)
      await recordOutcome(
        sid,
        rec.turn,
        status,
        family,
        Date.parse(ts),
        turnKey,
      );
    if (status === "FAIL") {
      s.pendingGate = { call, cmd: family, chain: [], count: 0 };
    } else if (s.pendingGate && s.pendingGate.cmd === family) {
      const pend = s.pendingGate;
      const fix = pend.fix?.call ?? call;
      const oldFix =
        pend.fix && pend.fix.index <= pend.count - pend.chain.length;
      const chainCalls = [
        pend.call,
        ...(oldFix ? [fix] : []),
        ...pend.chain,
        call,
      ];
      await recordBestEffort(
        "t4_learning",
        {
          type: "learning",
          gate: `bash:${family}`,
          from: "FAIL",
          to: "PASS",
          gate_couple: true,
          evidence_chain: `[${chainCalls.join(",")}]`,
          evidence_chain_count: pend.count + 2,
          fix_ref: fix,
        },
        false,
        sid,
      );
      s.writeEvidence ??= { recent: [] };
      s.writeEvidence.gateRecovery = [pend.call, fix, call];
      s.pendingGate = null;
    } else if (s.pendingGate) {
      trackPending(s, rec);
    }
    trackCall(s, rec);
    return;
  }

  // Keep the pending gate chain (grep/read/edit between FAIL and PASS).
  trackPending(s, rec);
  trackCall(s, rec);

  // ---- Failed -> fixed retry (non-gate tools) -------------------------------
  if (["grep", "glob", "read"].includes(tool)) {
    const prev = s.lastByTool.get(tool);
    if (prev && prev.status === "FAIL" && status === "PASS" && !prev.emitted) {
      prev.emitted = true;
      await recordBestEffort(
        "t1_evidence",
        {
          from: "FAIL",
          to: "PASS",
          evidence_refs: `[${prev.call},${call}]`,
          kind: "learning",
        },
        false,
        sid,
      );
      s.writeEvidence ??= { recent: [] };
      s.writeEvidence.toolRecovery = [prev.call, call];
    }
    s.lastByTool.set(tool, { status, call, emitted: prev?.emitted ?? false });
  }
}

export async function onCompacting(input: AfterInput): Promise<void> {
  const sid = typeof input.sessionID === "string" ? input.sessionID : "?";
  const s = session(sid);
  await recordBestEffort(
    "t2_compaction",
    {
      session: sid,
      captured_calls: s.callsTotal,
      pending_gate: s.pendingGate ? s.pendingGate.call : "-",
    },
    false,
  );
  await finalizeSession(sid);
}

// IDs for callers that explicitly need the ledger: the retained tail (capped
// at CALLS_CAP, oldest dropped first —). Production write contexts use
// writeEvidence so they do not allocate this growing list.
export function evidenceCalls(sid: string): string[] {
  return session(sid).calls.map((c) => c.call);
}

// A detached, bounded snapshot for GateContext. Do not map the entire ledger
// on each write: it grows throughout the session. Pin the actual trigger
// witnesses when recorded rather than trying to reconstruct a FAIL->PASS
// pairing from a cropped tail. The full ledger remains available above.
export function writeEvidence(sid: string): {
  evidenceCalls: string[];
  evidenceCallsCount: number;
} {
  const s = session(sid);
  const evidence = s.writeEvidence;
  const refs = new Set([
    ...(evidence?.gateRecovery ?? []),
    ...(evidence?.toolRecovery ?? []),
    ...(evidence?.gateCheck !== undefined ? [evidence.gateCheck] : []),
    ...(evidence?.recent ?? []),
  ]);
  return { evidenceCalls: [...refs], evidenceCallsCount: s.callsTotal };
}

// The per-session tool ledger for memory attribution (src/attribution.ts):
// the retained tail, capped at CALLS_CAP with the oldest calls dropped first
//, so a resident server bounds memory instead of holding every call.
export function callsFor(sid: string): ToolResult[] {
  return session(sid).calls;
}

export function hasGateCheck(sid: string): boolean {
  return session(sid).sawGateCheck;
}

// ---- Session-convergence tracking (time-to-frontier) -----------------------
// The measurable win: sessions should reach the previous frontier quickly and
// stop re-deriving/ re-litigating. Everything here is deterministic — turn
// counts from completed messages, "frontier tap" from the FIRST memory_recall
// that surfaced an open thread, re-derivation from grep/glob/read results. The
// per-session rollup lands in EVIDENCE (data, never chat — I3), and only a
// tiny aggregate fact may ride the frontier block in the digest.

export function markTurn(sid: string): void {
  const s = session(sid);
  s.turns++;
  s.turnKey = crypto.randomUUID();
  if (!s.firstActivityTs) s.firstActivityTs = new Date().toISOString();
}

export function markFrontierTap(sid: string, call: string): void {
  const s = session(sid);
  if (s.firstTap) return;
  s.firstTap = { call, turn: s.turns, ts: new Date().toISOString() };
}

export function firstFrontierTap(
  sid: string,
): { call: string; turn: number; ts: string } | undefined {
  return session(sid).firstTap;
}

// Idempotent per-session rollup. Emitted only when the session had any
// activity (a message or a tool result), so noise-free sessions stay silent.
export async function finalizeSession(sid: string): Promise<void> {
  const s = session(sid);
  if (s.finalized) return;
  s.finalized = true;
  if (s.callsTotal === 0 && s.turns === 0) return;
  const tap = s.firstTap;
  const start = s.firstActivityTs ?? s.firstCallTs;
  const ms =
    tap && start
      ? Math.max(0, Date.parse(tap.ts) - Date.parse(start))
      : undefined;
  await recordBestEffort(
    "session_convergence",
    {
      session: sid,
      turns: s.turns,
      tap_at: tap ? tap.call : "-",
      turns_to_tap: tap ? tap.turn : undefined,
      re_derives: s.reDerives,
      ms_to_tap: ms,
      calls: s.callsTotal,
    },
    false,
  );
}

// Called from the session prompt hook: opening a new session closes the previous one
// (the host has no session-end hook, so a push handoff — new session in the
// same process — is the closest deterministic close).
export async function checkNewSession(sid: string): Promise<void> {
  if (sid === lastSeenSid()) return;
  const prev = lastSeenSid();
  if (prev) await finalizeSession(prev);
  setLastSeenSid(sid);
}

// Tiny aggregate for the frontier digest block: how many recent sessions
// reached the frontier, and how fast on average. Data-only; never the evidence
// logfmt itself. Empty string when there is no measurement yet (fresh install).
// Merges two evidence streams: the per-session rollup (has turns_to_tap) and
// the frontier_tapped rows (a tap that landed AFTER the session was finalized
// at compaction — the late-tap race — so the rollup's tap_at was already "-").
export async function recentConvergenceSummary(limit = 6): Promise<string> {
  const dir = evidenceDir();
  if (!existsSync(dir)) return "";
  const files: string[] = [];
  for (const f of await listGlob(dir, "*.logfmt")) files.push(join(dir, f));
  files.sort();
  // sid -> tap turn from frontier_tapped rows (late taps lost from rollups).
  const lateTaps = new Map<string, number>();
  const rows: { session: string; turn: number | null }[] = [];
  for (const file of files) {
    for (const line of await readLines(file)) {
      const p = parseLine(line);
      if (!p) continue;
      if (p.ev === "frontier_tapped" && typeof p.sid === "string") {
        const t = Number(p.turn);
        if (Number.isFinite(t) && !lateTaps.has(p.sid)) lateTaps.set(p.sid, t);
      } else if (p.ev === "session_convergence") {
        const tap =
          typeof p.turns_to_tap === "string" && p.turns_to_tap !== ""
            ? Number(p.turns_to_tap)
            : NaN;
        rows.push({
          session: String(p.session ?? ""),
          turn: Number.isFinite(tap) ? tap : null,
        });
      }
    }
  }
  const recent = rows.slice(-limit);
  const tapped = recent.filter(
    (r) => r.turn !== null || lateTaps.has(r.session),
  );
  if (!recent.length || !tapped.length) return "";
  const sum = tapped.reduce(
    (a, r) => a + (r.turn ?? lateTaps.get(r.session) ?? 0),
    0,
  );
  const avg = sum / tapped.length;
  const label = avg % 1 === 0 ? String(avg) : avg.toFixed(1);
  return `${recent.length} sessions tracked, ${tapped.length} reached the frontier (first tap ~${label} turns)`;
}
