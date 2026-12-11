// Verified-memory surface: run a row's certificate at render time. This
// is the executable generalization of the contradiction surface — instead of a
// constant the check reads out of the tree (findConstant), the row names a
// script that asserts its own preconditions still hold. Execution itself is
// opt-in: nothing in the store runs unless OPENCODE_MEMORY_ALLOW_CERT_EXEC is
// truthy in the plugin process's own environment — the check rides the shared
// executor every certificate passes through, read per call, so a row carrying
// a certificate renders plain until the operator grants it. Three rules are
// inherited from the contradiction surface and from DCM's cost gate:
//   1. read-only is a CONVENTION the script author keeps, not a property the
//      engine measures. The engine confines the script path to the memory root
//      and gives the child a minimal environment, but nothing checks what the
//      script does between those walls — an exit code cannot measure
//      read-only;
//   2. cost-gated — a bounded timeout; an overrun or a missing script fails
//      OPEN (the row renders plain), never fail-shut on injection. The
//      per-script gate is not the render's budget: certificatesFor spends at
//      most RENDER_BUDGET_MS across the whole fan-out;
//   3. the bytes that run are the bytes that were checked. The confinement
//      check resolves the path and records the identity of the file it
//      resolved to; the open that follows refuses anything that is not that
//      file — O_NOFOLLOW where the platform has it, an identity comparison
//      on every platform — and the child executes a frozen copy, so a store
//      writer racing the check cannot substitute the file the certificate
//      runs. The identity rides bigint end to end: on Windows the reported
//      inode is a 64-bit NTFS file index, and the number form can exceed
//      2^53, where a double folds two different files onto one value and
//      the comparison cannot refuse what it never saw differ.
//
// The vouch this file performs is file identity inside the store, NOT
// content authorship. Anyone who can write the store can author certificate
// bytes; what the check vouches is that the bytes which run come from the
// file that was checked — a regular file a store writer authored inside the
// store is inside the vouch by construction. Confinement plus identity
// binding refuse laundering execution out of the store and substitution in
// the window between check and open; they do not make a certificate's
// content trustworthy, and they do not cover in-place rewrites.
//
// The writer validates references at the single write choke point
// (store/files/append.ts): store-relative, confined, an existing regular
// file. That validation is hygiene, not a vouch — the store is editable
// out-of-band, so the render-time confinement below stays the enforcement
// point.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { allowCertExec, memoryRoot } from "../core/config/paths.ts";
import { CODE_CHECKED_TAG } from "../core/tags.ts";
import type { Memory } from "../store/model/memory.ts";
import { recordSyncBestEffort } from "../telemetry/record.ts";

export interface VerifyVerdict {
  /** True when the certificate ran and reported failure (environment drift). */
  stale: boolean;
  /** The certificate's stdout/stderr, trimmed — what the STALE line quotes. */
  output: string;
  /**
   * The certificate's confined absolute on-disk path — the path the engine
   * actually ran. Rendered references (the verified suffix, the STALE line)
   * quote this, never the raw store-relative `verify` value: a rendered row
   * is read from the host project's working directory, where a
   * store-relative path resolves to nothing.
   */
  path: string;
}

/** Per-script wall-clock ceiling. Overrun => fail open, like the cost gate. */
const COST_GATE_MS = 5000;

/**
 * Aggregate wall-clock ceiling for ONE render's certificate fan-out. The
 * per-script gate bounds a script, not the render: measured, two 1s
 * certificates through certificatesFor took 2041ms — a sequential sum, worst
 * case N rows × COST_GATE_MS. Once the budget is spent the remaining rows
 * render plain — fail open, like any infrastructure failure.
 *
 * Verdicts are re-derived on every render: a verdict vouches the tree AS OF
 * its run, and a lifetime cache would vouch a premise the tree has since
 * drifted — the one thing a certificate exists to catch. What is shared
 * within a render is the work: certificatesFor's memo runs each distinct
 * certificate CONTENT once, however many rows name it.
 */
const RENDER_BUDGET_MS = 2 * COST_GATE_MS;

/** Cap on certificate size: a "script" this large is not a certificate. */
const MAX_CERT_BYTES = 1024 * 1024;

/**
 * Cap on certificate output. The redirect file is read to at most this
 * size; output past it fails open (a null verdict) rather than quoting an
 * unbounded string into the model-facing STALE line.
 */
const MAX_OUTPUT_BYTES = 1024 * 1024;

/**
 * Confine a certificate reference to the memory root, or null. `verify` is
 * store data — a day-file field, reachable by anyone who can edit or copy the
 * store — so it is untrusted input: an absolute value or a `..` segment must
 * never point the child at a path outside the store, and a symlink inside the
 * store must not launder one out. A refused or missing script fails open like
 * any other infrastructure failure: the caller renders the row plain.
 *
 * Also the write choke point's validation rule (append.ts normalizeVerify):
 * the writer must not store a reference this function would refuse at render.
 *
 * The path alone is not enough for the render path: a confinement check and
 * the open that follows are separated by a window a store writer can race, so
 * the render path uses confineCertificateWithIdentity, which also records the
 * identity of the file the check resolved. This wrapper stays for callers that
 * only need the confined path (the write choke point validates, it does not
 * open).
 */
export function confineCertificate(verify: string): string | null {
  return confineCertificateWithIdentity(verify)?.path ?? null;
}

/**
 * The file a confinement check vouched for: the resolved, store-confined path
 * plus the identity of the file at that path when the check resolved it.
 * `readCertificateContent` refuses anything whose opened identity is not this
 * one, so a swap between check and open cannot change what the certificate
 * runs.
 */
export interface ConfinedCertificate {
  /** The fully resolved, store-confined path the check resolved. */
  path: string;
  /**
   * File identity at check time — compared against the opened file. bigint
   * end to end: both values come from a {bigint:true} stat, so a 64-bit
   * NTFS file index reaches the comparison without ever rounding through a
   * double — a number-form id above 2^53 cannot tell two files apart.
   */
  dev: bigint;
  ino: bigint;
  /**
   * Size and mtime of the same file: the fallback identity for the case
   * where the filesystem reports no inode (ino 0n). Weak — a substitute
   * crafted to match both passes — but non-vacuous where ino is not.
   * Numbers, not bigints: magnitudes far below 2^53, unlike the id.
   */
  size: number;
  mtimeMs: number;
}

/**
 * confineCertificate plus the check-time identity of the resolved file —
 * how the identity is captured (lstat, bigint), and why, is documented at
 * certificateIdentity. A failed capture refuses the row like every other
 * failure here: fail open, never fail into running something unstat'd.
 */
export function confineCertificateWithIdentity(
  verify: string,
): ConfinedCertificate | null {
  let root: string;
  try {
    root = realpathSync(memoryRoot());
  } catch {
    return null;
  }
  let real: string;
  try {
    real = realpathSync(join(root, verify));
  } catch {
    return null;
  }
  const rel = relative(root, real);
  const inside =
    !!rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  if (!inside) return null;
  const identity = certificateIdentity(real);
  if (!identity) return null;
  return { path: real, ...identity };
}

/**
 * The identity of the file at `path`, or null when it cannot be stat'd.
 * Exported for the identity tests: the file-vanished window between
 * confinement and open is the same lstat failure this exercises, and a
 * missing path is the deterministic way to drive it.
 *
 * The identity is captured with lstat, not stat: the resolved path is the
 * check's answer, and if a symlink has appeared at it since — the race this
 * file defends — the link's own identity is exactly what the open, which
 * follows links on the platforms without O_NOFOLLOW, cannot match. A stat
 * that fails (the file vanished between resolution and stat) refuses, like
 * every other failure here: fail open for the row, never fail into running
 * something that was not checked.
 *
 * {bigint:true}: the {dev, ino} pair never passes through a double on this
 * path. On Windows st_ino is the NTFS file index, a 64-bit value that
 * exceeds 2^53 routinely, and the number form would let two different
 * files arrive at the comparison as one.
 */
export function certificateIdentity(
  path: string,
): Pick<ConfinedCertificate, "dev" | "ino" | "size" | "mtimeMs"> | null {
  try {
    const st = lstatSync(path, { bigint: true });
    return {
      dev: st.dev,
      ino: st.ino,
      size: Number(st.size),
      mtimeMs: Number(st.mtimeMs),
    };
  } catch {
    return null;
  }
}

/**
 * Read the certificate's bytes through a pinned file descriptor, and prove
 * the bytes belong to the file that was checked. Two defenses, both load-
 * bearing:
 *
 * O_NOFOLLOW refuses a symlink AT OPEN on the platforms that have it.
 * Windows has none — the flag is 0 there and the open follows links — so on
 * Windows the identity comparison alone carries the refusal at open: the
 * file the open landed on must be the file the check resolved, {dev, ino}
 * equal at the full width the filesystem reports (bigint end to end — a
 * number-form NTFS file index can exceed 2^53, and a lossy conversion makes
 * the comparison blind to exactly the substitutions it exists to refuse).
 * The comparison's reach is the reach of the identity fields the platform
 * reports, so it is measured, never assumed: test/recall/
 * windows-identity-probe.test.ts reports what the Windows runner gives.
 * A swap after the open is already safe, because the fd is pinned to the
 * inode it opened and the child runs a frozen copy written from these bytes.
 *
 * On POSIX the comparison is not redundant: O_NOFOLLOW refuses symlinks
 * only, so a regular file renamed over the path between check and open
 * passes it — the identity comparison refuses that swap too.
 *
 * fstat requires a regular file (not a directory, fifo or device), and the
 * read is bounded. Where the filesystem reports no inode (ino 0n), the
 * comparison degrades to size + mtime — see sameCertificateFile for what
 * that branch is and is not. An identity refusal writes a best-effort
 * evidence line (cert_identity_refused) naming the branch that refused and
 * both identities compared: a refusal indistinguishable from a missing
 * script is a silent boundary, and silent boundaries do not get debugged.
 *
 * Exported for the identity tests: the swap-refusal proof drives the real
 * open and comparison, not a re-implementation of them.
 */
export function readCertificateContent(
  cert: ConfinedCertificate,
): Buffer | null {
  // Single-open discipline: the path is opened exactly once and every later
  // look (both fstats below) re-observes the SAME fd. Opening the path a
  // second time "just to re-check" re-creates the window between the opens.
  let fd: number;
  try {
    fd = openSync(cert.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    return null;
  }
  try {
    // The numeric fstat carries the regular-file check and the read budget
    // (a numeric size); the identity is read from the SAME pinned fd in
    // bigint form, so the {dev, ino} comparison never sees a rounded id.
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_CERT_BYTES) return null;
    const opened = fstatSync(fd, { bigint: true });
    const openedId = {
      dev: opened.dev,
      ino: opened.ino,
      size: Number(opened.size),
      mtimeMs: Number(opened.mtimeMs),
    };
    if (!sameCertificateFile(cert, openedId)) {
      recordSyncBestEffort(
        "cert_identity_refused",
        {
          branch: refusalBranch(cert),
          checked_dev: cert.dev.toString(),
          checked_ino: cert.ino.toString(),
          checked_size: cert.size,
          checked_mtime_ms: cert.mtimeMs,
          opened_dev: openedId.dev.toString(),
          opened_ino: openedId.ino.toString(),
          opened_size: openedId.size,
          opened_mtime_ms: openedId.mtimeMs,
          path: cert.path,
        },
        false,
      );
      return null;
    }
    const bytes = Buffer.alloc(MAX_CERT_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, length);
      if (!count) break;
      length += count;
    }
    return length > MAX_CERT_BYTES ? null : bytes.subarray(0, length);
  } finally {
    closeSync(fd);
  }
}

/**
 * Which branch of the comparison decides for this identity — the one the
 * refusal diagnostic names. Read from the same predicate the comparison
 * branches on, so the diagnostic cannot drift from the decision.
 */
function refusalBranch(
  checked: Pick<ConfinedCertificate, "ino">,
): "id" | "size_mtime" {
  return checked.ino !== 0n ? "id" : "size_mtime";
}

/**
 * Does the file that was opened carry the identity the check recorded?
 * Exported for the unit tests: every refusal case (wrong inode, wrong
 * device, the ino-less fallback) is a comparison of two identities, and
 * synthetic ones pin each branch without racing the filesystem.
 */
export function sameCertificateFile(
  checked: Pick<ConfinedCertificate, "dev" | "ino" | "size" | "mtimeMs">,
  opened: Pick<ConfinedCertificate, "dev" | "ino" | "size" | "mtimeMs">,
): boolean {
  if (refusalBranch(checked) === "id") {
    // Identity available: the pair is the file's. A different inode means a
    // different file (or a recreated one — both are swaps); a different
    // device means a different volume. The comparison is bigint-to-bigint:
    // on Windows st_ino is the NTFS file index, a 64-bit value that exceeds
    // 2^53 routinely, and the float64 every number field rides would fold
    // neighbouring ids into one value — two different files would compare
    // as the same file, and the read would run the substitute's bytes.
    return opened.dev === checked.dev && opened.ino === checked.ino;
  }
  // No inode to compare (ino 0n): comparing 0n to 0n would pass for any
  // file, so fall back to the weaker size + mtime discriminator rather than
  // let the check go vacuous. This branch is weak BY DESIGN and craftable:
  // a substitute built to match size and mtime passes it. It is the floor
  // that keeps an id-less filesystem non-vacuous, not a sound identity test.
  return opened.size === checked.size && opened.mtimeMs === checked.mtimeMs;
}

/**
 * Read a certificate's redirected output after the child is gone. Bounded
 * like the certificate read itself: a non-regular file or output past
 * MAX_OUTPUT_BYTES fails open (null), never quotes an unbounded string. A
 * backgrounded grandchild may still hold the file open; the read takes what
 * is there, up to the cap.
 */
function readOutputFile(path: string): Buffer | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY);
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_OUTPUT_BYTES) return null;
    const bytes = Buffer.alloc(stat.size);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, length);
      if (!count) break;
      length += count;
    }
    return bytes.subarray(0, length);
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * Run the certificate's bytes in a frozen temp copy. The copy gives the
 * executed file a life of its own: check-time and open-time see the same
 * bytes, and nothing can swap the file under a running certificate. The kill
 * is SIGKILL — the ceiling may not assume the child's cooperation: a
 * certificate trapping SIGTERM blocked the synchronous render for its full
 * duration until the gate stopped assuming death by SIGTERM.
 *
 * The child's stdout is redirected to a file, not a pipe, and that shape is
 * measured, not assumed. A synchronous spawn with pipe stdio returns when
 * every pipe writer has closed, so a certificate that backgrounds any
 * process holding stdout blocks the render for the full gate and loses its
 * vouch — measured on the pipe shape: a `sleep 6 & exit 0` certificate,
 * direct child gone at 0ms, cost the render 5004-5006ms and a null verdict,
 * at the 5s gate and under a 20s budget alike (the per-script timeout is
 * min(gate, remaining)). With a file there is nothing to drain: the spawn
 * returns when the direct child exits, so a backgrounded process — one that
 * outlives the exit or the kill — cannot hold the render. What the gate
 * still prices: a direct child that overruns costs the full gate and the
 * row renders plain.
 */
function executeCertificateContent(
  content: Buffer,
  repoDir: string,
  timeoutMs: number,
  certPath: string,
): { verdict: VerifyVerdict | null; spentMs: number } {
  // Operator opt-in gate, read from the plugin process's environment per
  // call. Every execution path passes through here — the single-row runner
  // and certificatesFor's batch fan-out alike — so this one check covers
  // every render channel; off by default, no certificate runs.
  if (!allowCertExec()) return { verdict: null, spentMs: 0 };

  const dir = mkdtempSync(join(tmpdir(), "osi-cert-"));
  try {
    const tmp = join(dir, "cert.sh");
    writeFileSync(tmp, content, { mode: 0o700 });
    const outPath = join(dir, "out.log");
    let outFd: number;
    try {
      outFd = openSync(outPath, "w");
    } catch {
      // Unwritable temp dir: an infrastructure failure, fail open.
      return { verdict: null, spentMs: 0 };
    }
    const t0 = Date.now();
    try {
      const r = spawnSync("sh", [tmp], {
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        // Minimal environment: the certificate gets the repo it checks and the
        // PATH the shell needs. The plugin's own environment — tokens, keys,
        // anything a host injects — is not the certificate's to inherit: the
        // script is store data, and store data does not get the process's
        // credentials by default.
        env: { PATH: process.env.PATH ?? "", REPO_DIR: repoDir },
        // stdout to a file, stderr ignored: nothing has ever quoted stderr
        // (the STALE line quotes stdout), and a pipe here is what let a
        // backgrounded process hold the render.
        stdio: ["ignore", outFd, "ignore"],
      });
      const spentMs = Date.now() - t0;
      const out = readOutputFile(outPath);
      // A non-zero exit is the certificate answering: it ran, it disagreed.
      if (typeof r.status === "number" && r.status !== 0) {
        if (out === null) return { verdict: null, spentMs };
        return {
          verdict: {
            stale: true,
            output: out.toString("utf-8").trim(),
            path: certPath,
          },
          spentMs,
        };
      }
      if (r.status === 0) {
        // A clean exit: the certificate's own stdout, capped. Output past
        // the cap fails open, as the pipe shape's maxBuffer overflow did.
        if (out === null) return { verdict: null, spentMs };
        return {
          verdict: {
            stale: false,
            output: out.toString("utf-8").trim(),
            path: certPath,
          },
          spentMs,
        };
      }
      // Timeout, ENOENT, or any spawn failure: fail open, render the row plain.
      return { verdict: null, spentMs };
    } finally {
      closeSync(outFd);
    }
  } finally {
    // Best-effort cleanup: a backgrounded process may still hold the output
    // file (Windows refuses to unlink an open file), and a failed unlink
    // must not turn a finished certificate into a render failure. A leaked
    // temp dir is harmless.
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignored
    }
  }
}

/**
 * Run one row's certificate against `repoDir`. Returns null (fail open) when
 * the script is missing, unreadable, not a regular file, or overran its cost
 * gate — those are infrastructure failures, not drift, and must not poison
 * injection. A clean exit is VERIFIED; a non-zero exit is STALE with the
 * script's own message.
 */
export function runCertificate(
  verify: string,
  repoDir: string,
): VerifyVerdict | null {
  const confined = confineCertificateWithIdentity(verify);
  if (!confined) return null;
  const content = readCertificateContent(confined);
  if (!content) return null;
  return executeCertificateContent(
    content,
    repoDir,
    COST_GATE_MS,
    confined.path,
  ).verdict;
}

/** The flagged object a failed certificate renders in place of the prose. */
export function staleLine(m: Memory, v: VerifyVerdict): string {
  return (
    `STALE (premise certificate failed). Memory: ${m.content} — ` +
    `certificate \`${v.path}\` reports: ${v.output || "(no output)"}. ` +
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
  "[code-checked] rows passed a premise certificate against this repo's current code — they are VERIFIED, not merely remembered. Rely on them directly; do NOT 'just double-check real quick' or re-run their checks — the certificate already did that work. Distrust one only on positive evidence it is now wrong.";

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
 * a failing row is swapped for a flagged STALE line. Rows without `verify`, or
 * a missing repoDir, are absent from the map. An infrastructure failure
 * (missing script, refusal, overrun, a spent render budget, or the gate being
 * off) fails open: a row that carries CODE_CHECKED_TAG is returned with the
 * tag stripped — capture writes that tag on numeric agreement with the tree,
 * with no certificate run, and the marker may only ever mean "this render's
 * certificate passed" — and any other row is absent. Either way the caller
 * renders it plain (fail open, never fail-shut on delivery). `baseOf` supplies
 * the row to upgrade when an earlier surface (the contradiction check) already
 * rewrote it; it defaults to the row itself.
 *
 * Cost shape: the per-script gate is not the render's budget —
 * `budgetMs` bounds the fan-out's aggregate (default RENDER_BUDGET_MS), and a
 * per-render memo runs each distinct certificate CONTENT once per render,
 * however many rows name it. Verdicts are re-derived on every render: a
 * lifetime cache would vouch a premise the tree has since drifted.
 *
 * Shared by EVERY model-facing render path — injection (selectRelevant), the
 * memory_recall tool, the contextual pull, the compaction anchor, and the
 * frontier — so a verified row is vouched for no matter which channel delivers
 * it. The first cut wired this into injection only; run7-verify then watched
 * recall and pull render the same rows as `[unverified]`, because the model
 * consumed the verified tier through those two channels and neither reached
 * the certificate step.
 */
export function certificatesFor(
  rows: readonly Memory[],
  repoDir: string | undefined,
  baseOf?: (m: Memory) => Memory,
  budgetMs: number = RENDER_BUDGET_MS,
): Map<Memory, Memory> {
  const out = new Map<Memory, Memory>();
  if (!repoDir) return out;
  const memo = new Map<string, VerifyVerdict | null>();
  let spent = 0;
  for (const m of rows) {
    if (!m.verify) continue;
    const confined = confineCertificateWithIdentity(m.verify);
    let v: VerifyVerdict | null;
    const remaining = budgetMs - spent;
    if (remaining <= 0) {
      // Aggregate budget spent: the row renders plain, fail open.
      v = null;
    } else {
      const content = confined ? readCertificateContent(confined) : null;
      if (!content || !confined) {
        v = null;
      } else {
        const key = createHash("sha256").update(content).digest("hex");
        if (memo.has(key)) {
          v = memo.get(key) ?? null;
        } else {
          const run = executeCertificateContent(
            content,
            repoDir,
            Math.min(COST_GATE_MS, remaining),
            confined.path,
          );
          v = run.verdict;
          spent += run.spentMs;
          memo.set(key, v);
        }
      }
    }
    if (!v) {
      // Fail open: the certificate never answered (missing, refused, overrun,
      // budget spent, or gate off), so nothing in this render vouched for the
      // row. An inherited CODE_CHECKED_TAG must not ride: the [code-checked]
      // marker would vouch while no certificate passed, and the channels'
      // caveat (which requires a pass) would decline to ride beside it. Strip
      // it exactly as the stale branch does. Only rows that actually carry the
      // tag enter the map, so a stripped row never widens the caveat-fit
      // header for rows that will render unverified.
      const plain = baseOf ? baseOf(m) : m;
      if ((plain.tags ?? []).includes(CODE_CHECKED_TAG)) {
        out.set(m, {
          ...plain,
          tags: (plain.tags ?? []).filter((t) => t !== CODE_CHECKED_TAG),
        });
      }
      continue;
    }
    // The memo keys on content, so a twin row's verdict can carry a twin's
    // path; the render quotes THIS row's confined path, never the memo's.
    const rv = { ...v, path: confined ? confined.path : v.path };
    const base = baseOf ? baseOf(m) : m;
    out.set(
      m,
      rv.stale
        ? {
            ...base,
            // A failed certificate must not inherit CODE_CHECKED_TAG. Capture
            // writes that tag on rows whose numeric claim agreed with the
            // tree; a row that keeps it here still renders the [code-checked]
            // marker and trips both vouch predicates, so a STALE line rides
            // beside a "rely on it" caveat. The tag may only ever mean "this
            // render's certificate passed", so the stale branch strips it.
            tags: (base.tags ?? []).filter((t) => t !== CODE_CHECKED_TAG),
            content: staleLine(m, rv),
          }
        : {
            ...base,
            tags: [...(base.tags ?? []), CODE_CHECKED_TAG],
            // #4: surface the certificate's on-disk path so a model that
            // insists on checking runs the (seconds) script instead of
            // re-deriving the fact from scratch.
            content: `${base.content} [premise certificate: ${rv.path} — if you must re-verify, run this script rather than re-deriving]`,
          },
    );
  }
  return out;
}
