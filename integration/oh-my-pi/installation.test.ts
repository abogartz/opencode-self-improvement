import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { delimiter, dirname, join } from "node:path";
import {
  type Fake,
  type Guest,
  loadFailure,
  MEMORY_TOOLS,
  makeGuest,
  REPO,
  startFake,
  turn,
} from "../../e2e/support/harness.ts";
import { PULL_HEADER } from "../../src/inject/pull.ts";
import {
  installExtractedAdapter,
  removeBundledAdapters,
} from "../adapter/package.ts";

let fake: Fake;
const guests: Guest[] = [];
beforeAll(async () => {
  fake = await startFake();
});
afterEach(() => {
  for (const g of guests.splice(0))
    rmSync(g.root, { recursive: true, force: true });
});
afterAll(() => fake.stop());

const CLI = join(
  import.meta.dir,
  "node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js",
);
const FACT =
  "When azurite deployment reports a stale manifest: rebuild the project manifest using the cobalt queue before retrying the release.";
function call(name: string, args: Record<string, unknown>) {
  return {
    tool_calls: [
      {
        id: crypto.randomUUID(),
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  };
}

async function run(args: string[], cwd: string, env: Record<string, string>) {
  const child = Bun.spawn(args, { cwd, env, stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill(), 90_000);
  try {
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exit, `${args.join(" ")}\n${stdout}\n${stderr}`).toBe(0);
    return { stdout, stderr };
  } finally {
    clearTimeout(timer);
    child.kill();
    await child.exited;
  }
}

async function installation(packaging: "bundled" | "external") {
  const manifest = await Bun.file(join(REPO, "package.json")).json();
  expect(manifest.omp?.extensions).toEqual(["./oh-my-pi.ts"]);
  const g = makeGuest(fake, REPO);
  guests.push(g);
  const agentDir = join(g.root, "agent");
  const consumer = join(g.root, "installed");
  mkdirSync(agentDir);
  mkdirSync(consumer);
  const env = {
    ...g.env,
    USERPROFILE: g.env.HOME,
    PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}`,
    PI_CODING_AGENT_DIR: agentDir,
    PI_CONFIG_DIR: ".omp",
    OPENAI_API_KEY: "fake-key",
  };
  const archive = join(g.root, "memory.tgz");
  await run([process.execPath, "pm", "pack", "--filename", archive], REPO, env);
  await Bun.write(
    join(consumer, "package.json"),
    JSON.stringify({ private: true, type: "module" }),
  );
  await run(
    [process.execPath, "add", "--ignore-scripts", archive],
    consumer,
    env,
  );
  const installed = join(consumer, "node_modules/opencode-self-improvement");
  expect(
    await Bun.file(
      join(consumer, "node_modules/@oh-my-pi/pi-ai/package.json"),
    ).exists(),
  ).toBe(false);
  expect(await Bun.file(join(installed, "README.oh-my-pi.md")).exists()).toBe(
    true,
  );
  expect(realpathSync(installed)).not.toBe(realpathSync(REPO));
  const packed = await Bun.file(join(installed, "package.json")).json();
  expect(packed.omp).toEqual(manifest.omp);
  expect(packed.exports["."]).toBe("./index.ts");
  expect(packed.exports["./oh-my-pi"]).toBe(
    "./src/adapters/oh-my-pi/extension.ts",
  );
  expect(
    await Bun.file(
      join(installed, "integration/oh-my-pi/capture-extension.ts"),
    ).exists(),
  ).toBe(false);
  const plugin =
    packaging === "external"
      ? await installExtractedAdapter({
          adapter: "oh-my-pi",
          consumer,
          engineTarball: archive,
          env,
        })
      : {
          name: "opencode-self-improvement",
          installed,
          entry: join(installed, packed.exports["./oh-my-pi"]),
        };
  if (packaging === "external") removeBundledAdapters(consumer);
  const packageImport =
    packaging === "external"
      ? plugin.name
      : "opencode-self-improvement/oh-my-pi";
  await run(
    [process.execPath, CLI, "plugin", "install", plugin.installed],
    g.projDir,
    env,
  );
  const listing = await run(
    [process.execPath, CLI, "plugin", "list", "--json"],
    g.projDir,
    env,
  );
  expect(listing.stdout).toInclude(plugin.name);
  await Bun.write(
    join(agentDir, "models.yml"),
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
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            },
          ],
        },
      },
    }),
  );
  const cliTurn = async (
    steps: unknown[],
    cwd = g.projDir,
    extra: string[] = [],
    captureReply?: string,
  ) => {
    fake.setSteps({
      "INSTALL::turn": [
        ...steps,
        { content: "INSTALL-DONE" },
        ...(captureReply ? [{ content: captureReply }] : []),
      ],
    });
    await fake.reset();
    const result = await run(
      [
        process.execPath,
        CLI,
        "--offline",
        "--no-lsp",
        "--no-skills",
        "--no-rules",
        "--no-context-files",
        "--no-title",
        "--no-session",
        ...extra,
        "--model",
        "fixture/scripted",
        "--system-prompt",
        "You are an AI agent. Follow the requested tool calls.",
        "--mode",
        "json",
        "--print",
        `INSTALL::turn azurite deployment stale manifest cobalt queue${captureReply ? `. Remember the verified procedure: ${FACT}` : ""}`,
      ],
      cwd,
      env,
    );
    expect(result.stdout).toInclude("INSTALL-DONE");
    const requests = await fake.requests();
    const initial = requests.find((r) =>
      r.tools?.some((t: any) => t.function?.name === "memory_recall"),
    );
    expect(initial, result.stderr).toBeDefined();
    expect(initial.tools.map((t: any) => t.function.name)).toEqual(
      expect.arrayContaining(MEMORY_TOOLS),
    );
    expect(
      initial.tools.filter((t: any) => MEMORY_TOOLS.includes(t.function.name)),
    ).toHaveLength(MEMORY_TOOLS.length);
    const captures = requests.filter((r) =>
      JSON.stringify(r.messages?.[0]).includes(
        "You mine one coding-agent session transcript",
      ),
    );
    return { ...result, initial, requests, captures };
  };
  await Bun.write(join(g.projDir, "observations.txt"), FACT);
  const first = await cliTurn([
    call("read", { path: join(g.projDir, "observations.txt") }),
    call("memory_remember", {
      type: "learning",
      scope: "azurite",
      content: FACT,
      status: "settled",
    }),
  ]);
  expect(first.stdout).toInclude("Remembered: learning in azurite");
  const restarted = await cliTurn([
    call("read", { path: join(g.projDir, "observations.txt") }),
    call("memory_recall", { query: "azurite deployment cobalt queue" }),
  ]);
  expect(restarted.stdout).toInclude(FACT);
  expect(JSON.stringify(restarted.initial.messages[0])).toInclude(FACT);
  expect(
    JSON.stringify(
      restarted.requests.flatMap((r) =>
        r.messages.filter((m: any) => m.role === "tool"),
      ),
    ),
  ).toInclude(PULL_HEADER);

  // Use the documented configurable entry point from the installed package.
  const configuredExtension = join(consumer, "memory-extension.ts");
  await Bun.write(
    configuredExtension,
    `import { createOhMyPiMemory } from "${packageImport}";
export default createOhMyPiMemory({ options: {
  autoCapture: false,
  injectBudget: 1, frontierBudget: 1, pullTools: [], contradictionSurface: false,
} });\n`,
  );
  await run(
    [process.execPath, CLI, "plugin", "disable", plugin.name],
    g.projDir,
    env,
  );
  const configured = await cliTurn(
    [
      call("read", { path: join(g.projDir, "observations.txt") }),
      call("memory_recall", { query: "azurite deployment cobalt queue" }),
    ],
    g.projDir,
    ["--extension", configuredExtension],
  );
  expect(JSON.stringify(configured.initial.messages[0])).not.toInclude(FACT);
  expect(JSON.stringify(configured.requests)).not.toInclude(PULL_HEADER);
  expect(configured.stdout).toInclude(FACT);
  expect(configured.captures).toHaveLength(0);
  await run(
    [process.execPath, CLI, "plugin", "enable", plugin.name],
    g.projDir,
    env,
  );
  const settings = join(g.env.OPENCODE_MEMORY_DIR, "oh-my-pi.json");
  await Bun.write(
    settings,
    JSON.stringify({ autoCapture: false, pullTools: [] }),
  );
  const persisted = await cliTurn([
    call("read", { path: join(g.projDir, "observations.txt") }),
  ]);
  expect(persisted.captures).toHaveLength(0);
  expect(JSON.stringify(persisted.requests)).not.toInclude(PULL_HEADER);
  await fake.reset();
  await run(
    [
      process.execPath,
      join(import.meta.dir, "workflows-runner.ts"),
      g.projDir,
      agentDir,
      `http://127.0.0.1:${fake.port}/v1`,
      plugin.entry,
    ],
    g.projDir,
    env,
  );
  rmSync(settings);
  const other = join(g.root, "other-project");
  mkdirSync(other);
  const foreign = await cliTurn(
    [call("memory_recall", { query: "azurite deployment cobalt queue" })],
    other,
  );
  expect(foreign.stdout).not.toInclude(FACT);
  expect(JSON.stringify(foreign.initial.messages[0])).not.toInclude(FACT);
  await Bun.write(join(other, "observations.txt"), FACT);
  const refused = await cliTurn(
    [call("read", { path: join(other, "observations.txt") })],
    other,
  );
  expect(refused.captures).toHaveLength(0);
  // Explicitly choose a request deadline that fits this host's print-mode grant.
  await Bun.write(settings, JSON.stringify({ captureRequestTimeoutMs: 1000 }));
  const captured = await cliTurn(
    [call("read", { path: join(other, "observations.txt") })],
    other,
    [],
    JSON.stringify([
      {
        type: "learning",
        scope: "azurite",
        content: FACT,
        status: "settled",
      },
    ]),
  );
  const captureEvidence = readdirSync(join(g.memoryDir, "evidence"))
    .flatMap((file) =>
      readFileSync(join(g.memoryDir, "evidence", file), "utf8").split("\n"),
    )
    .filter((line) => /ev=(auto_capture_|plugin_load)/.test(line))
    .slice(-12)
    .join("\n");
  expect(
    captured.captures,
    `${captured.stderr}\n${captureEvidence}`,
  ).toHaveLength(1);
  expect(captured.captures[0].tools ?? []).toHaveLength(0);
  const capturedRecall = await cliTurn(
    [call("memory_recall", { query: "azurite deployment cobalt queue" })],
    other,
  );
  expect(capturedRecall.stdout).toInclude(FACT);
  await run(
    [process.execPath, CLI, "plugin", "uninstall", plugin.name],
    g.projDir,
    env,
  );
  const removed = await run(
    [process.execPath, CLI, "plugin", "list", "--json"],
    g.projDir,
    env,
  );
  expect(removed.stdout).not.toInclude(plugin.name);
  fake.setSteps({
    "INSTALL::readback": [
      call("memory_recall", { query: "azurite deployment cobalt queue" }),
      { content: "OPEN-CODE-DONE" },
    ],
  });
  const readback = await turn(
    fake,
    g,
    "INSTALL::readback azurite deployment cobalt queue",
  );
  expect(loadFailure(readback)).toBeUndefined();
  expect(readback.outputs("memory_recall")[0]).toInclude(FACT);
}

for (const packaging of ["bundled", "external"] as const)
  test(
    `${packaging} adapter installs into a fresh oh-my-pi home and shares memory after process restart`,
    () => installation(packaging),
    240_000,
  );
