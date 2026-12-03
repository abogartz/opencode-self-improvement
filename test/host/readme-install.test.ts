// The README is the install contract a new reader follows. This test takes the
// install line out of the page's own text — never out of a copy of the
// command elsewhere in the repo — and runs it in a scratch HOME, then asserts
// the host's tool list contains `memory_recall`. If the prose and the product
// disagree, this fails.
//
// The live legs run only when the host CLI is on PATH; CI's unit job ships
// neither `pi` nor `opencode`, so the legs skip there and the static
// extraction checks below are the CI-visible half. On a machine whose default
// Node predates Pi's floor, npm engine-filters the unpinned install to a
// Bun-requiring package, so the Pi leg fails on a plain-pi session by design
// of the environment — that failure is the honest surface of the skew, not a
// pretend pass.
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const PI_README = join(ROOT, "README.pi.md");
const FRONT_README = join(ROOT, "README.md");
const FAKE_MODEL = join(ROOT, "e2e", "support", "fake-model.ts");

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

const PI_CLI = userBin("pi");
const OPENCODE_CLI = userBin("opencode");
if (!PI_CLI)
  console.log("readme-install: pi CLI not on PATH; the Pi live leg cannot run");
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

/** A scripted local model; its request log carries the tools the host offers. */
async function startFakeModel() {
  const dir = mkdtempSync(join(tmpdir(), "readme-install-fake-"));
  writeFileSync(
    join(dir, "steps.json"),
    JSON.stringify({ "INSTALL::marker": [{ content: "INSTALL-DONE" }] }),
  );
  const child = Bun.spawn([process.execPath, FAKE_MODEL], {
    env: { ...process.env, SMOKE_DIR: dir, FAKE_PORT: "0" },
    stdout: "ignore",
    stderr: "ignore",
  });
  const portFile = join(dir, "port");
  let port = 0;
  for (let i = 0; i < 200; i++) {
    if (port) break;
    if (existsSync(portFile)) {
      const value = Number(readFileSync(portFile, "utf8"));
      if (value > 0) {
        try {
          const r = await fetch(`http://127.0.0.1:${value}/healthz`);
          if (r.ok) port = value;
        } catch {}
      }
    }
    if (!port) await Bun.sleep(50);
  }
  if (!port) {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
    throw new Error("fake model did not come up");
  }
  return {
    dir,
    port,
    stop() {
      child.kill();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function requestTools(fakeDir: string) {
  const log = join(fakeDir, "requests.jsonl");
  if (!existsSync(log)) return [];
  const tools = [];
  for (const line of readFileSync(log, "utf8").trim().split("\n")) {
    try {
      const body = JSON.parse(line);
      if (Array.isArray(body.tools) && body.tools.length) {
        for (const t of body.tools) tools.push(t.function?.name ?? t.name);
      }
    } catch {}
  }
  return tools;
}

function runCommand(line: string, cwd: string, env: Record<string, string>) {
  const parts = line.split(/\s+/);
  return Bun.spawnSync(parts, {
    cwd,
    env: { ...process.env, PATH: USER_PATH, ...env },
  });
}

describe("the host READMEs are the install contract", () => {
  test("the front page leads with an install line", () => {
    const line = installLine(FRONT_README, "opencode plugin add");
    expect(
      line,
      "no opencode install line found in the first fenced sh block",
    ).toBeDefined();
  });

  test("the Pi page leads with an install line", () => {
    const line = installLine(PI_README, "pi install");
    expect(
      line,
      "no pi install line found in the first fenced sh block",
    ).toBeDefined();
  });
});

describe.skipIf(!PI_CLI)("live install from the Pi README", () => {
  const piScratch: string[] = [];
  let fake: { dir: string; port: number; stop(): void } | undefined;

  afterEach(() => {
    for (const dir of piScratch.splice(0))
      rmSync(dir, { recursive: true, force: true });
    fake?.stop();
    fake = undefined;
  });

  test("the Pi install line registers memory_recall in a scratch HOME", async () => {
    const line = installLine(PI_README, "pi install");
    if (!line) throw new Error("no pi install line found");
    const scratch = mkdtempSync(join(tmpdir(), "readme-install-pi-"));
    piScratch.push(scratch);
    const proj = join(scratch, "proj");
    mkdirSync(proj, { recursive: true });
    // Both host subprocesses share one scratch agent dir and one scratch
    // memory store, so the install registers into the sandbox and the
    // session can never reach the real profile.
    const agentDir = join(scratch, "agent");
    mkdirSync(agentDir, { recursive: true });
    const memoryDir = join(scratch, "memory");
    const hostEnv = {
      HOME: scratch,
      PI_CODING_AGENT_DIR: agentDir,
      OPENCODE_MEMORY_DIR: memoryDir,
    };
    fake = await startFakeModel();
    const install = runCommand(line, scratch, hostEnv);
    expect(
      install.exitCode,
      `${line}\n${install.stdout.toString().slice(0, 500)}\n${install.stderr.toString().slice(0, 500)}`,
    ).toBe(0);
    writeFileSync(
      join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          fixture: {
            api: "openai-completions",
            baseUrl: `http://127.0.0.1:${fake.port}/v1`,
            apiKey: "fake-key",
            models: [
              {
                id: "scripted",
                name: "Scripted",
                reasoning: false,
                input: ["text"],
                contextWindow: 128000,
                maxTokens: 4096,
              },
            ],
          },
        },
      }),
    );
    const session = Bun.spawnSync(
      [
        "pi",
        "--no-session",
        "--model",
        "fixture/scripted",
        "--system-prompt",
        "You are an AI agent.",
        "--mode",
        "text",
        "--print",
        "INSTALL::marker hello",
      ],
      {
        cwd: proj,
        env: { ...process.env, PATH: USER_PATH, ...hostEnv },
        timeout: 120_000,
      },
    );
    const tools = requestTools(fake.dir);
    expect(
      tools,
      `the documented install line did not register memory_recall\nstdout: ${session.stdout.toString().slice(0, 500)}\nstderr: ${session.stderr.toString().slice(0, 500)}`,
    ).toContain("memory_recall");
  }, 120_000);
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
