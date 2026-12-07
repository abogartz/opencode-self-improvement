// memory — split from src/memory.ts. Declaration bodies are unchanged.

import { flattenMemoryText } from "../sanitize.ts";

export type MemoryStatus = "open" | "settled";

// Hard ceiling on stored content. No entry point may persist a line longer
// than this: injection ever shows ~1200 chars, the gate runs on the shared
// service event loop, and regex scanning over megabyte-scale strings froze
// sessions (100KB write = 6s, 2MB = hang).
// Enforced twice — politely in runWriteGate (blocked outcome + evidence),
// absolutely in appendMemory (throws, covering gate-bypassing callers).
export const MAX_CONTENT_CHARS = 4000;

/** How many retrieval keywords a row may carry, and how long each one may be. */
export const MAX_KEYWORDS = 8;

export const MAX_KEYWORD_CHARS = 48;

/**
 * Normalise author-supplied retrieval keywords: trim, lowercase, split on the
 * storage delimiter, de-duplicate, drop empties and over-long entries, cap the
 * count. TOTAL on purpose — junk yields a shorter list rather than a throw,
 * because keywords only ever widen recall and must never be able to fail a
 * write the prose alone deserved.
 */
export function normalizeKeywords(kw: unknown): string[] | undefined {
  if (!Array.isArray(kw)) return undefined;
  const out: string[] = [];
  for (const item of kw) {
    if (typeof item !== "string") continue;
    // Commas are the storage delimiter (kw serialises as one comma-joined
    // scalar), so an item carrying one would read back fragmented. Treat them
    // as separators: "build, test" becomes two aliases, never a " test".
    for (const part of item.split(",")) {
      const k = part.trim().toLowerCase();
      if (!k || k.length > MAX_KEYWORD_CHARS) continue;
      if (!out.includes(k)) out.push(k);
      if (out.length === MAX_KEYWORDS) break;
    }
    if (out.length === MAX_KEYWORDS) break;
  }
  return out.length ? out : undefined;
}

/** A conflict ref names a code identifier, not a path or expression. */
const CONFLICT_REF_RE = /^[A-Za-z_][A-Za-z0-9_]{1,63}$/;

export const MAX_CLAIM_CHARS = 32;

/** Cap on the verbatim user utterance a guided row may carry. */
export const MAX_ORIGINAL_CHARS = 300;

/**
 * Normalise the verbatim user utterance stored beside a guided row. TOTAL on
 * purpose, like the conflict fields: a junk or over-long quote drops the
 * field, never the row. The value must already be whitespace-flattened; the
 * capture runtime verifies it is a true substring of what the model saw, so
 * a stored quote is the user's own words, not the capture model's paraphrase
 * (FINDINGS mystery 2, candidate 4: a paraphrased hint made the bench's
 * exact-text needle miss a row that actually rode).
 */
export function normalizeOriginal(original: unknown): string | undefined {
  if (typeof original !== "string") return undefined;
  const o = original.trim();
  if (!o || o.length > MAX_ORIGINAL_CHARS) return undefined;
  if (flattenMemoryText(o) !== o) return undefined;
  return o;
}

/**
 * Normalise the contradiction-surface fields of a guided candidate. TOTAL on
 * purpose, like keywords: a junk ref/claim/klass drops the fields, never the
 * row — the prose still deserved storage, it just cannot be code-checked.
 */
export function normalizeConflictFields(o: {
  ref?: unknown;
  claim?: unknown;
  klass?: unknown;
}): { ref?: string; claim?: string; klass?: "spec" | "behavior" } {
  const out: { ref?: string; claim?: string; klass?: "spec" | "behavior" } = {};
  if (typeof o.ref === "string" && CONFLICT_REF_RE.test(o.ref)) out.ref = o.ref;
  if (typeof o.claim === "string") {
    const c = o.claim.trim();
    if (c && c.length <= MAX_CLAIM_CHARS && flattenMemoryText(c) === c)
      out.claim = c;
  }
  if (o.klass === "spec" || o.klass === "behavior") out.klass = o.klass;
  return out;
}

export interface Memory {
  ts: string;
  type: string;
  scope: string;
  content: string;
  issue?: string;
  tags?: string[];
  // Retrieval keywords: author-supplied aliases, verb forms and synonyms
  // for this row, written at capture time. They widen the scoring haystack
  // ONLY — a row is never rendered through them, so injection bytes and the
  // content cap stay exactly what the prose says. This is the zero-embedding
  // answer to the bench's strict-paraphrase wall (0% R@1: the user's words are
  // not the memory's words).
  kw?: string[];
  superseded_by?: string;
  reason?: string;
  status?: MemoryStatus;
  // Origin repo: sha1 of the normalized origin URL, the toplevel
  // path when the repo had no remote, the literal "global" for cross-project
  // writes, or absent for legacy/viewer rows — all three read as described
  // in isVisibleHere().
  repo?: string;
  repoPath?: string;
  // Contradiction surface (POC, bench FINDINGS §4): a user-guided row may
  // name the code symbol (ref) its value (claim) is about and who holds
  // authority (klass). Injection reads the code at render time — deterministically,
  // no model call — and a collision renders one CONFLICT line whose Action is
  // fixed by the class: behavior class trusts the code, spec class fixes it.
  // measured the alternative: a wrong guided row rewrote correct code.
  ref?: string;
  claim?: string;
  klass?: "spec" | "behavior";
  // Verified-memory surface: a row may carry a premise certificate — a path
  // relative to the memory root that injection runs at render time under a
  // cost gate. The writer (issue #681): capture's numeric-agrees path
  // materialises an engine-owned check script under the store root
  // (capture/checked.ts), and appendMemory validates the reference at the
  // single write choke point — store-relative, confined to the root, an
  // existing regular file; junk drops the field, never the row. That
  // validation is hygiene, not a vouch: the store is editable out-of-band, so
  // render-time confinement (recall/verify.ts) stays the enforcement point.
  // Passing tags the row [code-checked]; failure renders a flagged STALE line,
  // mirroring the contradiction surface. Absent = plain guidance, checked by
  // nothing. Read-only is a convention the script author keeps; the engine
  // does not measure it.
  verify?: string;
  // Verbatim user utterance behind a guided row, written by capture after a
  // substring check against the transcript the capture model saw. Injection
  // renders it, so the user's exact words reach the next session's wire bytes
  // even when the distilled content paraphrases them.
  original?: string;
  file: string;
  index: number;
}

// Row identity is `ts`: supersede chains, the blocklist, undo matching, and
// the viewer's action buttons all key off it. A row whose ts is
// not an ISO instant must never become an addressable live row — readers
// treat it as malformed: skipped, counted, warned once per file. The shape
// check lives here (the store knows its schema); logfmt stays a dumb parser.
export const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

export const malformedWarnedFiles = new Set<string>();

// Score one row against a query: exact row id first, then content.
export function targetScore(m: Memory, query: string): number {
  const ts = m.ts.toLowerCase();
  if (ts === query) return 100;
  // A clock fragment ("00:11:25.867") is unique enough to identify a row.
  if (query.length >= 8 && ts.includes(query)) return 95;
  const content = m.content.toLowerCase();
  if (content === query) return 90;
  if (content.includes(query)) return 80;
  if (query.includes(content)) return 70;
  return 0;
}
