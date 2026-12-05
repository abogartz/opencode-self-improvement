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