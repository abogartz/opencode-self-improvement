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

// First balanced [...] span, string-literal aware. null when absent or
// unbalanced (a model that truncates mid-array yields nothing, not garbage).
function firstJsonArray(text: string): string | null {
  const start = text.indexOf("[");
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
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

// Extract memory candidates from a model reply AND record the candidate
// JSON decoder's own verdict on the selected span. `decoded` is true
// exactly when firstJsonArray found a span and JSON.parse accepted it as
// an array — a literal [] decodes, and so does an array whose items all
// fail validation. A span that closes without being JSON (a bracketed
// preamble like `Draft [analysis].`, a Markdown link) decodes false, and
// so does an array that never closed. The outcome label MUST come from
// this verdict and never from a span predicate: closure without a decode
// is not an answer — `[analysis]` closes and says nothing. `decoded` is a
// property of the reply, not of `max`, so the clamp below never moves it.
// Stays total: any malformed input yields { candidates: [], decoded: false },
// never a throw. Items missing fields, with unknown types, or with content
// outside 20-600 chars are dropped; the result is clamped to `max`.
export function parseCandidatesDecoded(
  raw: string,
  max: number,
): { candidates: CaptureCandidate[]; decoded: boolean } {
  let decoded = false;
  try {
    if (typeof raw !== "string" || !raw.trim())
      return { candidates: [], decoded };
    const span = firstJsonArray(stripFences(raw));
    if (!span) return { candidates: [], decoded };
    const parsed = JSON.parse(span);
    if (!Array.isArray(parsed)) return { candidates: [], decoded };
    decoded = true;
    const out: CaptureCandidate[] = [];
    if (!(max > 0)) return { candidates: out, decoded };
    for (const item of parsed) {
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
      // Finding citation (attested findings): shape-checked here,
      // verified against the findings recorded from the tool ledger by the
      // runtime. Only a `learning` may carry one — the two gates stay
      // monotone and independent, and `failure` stays blocker-only. A newline
      // would break the logfmt row, so flattenMemoryText must be a fixed
      // point — the same discipline as `failure` above.
      const finding =
        type === "learning" && typeof o.finding === "string"
          ? (() => {
              const s = o.finding.trim();
              return s && s.length <= 200 && flattenMemoryText(s) === s
                ? s
                : undefined;
            })()
          : undefined;
      out.push({
        ...(status
          ? { type, scope, content, status }
          : { type, scope, content }),
        ...(kw ? { kw } : {}),
        ...(guided ? { guided: true, ...conflict } : {}),
        ...(original ? { original } : {}),
        ...(failure ? { failure } : {}),
        ...(finding ? { finding } : {}),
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
