// The README is the install contract a new reader follows. This test takes the
// install line out of the page's own text — never out of a copy of the
// command elsewhere in the repo — and runs it in a scratch HOME, then asserts
// the host's tool list contains `memory_recall`. If the prose and the product
// disagree, this fails.
//
// The live leg runs only when the host CLI is on PATH; CI's unit job ships
// neither `pi` nor `opencode`, so the leg skips there and the static
// extraction check below is the CI-visible half.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const FRONT_README = join(ROOT, "README.md");

// Resolve the host CLI the way a user's own shell would: PATH with the repo's
// vendored node_modules/.bin removed, so the user's host CLI wins over the
// SDK's bundled CLI shipped in this checkout.
const USER_PATH = (process.env.PATH ?? "")
  .split(delimiter)
  .filter((dir) => dir && !/node_modules[\\/]\.bin$/.test(dir))
  .join(delimiter);

function userBin(name: string) {
  for (const dir of USER_PATH.split(delimiter)) {
    for (const ext of ["", ".cmd", ".exe", ".ps1"]) {
      const candidate = join(dir, name + ext);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

const OPENCODE_CLI = userBin("opencode");
if (!OPENCODE_CLI)
  console.log(
    "readme-install: opencode CLI not on PATH; the OpenCode live leg cannot run",
  );

/** The install line from the first fenced sh block of a host README. */
function installLine(readmePath: string, prefix: string) {
  const text = readFileSync(readmePath, "utf8");
  const block = text.match(/```sh\r?\n([\s\S]*?)```/);
  if (!block) return undefined;
  return block[1]
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.startsWith(prefix));
}

function runCommand(line: string, cwd: string, env: Record<string, string>) {
  const parts = line.split(/\s+/);
  return Bun.spawnSync(parts, {
    cwd,
    env: { ...process.env, PATH: USER_PATH, ...env },
  });
}

describe("the host README is the install contract", () => {
  test("the front page leads with an install line", () => {
    const line = installLine(FRONT_README, "opencode plugin add");
    expect(
      line,
      "no opencode install line found in the first fenced sh block",
    ).toBeDefined();
  });
});

describe.skipIf(!OPENCODE_CLI)("live install from the front README", () => {
  test("the OpenCode install line registers memory_recall in a scratch HOME", async () => {
    // Resolved through the harness so the Windows cmd-shim case is handled.
    const harness = await import("../../e2e/support/harness.ts");
    const fake = await harness.startFake();
    let guest: import("../../e2e/support/harness.ts").Guest | undefined;
    try {
      // Placeholder plugin path: the project config is rewritten below so the
      // plugin comes from the global config via the documented install route.
      guest = harness.makeGuest(fake, "package-name-placeholder");
      const config = JSON.parse(
        readFileSync(join(guest.projDir, "opencode.json"), "utf8"),
      );
      delete config.plugins;
      writeFileSync(
        join(guest.projDir, "opencode.json"),
        JSON.stringify(config, null, 2),
      );
      const line = installLine(FRONT_README, "opencode plugin add");
      if (!line) throw new Error("no opencode install line found");
      const install = runCommand(line, guest.root, { ...guest.env });
      expect(
        install.exitCode,
        `${line}\n${install.stdout.toString().slice(0, 500)}\n${install.stderr.toString().slice(0, 500)}`,
      ).toBe(0);
      await fake.setSteps({ "INSTALL::marker": [{ content: "INSTALL-DONE" }] });
      const run = await harness.turn(fake, guest, "INSTALL::marker hello");
      const loadFailure = harness.loadFailure(run);
      expect(loadFailure, run.stderr.slice(0, 500)).toBeUndefined();
      const tools = await harness.toolsOffered(fake);
      expect(
        tools,
        `the documented install line did not register memory_recall\n${JSON.stringify(run.events.slice(0, 3)).slice(0, 500)}`,
      ).toContain("memory_recall");
    } finally {
      if (guest) rmSync(guest.root, { recursive: true, force: true });
      fake.stop();
    }
  }, 120_000);
});
