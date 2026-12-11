// Load smoke suite: the release-gate check the unit harness cannot perform —
// the plugin must LOAD inside a real opencode host, with every tool
// registered, from BOTH the source tree and the packed npm artifact installed
// runtime-deps-only (exactly how consumers get it). A publish-blocking load
// error fails here, not in users' sessions.
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  installExtractedAdapter,
  removeBundledAdapters,
} from "../integration/adapter/package.ts";
import {
  MEMORY_TOOLS,
  REPO,
  installPacked,
  loadFailure,
  makeGuest,
  startFake,
  toolsOffered,
  tuiJsxSource,
  turn,
  type Fake,
  type Guest,
} from "./support/harness.ts";

let fake: Fake;
const guests: Guest[] = [];
let packedPath: Promise<string> | undefined;

beforeAll(async () => {
  fake = await startFake();
});

afterEach(() => {
  for (const g of guests.splice(0))
    rmSync(g.root, { recursive: true, force: true });
});

afterAll(() => fake.stop());

async function assertLoads(pluginPath: string, marker: string) {
  const g = makeGuest(fake, pluginPath);
  guests.push(g);
  g.env.OPENCODE_COMMANDS_DIR = join(g.root, "commands");
  fake.setSteps({ [marker]: [{ content: "LOAD-DONE" }] });
  const run = await turn(fake, g, `${marker} hello`);

  // The host must run clean: exit 0, no error events, no load errors on stderr.
  expect(loadFailure(run)).toBeUndefined();
  expect(run.text()).toInclude("LOAD-DONE");

  // Every registered tool must reach the model, or the plugin is broken.
  const tools = await toolsOffered(fake);
  for (const name of MEMORY_TOOLS) expect(tools).toContain(name);
  for (const name of ["repo-init", "memory-report", "review-memories"])
    expect(
      await Bun.file(join(g.env.OPENCODE_COMMANDS_DIR, `${name}.md`)).text(),
    ).toBe(await Bun.file(join(REPO, "command", `${name}.md`)).text());
  return g;
}

describe("Feature: candidate plugin loads in a real opencode host", () => {
  test("Scenario: loads from the source tree with all tools registered", async () => {
    await assertLoads(REPO, "SMOKE::load-src");
  });

  test("Scenario: loads from the packed tarball with runtime deps only", async () => {
    // npm installs devDependencies nowhere near a consumer's plugin cache,
    // so a value-import of a devDependency explodes here and not in unit tests.
    packedPath ??= installPacked();
    await assertLoads(await packedPath, "SMOKE::load-pack");
  }, 300_000);

  test("Scenario: packed TUI entry compiles JSX against @opentui/solid, not React", async () => {
    // The v0.6.4 regression: JSX settings lived only in the repo tsconfig,
    // and the host transpiler never reads tsconfig.json from inside
    // node_modules — JSX fell back to React and the TUI failed to load. To
    // reproduce that, the packed tsconfig is deleted before compiling: only
    // the file-local @jsxImportSource pragma can then decide the runtime.
    packedPath ??= installPacked();
    const installed = await packedPath;
    const jsx = tuiJsxSource(installed);
    expect(jsx).toInclude("@opentui/solid");
    expect(jsx).not.toInclude("react/jsx");
  }, 300_000);

  test("Scenario: external OpenCode adapter loads without bundled adapter sources", async () => {
    const engine = await installPacked();
    const consumer = dirname(dirname(engine));
    const packDir = join(dirname(consumer), "packdir");
    const archive = readdirSync(packDir).find((file) => file.endsWith(".tgz"));
    expect(archive).toBeDefined();
    const plugin = await installExtractedAdapter({
      adapter: "opencode",
      consumer,
      engineTarball: join(packDir, archive!),
    });
    removeBundledAdapters(consumer);
    const g = await assertLoads(plugin.installed, "SMOKE::load-external");
    const fact =
      "When azurite deployment reports a stale manifest: rebuild the project manifest using the cobalt queue before retrying the release.";
    const call = (name: string, args: Record<string, unknown>) => ({
      tool_calls: [
        {
          id: crypto.randomUUID(),
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    });
    fake.setSteps({
      "EXTERNAL::write": [
        call("memory_remember", {
          type: "learning",
          scope: "azurite",
          content: fact,
          status: "open",
        }),
        { content: "WRITE-DONE" },
      ],
    });
    const write = await turn(fake, g, `EXTERNAL::write remember ${fact}`);
    expect(loadFailure(write)).toBeUndefined();
    expect(write.outputs("memory_remember")[0]).toInclude("Remembered");
    for (const foreign of [false, true]) {
      const guest = foreign ? makeGuest(fake, plugin.installed) : g;
      if (foreign) {
        guests.push(guest);
        guest.env.OPENCODE_MEMORY_DIR = g.memoryDir;
      }
      fake.setSteps({
        "EXTERNAL::recall": [
          call("memory_recall", {
            query: "azurite deployment stale manifest cobalt queue",
          }),
          { content: "RECALL-DONE" },
        ],
      });
      const recall = await turn(
        fake,
        guest,
        "EXTERNAL::recall azurite deployment stale manifest cobalt queue",
      );
      expect(loadFailure(recall)).toBeUndefined();
      expect(recall.outputs("memory_recall")[0]?.includes(fact)).toBe(!foreign);
      const requests = await fake.requests();
      const initial = requests.find((r) =>
        r.tools?.some((t: any) => t.function?.name === "memory_recall"),
      );
      expect(initial).toBeDefined();
      const system = initial.messages.filter(
        (m: any) => m.role === "system" || m.role === "developer",
      );
      expect(JSON.stringify(system).includes(fact)).toBe(!foreign);
    }
    const jsx = tuiJsxSource(plugin.installed);
    expect(jsx).toInclude("@opentui/solid");
    expect(jsx).not.toInclude("react/jsx");
  }, 300_000);
});
