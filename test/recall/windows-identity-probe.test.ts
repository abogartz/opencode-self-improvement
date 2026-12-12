// Windows identity probe: measurements the certificate-identity defence
// cannot assume away. It answers three questions ON THE RUNNER and prints
// them as greppable `PROBE-736 key=value` lines:
//
//   1. Does Git for Windows' `ln -s` place a symlink, or copy the target —
//      under the job environment, under MSYS=winsymlinks:nativestrict set
//      explicitly, and under MSYS removed (what the job looked like before
//      the environment change)? A failed `ln` and a copied `ln` are
//      different answers, and they mean different things for every test
//      that races a symlink swap.
//   2. What do lstatSync/fstatSync report for dev/ino in number form and
//      in {bigint:true} form: agreement, is ino zero, does the number form
//      exceed 2^53 (where a double can no longer represent consecutive
//      integers), do two files created in the same directory within
//      milliseconds get distinguishable ids? The identity comparison
//      carried in src/recall/verify.ts is only as strong as the answers.
//   3. Does fs.symlinkSync itself succeed on this runner, and if not, with
//      what error code?
//
// Report, do not gate: the probe asserts only what cannot turn a correct
// platform red for the wrong reason — the {bigint:true} form really
// returns bigints, since the product path now relies on it. The one
// exception is the harness contract, not platform behaviour: `ln -s`
// under the inherited job env must place a real symlink, because the
// test-windows job declares MSYS: winsymlinks:nativestrict
// (.github/workflows/ci.yml:115-116) and R7's meaning leans on it — a
// job whose declared environment did not reach the child is a broken
// harness, not a correct platform answering differently, so that one
// shape asserts, with a failure message naming the env line. Everything
// else is printed for the log and read by a human. Windows-only: on POSIX
// the whole file skips and the suite is untouched. Nothing here imports
// store code; the probe touches only its own temp directories, and it
// registers no filesystem effects outside a running test.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const IS_WINDOWS = process.platform === "win32";

type StatFields = {
  dev: bigint | number;
  ino: bigint | number;
  size: bigint | number;
  mtimeMs: bigint | number;
};

function report(key: string, value: unknown): void {
  console.log(`PROBE-736 ${key}=${String(value)}`);
}

/** Report one stat object's identity fields under a form label. */
function reportStat(label: string, st: StatFields): void {
  report(`${label}.dev`, st.dev);
  report(`${label}.ino`, st.ino);
  report(`${label}.size`, st.size);
  report(`${label}.mtimeMs`, st.mtimeMs);
}

describe.skipIf(!IS_WINDOWS)("windows identity probe (PROBE-736)", () => {
  test("ln -s behaviour: inherited env, explicit nativestrict, MSYS removed", () => {
    const dir = mkdtempSync(join(tmpdir(), "osi-probe-736-ln-"));
    try {
      report("bun.version", Bun.version);
      report("platform", process.platform);
      const target = join(dir, "target.txt");
      writeFileSync(target, "probe-target-bytes\n");
      // Case-insensitive filter: env lookups on Windows are case-
      // insensitive, so an "msys" entry must go too or the "removed" case
      // is not the shape it claims.
      const envNoMsys = Object.fromEntries(
        Object.entries(process.env).filter(([k]) => k.toUpperCase() !== "MSYS"),
      );
      const cases: [string, Record<string, string | undefined>][] = [
        // The job environment exactly as the test process received it.
        ["inherited", { ...process.env }],
        // nativestrict set explicitly, independent of what the job carries.
        ["nativestrict", { ...process.env, MSYS: "winsymlinks:nativestrict" }],
        // MSYS stripped — the shape of a job that never set it.
        ["msys-removed", envNoMsys],
      ];
      const shapes: Record<string, string> = {};
      for (const [label, env] of cases) {
        report(`ln.${label}.msysSeen`, env["MSYS"] ?? "unset");
        const link = join(dir, `link-${label}`);
        const res = spawnSync("sh", ["-c", `ln -s '${target}' '${link}'`], {
          encoding: "utf8",
          env,
        });
        report(`ln.${label}.exit`, res.status);
        report(
          `ln.${label}.spawnError`,
          res.error
            ? ((res.error as { code?: string }).code ?? String(res.error))
            : "none",
        );
        const stderr = (res.stderr ?? "").trim();
        if (stderr) report(`ln.${label}.lnStderr`, stderr);
        let placed = false;
        let isLink = false;
        let isFile = false;
        let size: number | string = "n/a";
        try {
          const st = lstatSync(link);
          placed = true;
          isLink = st.isSymbolicLink();
          isFile = st.isFile();
          size = st.size;
        } catch {
          // Nothing at the path: ln placed nothing (a failure, not a copy).
        }
        report(`ln.${label}.placed`, placed);
        report(`ln.${label}.isSymbolicLink`, placed ? isLink : "n/a");
        report(`ln.${label}.isFile`, placed ? isFile : "n/a");
        report(`ln.${label}.size`, size);
        // A copy is a REGULAR file at the link path with the target's size;
        // a symlink is isSymbolicLink; a failure leaves nothing. Name the
        // shape directly so the log answers without interpretation.
        const shape = !placed
          ? "nothing"
          : isLink
            ? "symlink"
            : isFile
              ? "regular-file"
              : "other";
        report(`ln.${label}.shape`, shape);
        shapes[label] = shape;
      }
      // The one gate in this file, and it is the harness contract rather
      // than platform behaviour: the test-windows job declares
      // MSYS: winsymlinks:nativestrict (.github/workflows/ci.yml:115-116)
      // so the R7 swapper's `ln -s` places the symlink the race names —
      // without it `ln -s` exits 0 leaving a regular file carrying the
      // target's bytes (the msys-removed case measures exactly that), the
      // tick marker still counts, and R7 proves nothing. The declared
      // environment reaching the child is what is under test here.
      expect(
        shapes["inherited"],
        `ln -s under the inherited job env placed "${shapes["inherited"]}", ` +
          `not a symlink. .github/workflows/ci.yml:115-116 declares ` +
          `MSYS: winsymlinks:nativestrict for the test-windows job, and R7's ` +
          `symlink race only means what it says when that declared ` +
          `environment reached the child. A job whose declared env did not ` +
          `reach the child is a broken harness — restore the env line or ` +
          `fix how the job passes it — not a correct platform answering ` +
          `differently.`,
      ).toBe("symlink");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fs.symlinkSync succeeds or names its error code", () => {
    const dir = mkdtempSync(join(tmpdir(), "osi-probe-736-sym-"));
    try {
      const target = join(dir, "target.txt");
      writeFileSync(target, "probe-target-bytes\n");
      const link = join(dir, "link-node");
      try {
        symlinkSync(target, link);
        report("symlinkSync.ok", true);
        report("symlinkSync.isSymbolicLink", lstatSync(link).isSymbolicLink());
      } catch (err) {
        report("symlinkSync.ok", false);
        report("symlinkSync.code", (err as { code?: string }).code);
        report("symlinkSync.message", (err as Error).message);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("one regular file: number vs bigint forms of lstat and fstat", () => {
    const dir = mkdtempSync(join(tmpdir(), "osi-probe-736-stat-"));
    try {
      const file = join(dir, "one.txt");
      writeFileSync(file, "x".repeat(24) + "\n");
      const nL = lstatSync(file);
      const fd = openSync(file, "r");
      const nF = fstatSync(fd);
      const bL = lstatSync(file, { bigint: true });
      const bF = fstatSync(fd, { bigint: true });
      closeSync(fd);
      // The product path now relies on the bigint form existing and being
      // bigint-typed everywhere the id is read. That is the one assert here.
      expect(typeof bL.dev).toBe("bigint");
      expect(typeof bL.ino).toBe("bigint");
      expect(typeof bF.dev).toBe("bigint");
      expect(typeof bF.ino).toBe("bigint");
      reportStat("lstat.number", nL);
      reportStat("fstat.number", nF);
      reportStat("lstat.bigint", bL);
      reportStat("fstat.bigint", bF);
      report("agree.number", nL.dev === nF.dev && nL.ino === nF.ino);
      report("agree.bigint", bL.dev === bF.dev && bL.ino === bF.ino);
      report("ino.zero.number", nL.ino === 0);
      report("ino.zero.bigint", bL.ino === 0n);
      report("ino.exceedsMaxSafe.number", nL.ino > Number.MAX_SAFE_INTEGER);
      report("ino.exceeds2pow53.bigint", bL.ino > 2n ** 53n);
      // Does the number form carry the bigint exactly? A false here is the
      // u64 → double rounding the comparison must never be asked to survive.
      report("numberFormCarriesBigint", Number(bL.ino) === nL.ino);
      report("dev.exceedsMaxSafe.number", nL.dev > Number.MAX_SAFE_INTEGER);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("two files in one directory: are the pairs distinguishable", () => {
    const dir = mkdtempSync(join(tmpdir(), "osi-probe-736-pair-"));
    try {
      const a = join(dir, "pair-a.txt");
      const b = join(dir, "pair-b.txt");
      writeFileSync(a, "a\n");
      writeFileSync(b, "b\n");
      const la = lstatSync(a);
      const lb = lstatSync(b);
      const ba = lstatSync(a, { bigint: true });
      const bb = lstatSync(b, { bigint: true });
      report("pairA.number.ino", la.ino);
      report("pairB.number.ino", lb.ino);
      report("pairA.bigint.ino", ba.ino);
      report("pairB.bigint.ino", bb.ino);
      report("pair.number.devA/devB", `${la.dev}/${lb.dev}`);
      report(
        "pair.number.distinguishable",
        la.ino !== lb.ino || la.dev !== lb.dev,
      );
      report(
        "pair.bigint.distinguishable",
        ba.ino !== bb.ino || ba.dev !== bb.dev,
      );
      report(
        "pair.eitherExceedsMaxSafe",
        la.ino > Number.MAX_SAFE_INTEGER || lb.ino > Number.MAX_SAFE_INTEGER,
      );
      report("pair.mtimeMsA/mtimeMsB", `${la.mtimeMs}/${lb.mtimeMs}`);
      report("pair.mtimeMsEqual", la.mtimeMs === lb.mtimeMs);
      // If the number form collides where the bigint form does not, that is
      // the exact substitution blind spot: name it directly.
      report(
        "pair.numberCollidesButBigintDoesNot",
        la.ino === lb.ino && ba.ino !== bb.ino,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
