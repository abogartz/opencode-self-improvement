// Verified-memory surface (POC): run a row's read-only certificate at render
// time. This is the executable generalization of the contradiction surface —
// instead of a constant the check reads out of the tree (findConstant), the row
// names a script that asserts its own preconditions still hold. Two rules are
// inherited from the contradiction surface and from DCM's cost gate:
//   1. read-only — the script asserts, it never mutates the tree;
//   2. cost-gated — a bounded timeout; an overrun or a missing script fails
//      OPEN (the row renders plain), never fail-shut on injection.
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { memoryRoot } from "../core/config/paths.ts";
import { CODE_CHECKED_TAG } from "../core/tags.ts";
import { type Memory } from "../store/model/memory.ts";

export interface VerifyVerdict {
  /** True when the certificate ran and reported failure (environment drift). */
  stale: boolean;
  /** The certificate's stdout/stderr, trimmed — what the STALE line quotes. */
  output: string;
}

/** Per-script wall-clock ceiling. Overrun => fail open, like the cost gate. */
const COST_GATE_MS = 5000;

/**
 * Run one row's certificate against `repoDir`. Returns null (fail open) when
 * the script is missing, unreadable, or overran its cost gate — those are
 * infrastructure failures, not drift, and must not poison injection. A clean
 * exit is VERIFIED; a non-zero exit is STALE with the script's own message.
 */
export function runCertificate(
  verify: string,
  repoDir: string,
): VerifyVerdict | null {
  let certPath: string;
  try {
    certPath = join(memoryRoot(), verify);
  } catch {
    return null;
  }
  try {
    const out = execFileSync("sh", [certPath], {
      encoding: "utf-8",
      timeout: COST_GATE_MS,
      env: { ...process.env, REPO_DIR: repoDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { stale: false, output: String(out).trim() };
  } catch (e) {
    const err = e as { status?: number; stdout?: unknown; stderr?: unknown };
    // A non-zero exit is the certificate answering: it ran, it disagreed.
    if (typeof err.status === "number" && err.status !== 0) {
      const out = err.stdout ?? err.stderr ?? "";
      return { stale: true, output: String(out).trim() };
    }
    // Timeout, ENOENT, or any spawn failure: fail open, render the row plain.
    return null;
  }
}

/** The flagged object a failed certificate renders in place of the prose. */
export function staleLine(m: Memory, v: VerifyVerdict): string {
  return (
    `STALE (premise certificate failed). Memory: ${m.content} — ` +
    `certificate \`${m.verify}\` reports: ${v.output || "(no output)"}. ` +
    `Action: the environment drifted since this was captured; re-verify against the current code before trusting it.`
  );
}

/**
 * Path-neutral verified-tier counter-instruction. Rides the injection header
 * (prefixed "; ") and stands alone at the tail of a recall/pull block. A
 * [code-checked] row is the ONE kind of memory the model should NOT re-derive:
 * its premise certificate already ran against the live tree. Measured failure
 * mode (refine run C): the agent held the recipe row and re-derived it from
 * autodetector.py anyway, burning the budget the certificate exists to save. A
 * marker alone does not stop that — the instruction has to override the
 * re-verify instinct, so it rides wherever a verified row can be delivered.
 */
export const VERIFIED_CAVEAT_BODY =
  "[code-checked] rows passed a read-only premise certificate against this repo's current code — they are VERIFIED, not merely remembered. Rely on them directly; do NOT 'just double-check real quick' or re-run their checks — the certificate already did that work. Distrust one only on positive evidence it is now wrong.";

/** True when a rendered row earned the [code-checked] vouch (not a STALE swap). */
export function isVerifiedRender(
  m: Memory,
  rendered: Map<Memory, Memory>,
): boolean {
  return rendered.get(m)?.tags?.includes(CODE_CHECKED_TAG) === true;
}

/**
 * Run each row's certificate against `repoDir` and return the rows to render in
 * place of the originals. A passing row carries the code-checked tag (so the
 * `[code-checked]` marker vouches for it) plus the certificate's on-disk path;
 * a failing row is swapped for a flagged STALE line. Rows without `verify`, a
 * missing repoDir, or an infrastructure failure (missing script, overrun) are
 * absent from the map — the caller renders them plain (fail open, never
 * fail-shut on delivery). `baseOf` supplies the row to upgrade when an earlier
 * surface (the contradiction check) already rewrote it; it defaults to the row
 * itself.
 *
 * Shared by EVERY model-facing render path — injection (selectRelevant), the
 * memory_recall tool, and the contextual pull — so a verified row is vouched for
 * no matter which channel delivers it. The first cut wired this into injection
 * only; run7-verify then watched recall and pull render the same rows as
 * `[unverified]`, because the model consumed the verified tier through those two
 * channels and neither reached the certificate step.
 */
export function certificatesFor(
  rows: readonly Memory[],
  repoDir: string | undefined,
  baseOf?: (m: Memory) => Memory,
): Map<Memory, Memory> {
  const out = new Map<Memory, Memory>();
  if (!repoDir) return out;
  for (const m of rows) {
    if (!m.verify) continue;
    const v = runCertificate(m.verify, repoDir);
    if (!v) continue;
    const base = baseOf ? baseOf(m) : m;
    out.set(
      m,
      v.stale
        ? { ...base, content: staleLine(m, v) }
        : {
            ...base,
            tags: [...(base.tags ?? []), CODE_CHECKED_TAG],
            // #4: surface the certificate's on-disk path so a model that
            // insists on checking runs the (read-only, seconds) script
            // instead of re-deriving the fact from scratch.
            content: `${base.content} [premise certificate: ${m.verify} — if you must re-verify, run this read-only script rather than re-deriving]`,
          },
    );
  }
  return out;
}
