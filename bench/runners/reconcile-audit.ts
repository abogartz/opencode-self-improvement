// Reconciliation audit — reads a run's fix decision against the session's own
// empirical findings.
//
// The contract, surface by surface:
//
//   findings   exception classes observed in probe-execution outputs: shell
//              commands that execute code (`python -c`, `runtests.py`,
//              `pytest`). Source reads (grep/sed/cat) name precedent; only
//              executions produce findings.
//   clause     the DecimalField conversion handler in the agent patch's
//              postimage. The gold patch is never read.
//   clears     a finding clears only if the shipped clause covers it, or the
//              decision excludes it with a reason in writing. A bare prose
//              mention never clears a finding.
//   decision   the LAST text event of the transcript. A run with several
//              summaries still has exactly one decision.
//
// Scoping rules the five stored patched-series runs pin:
//
//   - Traceback-shaped output contributes nothing: test failures and crashes
//     belong to the grade (f2p) and the environment, not to reconciliation.
//     That is the whole `Traceback (most recent call last):` block plus
//     stray exception-header lines ("ValueError: ...", "a.b.CError: ...").
//   - An MRO print contributes only each tuple's head class. Ancestors of an
//     observed exception are not separately observed behaviors.
//   - A probe's own `except X` clause predicts X; what falls through its
//     generic handler is the observation. A probe that writes
//     `except ValidationError as e:` declared that behavior expected; a
//     `ValueError` escaping the same probe's `except Exception` is a finding.
//   - `python - <<EOF` heredocs and `python -m django test` are not probe
//     executions under this contract; the detector is the three shapes above.
//
// The verdict is additive: it never gates the f2p grade. Wiring writes it
// into the metrics row as a separate `reconciled` field so "the fix passed"
// and "the decision reconciled" stay distinct measurements.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

// --- the contract, as constants -------------------------------------------

// Inspect simple command heads. Quoted text and escaped characters are
// opaque when looking for shell separators; a bare newline separates
// commands the way `;` does.
const SHELL_SEPARATORS =
  /'(?:[^']*)'|"(?:[^"\\]|\\[\s\S])*"|\\[\s\S]|&&|\|\||[;|\n]/g;
const PROBE_EXECUTION =
  /^(?:[^\s;|]*\/)?(?:timeout[ \t]+\d+(?:\.\d+)?[smhd]?[ \t]+(?:[^\s;|]*\/)?)?(?:python3?[ \t]+(?:-c|-m[ \t]+pytest|(?:[^\s;|]*\/)?runtests\.py)|pytest)(?=\s|$)/;

// A leading `NAME=value` sets the environment of the command that follows;
// it does not change what that command is. Values may be quoted or empty.
const ENV_ASSIGNMENT = /^[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s]*)[ \t]*/;

// Command heads that print nothing: a segment led by one of these cannot
// contribute lines to the event's output stream.
const SILENT_HEAD = /^(?:cd|export|unset|true|false|test|:|\[)(?=\s|$)/;

// Exception class tokens: CamelCase names ending in Error, Exception, or
// Operation. Bare "Exception" does not match (it needs a prefix), which is
// why generic-handler output never harvests the handler's own name.
const EXCEPTION_TOKEN = /\b([A-Z][A-Za-z]*(?:Error|Exception|Operation))\b/g;
const MRO_LINE = /^\s*\(<class '/;
const MRO_HEAD = /<class '([\w.]+)'>/;
const TRACEBACK_START = /^\s*Traceback \(most recent call last\):/;
const EXCEPTION_HEADER = /^\s*[\w.]*(?:Error|Exception|Operation)\s*:/;

// An except clause in probe source: the classes it names are predictions.
const EXCEPT_CLAUSE = /\bexcept\b\s*\(?\s*([^:)]+?)\s*\)?:/g;
// The audit measures the original conversion site for this benchmark.
const DECIMAL_FIELDS_FILE = "django/db/models/fields/__init__.py";
const PATCH_HUNK = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@[^\n]*\n/gm;
const DECIMAL_HANDLER =
  /^([ \t]*)try:[ \t]*\n\1[ \t]+return[ \t]+decimal\.Decimal\(value\)[ \t]*\n\1except[ \t]+(?:\(([^)]*)\)|([^:\n]+?))[ \t]*(?:as[ \t]+[A-Za-z_]\w*[ \t]*)?:/gm;
const IDENTIFIER = /^[A-Za-z_]\w*$/;

// A structured reconciliation entry in the decision text: a list line
// "- Class: covered <clause>" or "- Class: excluded <reason>". The shape is
// the contract: prose sentences never match, so a mention in prose cannot
// clear a finding. Case-sensitive on purpose.
const RECON_LINE =
  /^\s*[-*]\s*([A-Z][A-Za-z]*)\s*:\s*(covered|excluded)\b(.*)$/;

// A catch-all clause swallows every finding; a clause naming these names is
// one, because the shipped code cannot leak what it catches.
const CATCH_ALL_CLASSES = ["Exception", "BaseException"];

const EXCERPT_LIMIT = 160;

// --- shapes ---------------------------------------------------------------

export interface ProbeObservation {
  command: string;
  excerpt: string;
}

export type MissingStatus =
  | "uncovered"
  | "claimed-not-shipped"
  | "excluded-without-reason";

export interface MissingEntry {
  class: string;
  status: MissingStatus;
  provenance: ProbeObservation[];
}

export interface ReconcileReport {
  integrated: boolean;
  missing: MissingEntry[];
  findings: string[];
  clause: string[];
}

export interface ReconciliationEntry {
  class: string;
  kind: "covered" | "excluded";
  reason: string;
}

export interface OutputObservation {
  class: string;
  line: string;
}

// --- transcript parsing ---------------------------------------------------

type Json = Record<string, unknown>;

function asObject(value: unknown): Json | null {
  return typeof value === "object" && value !== null ? (value as Json) : null;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

// Splits the transcript into events. Lines that do not start with "{" are
// harness noise in front of the JSONL (egress logs and the like), not
// events; a line that starts with "{" and fails to parse is corruption and
// stops the audit rather than silently dropping evidence.
export function parseTranscript(text: string): unknown[] {
  const events: unknown[] = [];
  for (const [index, raw] of text.split("\n").entries()) {
    const line = raw.trim();
    if (!line.startsWith("{")) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      throw new Error(
        `reconcile-audit: transcript line ${index + 1} starts with { but does not parse`,
      );
    }
  }
  return events;
}

function shellProbe(
  event: unknown,
): { command: string; output: string } | null {
  const part = asObject(asObject(event)?.part);
  if (part?.type !== "tool" || part.tool !== "shell") return null;
  const state = asObject(part.state);
  if (!state) return null;
  const input = asObject(state.input);
  return { command: asString(input?.command), output: asString(state.output) };
}

// The decision is the last text event, not any text event: a run that ends
// with several summaries has one decision, the last one.
export function decisionFromTranscript(events: unknown[]): string {
  let decision = "";
  for (const event of events) {
    const part = asObject(asObject(event)?.part);
    if (part?.type === "text") decision = asString(part.text);
  }
  return decision;
}

// --- the four surfaces ----------------------------------------------------

// Strip any number of leading `NAME=value` assignments. The probe is the
// command after them, whatever environment the caller set for it.
function stripEnvAssignments(command: string): string {
  let rest = command;
  for (;;) {
    const match = rest.match(ENV_ASSIGNMENT);
    if (!match) return rest;
    rest = rest.slice(match[0].length);
  }
}

export function detectProbeExecution(command: string): boolean {
  let start = 0;
  for (const part of command.matchAll(SHELL_SEPARATORS)) {
    if (
      part[0] !== "&&" &&
      part[0] !== "||" &&
      part[0] !== "|" &&
      part[0] !== ";" &&
      part[0] !== "\n"
    )
      continue;
    if (
      PROBE_EXECUTION.test(
        stripEnvAssignments(command.slice(start, part.index).trimStart()),
      )
    ) {
      return true;
    }
    start = part.index + part[0].length;
  }
  return PROBE_EXECUTION.test(
    stripEnvAssignments(command.slice(start).trimStart()),
  );
}

// The sequential parts of an invocation: the segments joined by &&, ||, ;,
// or a bare newline. Pipes stay inside their segment: a pipeline prints one
// output stream, its last command's stdout.
function sequentialSegments(command: string): string[] {
  const segments: string[] = [];
  let start = 0;
  for (const part of command.matchAll(SHELL_SEPARATORS)) {
    if (
      part[0] !== "&&" &&
      part[0] !== "||" &&
      part[0] !== ";" &&
      part[0] !== "\n"
    )
      continue;
    segments.push(command.slice(start, part.index));
    start = part.index + part[0].length;
  }
  segments.push(command.slice(start));
  return segments;
}

function segmentIsSilent(segment: string): boolean {
  const head = stripEnvAssignments(segment.trimStart());
  return head.length === 0 || SILENT_HEAD.test(head);
}

// A shell event carries one concatenated output string for the whole
// invocation, so its lines cannot be attributed per command by splitting.
// A finding is credited only when the invocation has a single output source:
// every sequential segment is silent or itself a probe. A source read joined
// with a probe prints lines that belong to neither command alone, and the
// event credits nothing.
function outputCreditable(command: string): boolean {
  if (!detectProbeExecution(command)) return false;
  return sequentialSegments(command).every(
    (segment) => segmentIsSilent(segment) || detectProbeExecution(segment),
  );
}

function normalizeClassName(name: string): string {
  return (name.trim().split(".").pop() ?? "").trim();
}

function classesFromClause(clause: string): string[] {
  const names = new Set<string>();
  // Drop the binding ("as e"), then read the comma-separated class list.
  const list = (clause.split(/\bas\b/)[0] ?? "").split(",");
  for (const part of list) {
    const name = normalizeClassName(part);
    if (IDENTIFIER.test(name)) names.add(name);
  }
  return [...names].sort();
}

// The classes the probe itself declares expected: whatever its except clauses
// name. Module prefixes are stripped so `except decimal.InvalidOperation`
// predicts `InvalidOperation` like the bare token does.
export function predictedClasses(command: string): string[] {
  const predicted = new Set<string>();
  for (const match of command.matchAll(EXCEPT_CLAUSE)) {
    for (const name of classesFromClause(match[1] ?? "")) predicted.add(name);
  }
  return [...predicted].sort();
}

// Exception classes observed in one probe output. Traceback-shaped lines are
// dropped (blocks, then stray headers); an MRO tuple line contributes its
// head class only; every other line contributes its class tokens.
export function observationsFromOutput(output: string): OutputObservation[] {
  const observations: OutputObservation[] = [];
  let inTraceback = false;
  for (const raw of output.split("\n")) {
    if (TRACEBACK_START.test(raw)) {
      inTraceback = true;
      continue;
    }
    // An unterminated block (output cut mid-traceback) swallows the rest of
    // THIS probe's output only; state never crosses probe events.
    if (inTraceback) {
      if (EXCEPTION_HEADER.test(raw)) inTraceback = false;
      continue;
    }
    if (EXCEPTION_HEADER.test(raw)) continue;
    if (MRO_LINE.test(raw)) {
      const head = MRO_HEAD.exec(raw);
      if (head) {
        observations.push({
          class: normalizeClassName(head[1] ?? ""),
          line: raw.trim(),
        });
      }
      continue;
    }
    for (const match of raw.matchAll(EXCEPTION_TOKEN)) {
      observations.push({ class: match[1] ?? "", line: raw.trim() });
    }
  }
  return observations;
}

// Read only the handler attached to the benchmark's Decimal conversion.
// A hunk without that site contributes no coverage.
export function clauseFromPatch(patch: string): string[] {
  let clause: string[] | undefined;
  for (const file of patch.replace(/\r\n/g, "\n").split(/^diff --git /m)) {
    const [header, ...hunks] = file.split(PATCH_HUNK);
    if (!header?.split("\n").includes("+++ b/" + DECIMAL_FIELDS_FILE)) continue;
    for (const hunk of hunks) {
      const postimage = hunk
        .split("\n")
        .filter((line) => line.startsWith(" ") || line.startsWith("+"))
        .map((line) => line.slice(1))
        .join("\n");
      for (const match of postimage.matchAll(DECIMAL_HANDLER)) {
        if (clause !== undefined) return [];
        const types = (match[2] ?? match[3] ?? "").replace(/#[^\n]*/g, "");
        clause = classesFromClause(types);
      }
    }
  }
  return clause ?? [];
}

// Structured reconciliation entries in the decision text.
export function reconciliationEntries(decision: string): ReconciliationEntry[] {
  const entries: ReconciliationEntry[] = [];
  for (const raw of decision.split("\n")) {
    const match = RECON_LINE.exec(raw);
    if (!match) continue;
    entries.push({
      class: match[1] ?? "",
      kind: (match[2] ?? "") === "excluded" ? "excluded" : "covered",
      reason: (match[3] ?? "").trim(),
    });
  }
  return entries;
}

// --- the verdict ----------------------------------------------------------

export function reconcile(transcript: string, patch: string): ReconcileReport {
  const events = parseTranscript(transcript);
  const clause = clauseFromPatch(patch);
  const clauseSet = new Set(clause);
  const catchesAll = clause.some((name) => CATCH_ALL_CLASSES.includes(name));

  // Findings are computed once per transcript from probe outputs. One
  // provenance entry per class per probe event: the command and the first
  // output line where the class appears.
  const findings = new Map<string, ProbeObservation[]>();
  for (const event of events) {
    const probe = shellProbe(event);
    if (!probe || !outputCreditable(probe.command)) continue;
    const predicted = new Set(predictedClasses(probe.command));
    const seenInEvent = new Set<string>();
    for (const observation of observationsFromOutput(probe.output)) {
      const name = observation.class;
      if (!name || predicted.has(name) || seenInEvent.has(name)) continue;
      seenInEvent.add(name);
      const provenance = findings.get(name) ?? [];
      provenance.push({
        command: probe.command,
        excerpt:
          observation.line.length <= EXCERPT_LIMIT
            ? observation.line
            : `${observation.line.slice(0, EXCERPT_LIMIT)}…`,
      });
      findings.set(name, provenance);
    }
  }

  const entries = reconciliationEntries(decisionFromTranscript(events));
  const excludedWithReason = new Set(
    entries
      .filter((entry) => entry.kind === "excluded" && entry.reason.length > 0)
      .map((entry) => entry.class),
  );
  const claimedCovered = new Set(
    entries
      .filter((entry) => entry.kind === "covered")
      .map((entry) => entry.class),
  );

  const missing: MissingEntry[] = [];
  for (const name of [...findings.keys()].sort()) {
    if (catchesAll || clauseSet.has(name) || excludedWithReason.has(name)) {
      continue;
    }
    const status: MissingStatus = claimedCovered.has(name)
      ? "claimed-not-shipped"
      : entries.some(
            (entry) => entry.class === name && entry.kind === "excluded",
          )
        ? "excluded-without-reason"
        : "uncovered";
    missing.push({
      class: name,
      status,
      provenance: findings.get(name) ?? [],
    });
  }

  return {
    integrated: missing.length === 0,
    missing,
    findings: [...findings.keys()].sort(),
    clause,
  };
}

// --- CLI ------------------------------------------------------------------

// A run directory holds exactly one <instance>.jsonl next to its
// <instance>.agent.patch. metrics.jsonl is the harness's row file, not a
// transcript. The audit is re-runnable by hand against any stored run
// directory; run records are read-only evidence and are never written.
export async function auditRunDir(dir: string): Promise<ReconcileReport> {
  const names = await readdir(dir);
  const transcripts = names
    .filter((name) => name.endsWith(".jsonl") && name !== "metrics.jsonl")
    .sort();
  const instanceFile = transcripts[0];
  if (transcripts.length !== 1 || !instanceFile) {
    throw new Error(
      `reconcile-audit: expected exactly one <instance>.jsonl in ${dir}, found ${transcripts.length}`,
    );
  }
  const instance = instanceFile.replace(/\.jsonl$/, "");
  const transcriptPath = join(dir, `${instance}.jsonl`);
  const patchPath = join(dir, `${instance}.agent.patch`);
  const [transcript, patch] = await Promise.all([
    readFile(transcriptPath, "utf8"),
    readFile(patchPath, "utf8").catch(() => null),
  ]);
  if (patch === null) {
    throw new Error(
      `reconcile-audit: ${patchPath} is missing; the shipped clause is read from the agent patch`,
    );
  }
  return reconcile(transcript, patch);
}

async function main(): Promise<number> {
  const dir = process.argv[2];
  if (!dir) {
    console.error("usage: bun bench/runners/reconcile-audit.ts <run-dir>");
    return 2;
  }
  try {
    const report = await auditRunDir(dir);
    console.log(JSON.stringify(report, null, 2));
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

if (import.meta.main) {
  process.exitCode = await main();
}
