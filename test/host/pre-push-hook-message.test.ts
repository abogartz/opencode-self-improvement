// The pre-push hook must not promise CI enforcement on a push:
// ci.yml runs CI on pull requests, on pushes to main, and on
// workflow_dispatch. A direct push lands on a non-main branch (the ruleset
// blocks direct pushes to main) and matches none of those, so a push with
// SKIP_GATE=1 runs no CI at all.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { removeStore } from "../helpers/remove-store.ts";

const hookPath = join(import.meta.dir, "..", "..", ".githooks", "pre-push");

// A clause asserting that CI enforces, catches, covers, guarantees or checks
// a push is the false promise, whatever its exact wording. Matching is per
// clause, not per line, so an unrelated negation elsewhere on the line
// ("no local checks ran, but CI will still enforce everything") cannot cancel
// the claim, and the verb list covers rewordings that drop the word
// "enforce". Matching the claim (not one sentence) means a reworded hook
// cannot reintroduce it.
const CLAIM =
  /\bCI\b[^;,.:—–]*\b(enforce|catch|cover|guarantee|verif|check)|\b(enforce|catch|cover|guarantee|verif|check)[^;,.:—–]*\bCI\b/i;
const NEGATED = /\b(no|not|never|nothing|neither|without)\b/i;

function falseCiClaims(text: string): string[] {
  return text
    .split("\n")
    .filter((line) =>
      line
        .split(/[;,.:—–]/)
        .some((clause) => CLAIM.test(clause) && !NEGATED.test(clause)),
    );
}

test("hook text makes no un-negated CI-enforcement claim", () => {
  expect(falseCiClaims(readFileSync(hookPath, "utf8"))).toEqual([]);
});

test("hook text states the true consequence of skipping the gate", () => {
  const text = readFileSync(hookPath, "utf8");
  expect(text).toMatch(/no CI/i);
  expect(text).toMatch(/pull request/i);
});

// The printed message is what a developer actually reads, so it is checked
// positively too: a truthful header comment alone cannot satisfy these
// assertions while the echo re-promises enforcement.
const shell = Bun.which("sh");
test.skipIf(!shell && !Bun.which("git"))(
  "skip path exits 0, mentions SKIP_GATE, states the true consequence, promises nothing about CI",
  () => {
    const cwd = mkdtempSync(join(tmpdir(), "osi236-hook-"));
    try {
      const env = { SKIP_GATE: "1", PATH: process.env.PATH ?? "" };
      // Git for Windows can run a shell hook even when sh is absent from PATH.
      if (!shell) {
        const init = Bun.spawnSync(["git", "init", "--quiet"], { cwd, env });
        expect(init.exitCode).toBe(0);
      }
      const command = shell
        ? [shell, hookPath]
        : [
            "git",
            "-c",
            `core.hooksPath=${dirname(hookPath)}`,
            "hook",
            "run",
            "pre-push",
          ];
      const proc = Bun.spawnSync(command, { cwd, env });
      expect(proc.exitCode).toBe(0);
      // Git forwards hook output to stderr.
      const out = (shell ? proc.stdout : proc.stderr).toString();
      expect(out).toContain("SKIP_GATE");
      expect(out).toMatch(/no CI/i);
      expect(out).toMatch(/pull request/i);
      expect(falseCiClaims(out)).toEqual([]);
    } finally {
      removeStore(cwd);
    }
  },
);

test("non-skip path is text-pinned to run the merge gate and exit 1 (not executed)", () => {
  const text = readFileSync(hookPath, "utf8");
  expect(text).toMatch(/bun run gate/);
  expect(text).toMatch(/exit 1/);
});
