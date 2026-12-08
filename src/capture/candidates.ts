// candidates — split from src/capture.ts. Declaration bodies are unchanged.
// Auto-capture parsing, prompt, and lag helpers. Host access and model
// calls live in src/index.ts. Every candidate that leaves this module flows
// through runWriteGate in index.ts: capture NEVER writes memories directly,
// so dupes/stale/canonical rules keep the moat (same as model-authored writes).
// All parsing functions are TOTAL: any malformed input yields [] / "" /
// null / a false decode verdict, never a throw.
import { TYPES } from "../core/types.ts";
import { flattenMemoryText } from "../store/sanitize.ts";
import {
  CAPTURE_KEYWORD_CAP,
  CAPTURE_KEYWORD_CHARS,
  type CaptureCandidate,
  MAX_FINDING_CITATION_CHARS,
} from "./prompt.ts";

function cleanKeywords(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const k = item.trim().toLowerCase();
    if (!k || k.length > CAPTURE_KEYWORD_CHARS || flattenMemoryText(k) !== k)
      continue;
    if (!out.includes(k)) out.push(k);
    if (out.length === CAPTURE_KEYWORD_CAP) break;
  }
  return out.length ? out : undefined;
}

const VALID_TYPES = new Set<string>(TYPES);

// Remove markdown code-fence marker lines, keeping the fenced payload.
function stripFences(text: string): string {
  return text.replace(/^[ \t]*```[^\n]*$/gm, "");
}

// Hard budget on the walk's attempts at balanced spans: at most 16 are tried
// before the walk gives up. Measured (Bun 1.4.4, darwin arm64): an unbudgeted
// walk over 50k decoy spans costs 14.54 ms per call, while the budgeted walk
// costs 0.01-0.03 ms and stays constant in span count; every decoy shape
// observed in the repo uses at most two spans, so 16 is 8x headroom and caps
// a hostile reply's parse calls whatever the reply size. Module-private on
// purpose: never a parameter, so no caller can move the verdict.
const WALK_ATTEMPT_BUDGET = 16;

// Balanced [...] spans, string-literal aware, found with a forward cursor:
// each search starts at `from` and the next search resumes after the span's
// closing bracket. Returns the span and where the next search resumes, or
// null when no balanced span remains (a model that truncates mid-array yields
// nothing, not garbage).
function nextJsonArray(
  text: string,
  from: number,
): { span: string; next: number } | null {
  const start = text.indexOf("[", from);
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) return { span: text.slice(start, i + 1), next: i + 1 };
    }
  }
  return null;
}

// The walk: the first balanced span that JSON.parse accepts as an array,
// under the attempt budget. A span that closes without being JSON (a bracketed
// preamble like `Draft [analysis].`, a Markdown link) is a decoy and the walk
// moves past it; when the budget runs out the walk ends and nothing decoded.
function firstDecodedArray(text: string): unknown[] | null {
  let cursor = 0;
  let attempts = 0;
  while (attempts < WALK_ATTEMPT_BUDGET) {
    const next = nextJsonArray(text, cursor);
    if (!next) return null;
    attempts++;
    cursor = next.next;
    let parsed: unknown;
    try {
      parsed = JSON.parse(next.span);
    } catch {
      // Balanced but not JSON: a decoy to skip, not the reply's answer.
      continue;
    }
    if (Array.isArray(parsed)) return parsed;
  }
  return null;
}

// Extract memory candidates from a model reply AND record the candidate
// JSON decoder's own verdict on the walk. `decoded` is true exactly when
// some balanced span within the attempt budget parsed as an array — a
// literal [] decodes, and so does an array whose items all fail validation.
// A span that closes without being JSON (a bracketed preamble like
// `Draft [analysis].`, a Markdown link) is skipped and the walk moves on;
// so does an array that never closed, and so does exhausting the budget.
// The outcome label MUST come from this verdict and never from a span
// predicate: closure without a decode is not an answer — `[analysis]`
// closes and says nothing. `decoded` is a property of the reply, not of
// `max`, so the clamp below never moves it. Stays total: any malformed
// input yields { candidates: [], decoded: false }, never a throw. Items
// missing fields, with unknown types, or with content outside 20-600 chars
// are dropped; the result is clamped to `max`.
export function parseCandidatesDecoded(
  raw: string,
  max: number,
): { candidates: CaptureCandidate[]; decoded: boolean } {
  let decoded = false;
  try {
    if (typeof raw !== "string" || !raw.trim())
      return { candidates: [], decoded };
    const items = firstDecodedArray(stripFences(raw));
    if (!items) return { candidates: [], decoded };
    decoded = true;
    const out: CaptureCandidate[] = [];
    if (!(max > 0)) return { candidates: out, decoded };
    for (const item of items) {
      if (out.length >= max) break;
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const o = item as Record<string, unknown>;
      const rawType = typeof o.type === "string" ? o.type : "";
      const rawScope = typeof o.scope === "string" ? o.scope : "";
      const type = rawType.trim();
      const scope = rawScope.trim();
      const content = typeof o.content === "string" ? o.content.trim() : "";
      if (!type || !scope || !content) continue;
      if (
        flattenMemoryText(rawType) !== rawType ||
        flattenMemoryText(rawScope) !== rawScope
      )
        continue;
      if (!VALID_TYPES.has(type)) continue;
      if (content.length < 20 || content.length > 600) continue;
      const status =
        o.status === "open" || o.status === "settled" ? o.status : undefined;
      // A bad kw list costs the row its keywords, never the row itself.
      const kw = cleanKeywords(o.kw);
      // Hint channel: only a literal true counts; junk yields an
      // untagged row, the same shape an agent-derived fact has.
      const guided = o.guided === true;
      // Contradiction surface (POC): ref/claim/klass ride guided rows only.
      // Local checks keep this module store-free; appendMemory normalises
      // again, so this only has to stay junk-proof.
      const conflict =
        guided && o && typeof o === "object"
          ? {
              ...(typeof o.ref === "string" &&
              /^[A-Za-z_][A-Za-z0-9_]{1,63}$/.test(o.ref)
                ? { ref: o.ref }
                : {}),
              ...(typeof o.claim === "string" &&
              o.claim.trim() &&
              o.claim.trim().length <= 32 &&
              flattenMemoryText(o.claim.trim()) === o.claim.trim()
                ? { claim: o.claim.trim() }
                : {}),
              ...(o.klass === "spec" || o.klass === "behavior"
                ? { klass: o.klass as "spec" | "behavior" }
                : {}),
            }
          : {};
      // Verbatim user utterance: shape-checked here, substring-verified by the
      // runtime against the transcript the model saw. A failed verification
      // drops the field, never the row.
      const original =
        guided && typeof o.original === "string"
          ? (() => {
              const s = o.original.trim();
              return s && s.length <= 300 && flattenMemoryText(s) === s
                ? s
                : undefined;
            })()
          : undefined;
      // Lesson citation (S1, learn-from-failure): shape-checked here, verified
      // against the tool ledger by the runtime. Only a `blocker` may carry one.
      // A newline would break the logfmt row, so flattenMemoryText must be a
      // fixed point — the same discipline as `original` above.
      const failure =
        type === "blocker" && typeof o.failure === "string"
          ? (() => {
              const s = o.failure.trim();
              return s && s.length <= 200 && flattenMemoryText(s) === s
                ? s
                : undefined;
            })()
          : undefined;
      // Preserve malformed explicit citations so the runtime can refuse them.
      const cite = typeof o.finding === "string" ? o.finding.trim() : "";
      const finding =
        type === "learning" && Object.hasOwn(o, "finding")
          ? cite &&
            cite.length <= MAX_FINDING_CITATION_CHARS &&
            flattenMemoryText(cite) === cite
            ? cite
            : null
          : undefined;
      out.push({
        ...(status
          ? { type, scope, content, status }
          : { type, scope, content }),
        ...(kw ? { kw } : {}),
        ...(guided ? { guided: true, ...conflict } : {}),
        ...(original ? { original } : {}),
        ...(failure ? { failure } : {}),
        ...(finding !== undefined ? { finding } : {}),
      });
    }
    return { candidates: out, decoded };
  } catch {
    return { candidates: [], decoded };
  }
}

// Extract memory candidates from a model reply — the row list of
// parseCandidatesDecoded, filtering unchanged. The shape every caller
// that has no use for the decode verdict keeps.
export function parseCandidates(raw: string, max: number): CaptureCandidate[] {
  return parseCandidatesDecoded(raw, max).candidates;
}

// "provider/id" -> { providerID, id }, splitting on the FIRST "/". Returns
// null when the string has no slash or either half is empty — the caller then
// skips capture entirely rather than guessing a model.
export function parseModelRef(
  ref: unknown,
): { providerID: string; id: string } | null {
  if (typeof ref !== "string") return null;
  const i = ref.indexOf("/");
  if (i <= 0) return null;
  const providerID = ref.slice(0, i).trim();
  const id = ref.slice(i + 1).trim();
  if (!providerID || !id) return null;
  return { providerID, id };
}
