// The README is the install contract a new reader follows. This test takes the
// install line out of the page's own text — never out of a copy of the
// command elsewhere in the repo — and runs it in a scratch HOME, then asserts
// the host's tool list contains `memory_recall`. If the prose and the product
// disagree, this fails.
//
// The live legs run only when the host CLI is on PATH; CI's unit job ships
// neither `pi` nor `opencode`, so the legs skip there and the static
// extraction checks below are the CI-visible half. The Pi leg also reads what
// the machine's npm resolved: the package's engines floor (node >=22.19.0)
// makes npm engine-filter the unpinned install on machines whose default Node
// is older, and the releases npm picks there decline a Node session instead of
// registering the memory tools. A skip requires positive evidence: the
// resolver's own Node must read below the engines floor, which is what makes
// npm engine-filter the spec. A stale resolution that evidence cannot explain
// fails the leg instead of passing silently; the decision is pure and pinned
// below, so a machine that resolves the current release always runs the
// assertion.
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

// The Pi leg verifies the install line against whatever the machine's npm
// resolves, and the package's engines floor (node >=22.19.0, declared from
// 0.41.0 on) makes npm engine-filter the unpinned spec on machines whose
// default Node is older. The releases npm picks there are the ones whose Pi
// extension declines a Node session instead of registering the memory tools,
// so the leg can only verify the install contract when the resolver delivers
// a release at or after that floor.
const PI_NODE_SUPPORT_FLOOR = "0.41.0";
// The engines floor npm engine-filters against; a stale resolution only
// skips when the resolver's own Node reads below it.
const PI_NODE_ENGINE_FLOOR = "22.19.0";

function compareDottedVersions(a: string, b: string): number {
  const parts = (v: string): [number, number, number] => {
    const [major, minor, patch] = v.split(".").map((p) => parseInt(p, 10) || 0);
    return [major || 0, minor || 0, patch || 0];
  };
  const [a1, a2, a3] = parts(a);
  const [b1, b2, b3] = parts(b);
  return a1 - b1 || a2 - b2 || a3 - b3 || 0;
}

/** The version the install actually left in the scratch agent dir, if readable. */
function installedVersion(agentDir: string): string | undefined {
  const pkg = join(
    agentDir,
    "npm",
    "node_modules",
    "opencode-self-improvement",
    "package.json",
  );
  if (!existsSync(pkg)) return undefined;
  const parsed = JSON.parse(readFileSync(pkg, "utf8")) as { version?: unknown };
  return typeof parsed.version === "string" ? parsed.version : undefined;
}

/** The Node version the resolver would engine-filter against, if readable. */
function resolverNodeVersion(env: Record<string, string>): string | undefined {
  const node = userBin("node");
  if (!node) return undefined;
  const probe = Bun.spawnSync([node, "--version"], {
    env: { ...process.env, PATH: USER_PATH, ...env },
  });
  if (probe.exitCode !== 0) return undefined;
  const match = probe.stdout
    .toString()
    .trim()
    .match(/^v(\d+\.\d+\.\d+)/);
  return match?.[1];
}

type PiLegOutcome =
  | { kind: "assert" }
  | { kind: "skip"; reason: string }
  | { kind: "fail"; reason: string };

/**
 * What the Pi leg may do once the install has run. A skip requires positive
 * evidence: the resolution is stale AND the resolver's own Node reads below
 * the engines floor, which is what makes npm engine-filter the spec. A stale
 * resolution that evidence cannot explain — a healthy resolver Node, or no
 * readable one — fails the leg instead of passing silently. A current
 * release, or no readable version at all, goes to the full assertion.
 */
function piLegOutcome(
  resolvedVersion: string | undefined,
  resolverNode: string | undefined,
): PiLegOutcome {
  if (
    resolvedVersion === undefined ||
    compareDottedVersions(resolvedVersion, PI_NODE_SUPPORT_FLOOR) >= 0
  )
    return { kind: "assert" };
  if (
    resolverNode !== undefined &&
    compareDottedVersions(resolverNode, PI_NODE_ENGINE_FLOOR) < 0
  )
    return {
      kind: "skip",
      reason:
        `the machine's npm resolved opencode-self-improvement to ${resolvedVersion} ` +
        `under Node ${resolverNode}, below the ${PI_NODE_ENGINE_FLOOR} engines floor; ` +
        `the install contract needs a release at or after ${PI_NODE_SUPPORT_FLOOR}, ` +
        `which is where the Pi extension registers memory tools on Node sessions; ` +
        `npm engine-filters the unpinned spec against the machine's default Node`,
    };
  return {
    kind: "fail",
    reason:
      `the machine's npm resolved opencode-self-improvement to ${resolvedVersion}, ` +
      `below the ${PI_NODE_SUPPORT_FLOOR} the install contract needs, but the ` +
      `resolver's Node is ${resolverNode ?? "unreadable"}, not below the ` +
      `${PI_NODE_ENGINE_FLOOR} engines floor that would explain the stale ` +
      `resolution; the leg fails instead of skipping silently`,
  };
}

describe("the Pi leg's resolver decision is pinned", () => {
  test("a current resolution always asserts, never skips", () => {
    expect(piLegOutcome("0.42.8", "22.23.4")).toEqual({ kind: "assert" });
    expect(piLegOutcome(PI_NODE_SUPPORT_FLOOR, "20.20.2")).toEqual({
      kind: "assert",
    });
    expect(piLegOutcome("1.0.0", undefined)).toEqual({ kind: "assert" });
  });

  test("an unreadable resolution asserts rather than skips", () => {
    expect(piLegOutcome(undefined, "20.20.2")).toEqual({ kind: "assert" });
    expect(piLegOutcome(undefined, undefined)).toEqual({ kind: "assert" });
  });

  test("a stale resolution below the engines floor skips with pinned evidence", () => {
    expect(compareDottedVersions("0.40.2", PI_NODE_SUPPORT_FLOOR)).toBeLessThan(
      0,
    );
    expect(compareDottedVersions("0.4", PI_NODE_SUPPORT_FLOOR)).toBeLessThan(0);
    expect(compareDottedVersions("0.41", PI_NODE_SUPPORT_FLOOR)).toBe(0);
    expect(compareDottedVersions("20.20.2", "22.19.0")).toBeLessThan(0);
    expect(compareDottedVersions("22.19.0", "22.19.0")).toBe(0);
    const outcome = piLegOutcome("0.40.2", "20.20.2");
    expect(outcome.kind).toBe("skip");
    if (outcome.kind === "skip") {
      expect(outcome.reason).toContain("0.40.2");
      expect(outcome.reason).toContain(PI_NODE_SUPPORT_FLOOR);
      expect(outcome.reason).toContain("20.20.2");
      expect(outcome.reason).toContain("22.19.0");
      expect(outcome.reason).toContain("engine-filter");
    }
  });

  test("a stale resolution on a Node at or above the engines floor fails, not skips", () => {
    const outcome = piLegOutcome("0.40.2", "24.15.0");
    expect(outcome.kind).toBe("fail");
    if (outcome.kind === "fail") {
      expect(outcome.reason).toContain("0.40.2");
      expect(outcome.reason).toContain("24.15.0");
    }
    expect(piLegOutcome("0.40.2", "22.19.0").kind).toBe("fail");
  });

  test("a stale resolution with no readable resolver Node fails, not skips", () => {
    const outcome = piLegOutcome("0.40.2", undefined);
    expect(outcome.kind).toBe("fail");
    if (outcome.kind === "fail") {
      expect(outcome.reason).toContain("0.40.2");
    }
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
    const outcome = piLegOutcome(
      installedVersion(agentDir),
      resolverNodeVersion(hostEnv),
    );
    if (outcome.kind === "fail") {
      // A stale resolution the resolver's Node cannot explain is an
      // anomaly, not a compatibility skip; the leg fails so it surfaces.
      throw new Error(`readme-install: Pi live leg failed: ${outcome.reason}`);
    }
    if (outcome.kind === "skip") {
      // The resolver's Node reads below the engines floor, so npm
      // engine-filtered the spec; the leg says so instead of asserting.
      console.log(`readme-install: Pi live leg skipped: ${outcome.reason}`);
      return;
    }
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
