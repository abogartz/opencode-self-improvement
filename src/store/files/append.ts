// append — split from src/memory.ts. Declaration bodies are unchanged.
import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { memoryRoot } from "../../core/config/paths.ts";
import { formatLine, parseLine } from "../../core/logfmt/format.ts";
import { fileIdentity, writeAtomic } from "../../core/logfmt/publish.ts";
import { getCurrent } from "../../core/state.ts";
import { dateStr } from "../../core/time.ts";
import { writeTarget } from "../../identity/repokey.ts";
import { confineCertificate } from "../../recall/verify.ts";
import { LOCK_WRITE, withStoreLock } from "../lock.ts";
import {
  MAX_CONTENT_CHARS,
  type MemoryStatus,
  normalizeConflictFields,
  normalizeKeywords,
  normalizeOriginal,
} from "../model/memory.ts";
import { flattenMemoryText } from "../sanitize.ts";
import { containsSecret, redactSecrets } from "../secrets.ts";

export interface AppendMemoryInput {
  type: string;
  scope: string;
  content: string;
  issue?: string;
  tags?: string[];
  /** Retrieval keywords; normalised and capped by appendMemory. */
  kw?: string[];
  status?: MemoryStatus;
  /**
   * Contradiction surface (POC): guided row's code symbol / user's value /
   * authority class. Normalised by appendMemory; junk drops the fields only.
   */
  ref?: string;
  claim?: string;
  klass?: "spec" | "behavior";
  /**
   * Verbatim user utterance behind a guided row (see model/memory.ts).
   * Normalised by appendMemory; junk drops the field only.
   */
  original?: string;
  /**
   * Premise certificate reference (verified tier, issue #681): a path relative
   * to the memory root naming a script the render path runs at render time.
   * Validated at this choke point — store-relative, confined to the root, an
   * existing regular file; junk drops the field, never the row. Render-time
   * confinement (recall/verify.ts) stays the enforcement point.
   */
  verify?: string;
  // "global" for explicit cross-project writes; imports may carry a validated
  // same-repo origin stamp (see portable.ts). Any missing value is resolved by
  // appendMemory against the live repo scope.
  repo?: string;
  repoPath?: string;
  // Which session the write belongs to, when the caller knows it (the gate
  // threads it from GateContext,). Preferred over the ambient current.
  sessionID?: string;
}

// ts values already in `file`. An appended row's ts is "now", so the only rows
// it can collide with are ones this same file received in the same millisecond;
// scanning just it keeps the locked section to one read of one file. (A row
// hand-placed with today's ts in another day's file is outside this promise.)
function existingTs(text: string): Set<string> {
  const set = new Set<string>();
  for (const line of text.split("\n")) {
    const f = parseLine(line);
    if (f && typeof f.ts === "string") set.add(f.ts);
  }
  return set;
}

// the store's answer to a write whose owner it cannot determine. Thrown
// from the one place that knows what an owner is (the stamp resolution below),
// so no caller — gate, import, capture, or a future one — can quietly persist
// an ownerless row. `unresolvedWriteMessage` is the same text the model-facing
// tools return, kept here so the two can never drift.
export function unresolvedWriteMessage(sid: string): string {
  return (
    `Write refused: session ${sid} has no resolvable repository, so nothing was stored. ` +
    `A memory with no owner must not be stamped into another repository or published as a ` +
    `global row. Retry from a session in the project you mean, or pass global:true for a ` +
    `deliberate cross-project memory.`
  );
}

export class UnresolvedWriterError extends Error {
  /** The named-but-unresolved session whose write was refused. */
  sid: string;
  constructor(sid: string) {
    super(unresolvedWriteMessage(sid));
    this.name = "UnresolvedWriterError";
    this.sid = sid;
  }
}

// Write-time validation for the certificate reference (issue #681). TOTAL on
// purpose, like the conflict fields and keywords: a junk or smuggled value
// drops the field, never the row — the prose still deserved storage, it just
// cannot be code-checked. This is hygiene, not a vouch: the store is editable
// out-of-band, so the render path re-confines every reference
// (recall/verify.ts) and never trusts that a writer validated.
const MAX_VERIFY_CHARS = 256;

function normalizeVerify(verify: unknown): string | undefined {
  if (typeof verify !== "string") return undefined;
  const v = verify.trim();
  if (!v || v.length > MAX_VERIFY_CHARS) return undefined;
  if (flattenMemoryText(v) !== v) return undefined;
  if (isAbsolute(v) || v.split(/[\\/]/).includes("..")) return undefined;
  const confined = confineCertificate(v);
  if (!confined) return undefined;
  try {
    // A directory, fifo or device is not a certificate, and the render path
    // would refuse one too: the writer must not store a reference the engine
    // cannot run.
    if (!statSync(confined).isFile()) return undefined;
  } catch {
    return undefined;
  }
  return v;
}

// Append a durable memory. GATE-4 promotions and the viewer's edit/restore-entry
// paths all call this single write choke point.
export function appendMemory(input: AppendMemoryInput): Promise<string>;
export function appendMemory(
  input: AppendMemoryInput,
  options: { receipt: true },
): Promise<{ ts: string; line: string }>;
export async function appendMemory(
  input: AppendMemoryInput,
  options?: { receipt: true },
): Promise<string | { ts: string; line: string }> {
  // Absolute floor: every write SHOULD arrive through the gate,
  // which rejects invalid input politely; viewer writes do not, so enforce the
  // same storage rules here before anything reaches disk.
  if (typeof input.content !== "string")
    throw new Error("memory content must be a string");
  if (input.content.length > MAX_CONTENT_CHARS) {
    throw new Error(
      `memory content exceeds ${MAX_CONTENT_CHARS} chars (${input.content.length})`,
    );
  }
  for (const [field, value] of [
    ["type", input.type],
    ["scope", input.scope],
    ["issue", input.issue],
  ] as const) {
    if (value !== undefined && flattenMemoryText(value) !== value) {
      throw new Error(`memory ${field} must not contain control characters`);
    }
  }
  if (input.tags?.some((tag) => flattenMemoryText(tag) !== tag)) {
    throw new Error("memory tags must not contain control characters");
  }
  // Keywords are indexed, never rendered, but they still live on the row's
  // single line, so the same control-character floor applies.
  if (
    input.kw?.some((k) => typeof k !== "string" || flattenMemoryText(k) !== k)
  ) {
    throw new Error("memory keywords must not contain control characters");
  }
  const credentialMetadata = [
    containsSecret(input.scope) ? "scope" : undefined,
    input.tags?.some(containsSecret) ? "tags" : undefined,
    input.kw?.some(containsSecret) ? "kw" : undefined,
    containsSecret(input.issue) ? "issue" : undefined,
    containsSecret(input.ref) ? "ref" : undefined,
    containsSecret(input.claim) ? "claim" : undefined,
  ].filter((field): field is string => field !== undefined);
  if (credentialMetadata.length) {
    throw new Error(
      `memory metadata contains credential-shaped value in: ${credentialMetadata.join(", ")}`,
    );
  }
  const content = redactSecrets(input.content);
  // The certificate reference passes the same choke-point gate as every field
  // (issue #681): every producer — capture, gate, viewer, a future bulk path —
  // gets the same validation, so none can inherit an unvalidated field.
  const verify = normalizeVerify(input.verify);
  // Repo stamp at the single write choke point: gated writes plus viewer edits
  // and restore-entry writes all pass through here. Explicit "global" survives;
  // an unscoped process (viewer) stamps nothing = global. Session identity wins
  // over the module scope so a server hosting several workspaces stamps the
  // writing session's repo.
  let repo = input.repo;
  let repoPath = input.repoPath;
  if (repo === undefined) {
    // The caller's session when it named one: capture awaits a model call, and
    // the last setCurrent before persistence may belong to another session
    // entirely. Unnamed writers (tools, viewer, restore) keep the
    // ambient binding.
    //
    // A NAMED session that never resolved a repository is not an unnamed one
    // falling back to the module scope stamped its rows into whatever
    // workspace set up last, and with no module scope at all it stamped nothing
    // — which every reader calls global. Both outcomes publish private content
    // somewhere its owner can no longer see it, so the store refuses the write
    // instead of guessing an owner. Tools answer with this message before the
    // gate runs; throwing here is what covers every caller, including ones that
    // reach the store without a tool.
    const target = writeTarget(input.sessionID ?? getCurrent().sid);
    if (!target.ok) throw new UnresolvedWriterError(target.sid);
    if (target.scope) {
      repo = target.scope.key;
      repoPath = target.scope.path;
    }
  }
  // The day file is chosen before the lock because it IS the lock key. A
  // colliding ts is bumped inside that lock, and the bump can cross UTC midnight
  // — which made more than cosmetic: a supersede addresses a row by the day
  // its own ts names, so a row filed under another day is a second, unreachable
  // address for the same identity (two files can then hold the same ts). So when
  // the bumped ts leaves the day, hand the row to the file it names and take that
  // file's lock instead. The loop releases before it re-acquires — never two
  // locks at once — and is bounded only so a pathological store cannot spin.
  let day = dateStr();
  let carryTs: string | undefined;
  for (let attempt = 0; ; attempt++) {
    const file = join(memoryRoot(), `${day}.logfmt`);
    // Locked end to end: seeding ts from a scan another process can race yields
    // two rows with the same identity, and an append that lands inside someone
    // else's whole-file rewrite is simply not there afterwards.
    const outcome = await withStoreLock(
      file,
      async (): Promise<
        { moved: string; bumped: string } | { ts: string; line: string }
      > => {
        const since = await fileIdentity(file);
        let prior = "";
        try {
          prior = await readFile(file, "utf8");
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
        const taken = existingTs(prior);
        let ts = carryTs ?? new Date().toISOString();
        let guard = 0;
        while (taken.has(ts) && guard++ < 1000) {
          ts = new Date(new Date(ts).getTime() + 1).toISOString();
        }
        const ownDay = ts.slice(0, 10);
        // Carry the bumped identity with the move: re-reading the clock in the
        // new file would hand back the PREVIOUS day's instant and file it under
        // the next day — the same lie in the other direction.
        if (ownDay !== day && attempt < 3) return { moved: ownDay, bumped: ts };
        const kw = normalizeKeywords(input.kw);
        const conflict = normalizeConflictFields(input);
        const original = normalizeOriginal(input.original);
        const line = formatLine({
          ts,
          type: input.type,
          scope: input.scope,
          content,
          issue: input.issue,
          tags: input.tags?.length ? input.tags.join(",") : undefined,
          kw: kw?.join(","),
          status: input.status,
          ...conflict,
          ...(original ? { original } : {}),
          ...(verify ? { verify } : {}),
          repo,
          repoPath,
        });
        // A lock excludes writers, not readers: an O_APPEND read can end mid-row.
        // Publish the complete day file using the read already needed for IDs.
        // This costs a whole-file write and can refuse on Windows reader handles;
        // the old destination remains intact if publication fails.
        await writeAtomic(
          file,
          prior + (prior && !prior.endsWith("\n") ? "\n" : "") + line + "\n",
          since,
        );
        return { ts, line };
      },
      LOCK_WRITE,
    );
    if ("ts" in outcome) return options?.receipt ? outcome : outcome.ts;
    day = outcome.moved;
    carryTs = outcome.bumped;
  }
}
