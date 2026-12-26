import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadPlugin, withTempStore } from "../harness.ts";

const store = withTempStore({ prefix: "osi-first-save-" });
const quickStart = readFileSync(
  join(import.meta.dir, "../../README.md"),
  "utf8",
)
  .split("## Quick start")[1]
  .split("\n## ")[0];

async function freshProject(scripts: Record<string, string>) {
  const repo = join(store.root, "orchard");
  mkdirSync(repo);
  writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts }));
  return loadPlugin(repo, { autoCapture: false });
}

const exactCommand = '"npm run test"';
const question = quickStart.match(/^2\. .*?[“"]([^”"]+)[”"]/m)?.[1];

async function nextSession(plugin: Awaited<ReturnType<typeof freshProject>>) {
  if (!question) throw new Error("Missing README quick start question");
  const sessionID = "next-session";
  await plugin.sessionHooks.prompt({ sessionID, prompt: { text: question } });
  const system: Array<{ text: string }> = [];
  await plugin.sessionHooks.context({ sessionID, system });
  const recalled = await plugin.tools.memory_recall.execute(
    { query: question },
    { sessionID, callID: "recall" },
  );
  return {
    injected: system.map((part) => part.text).join("\n"),
    recalled: recalled.content,
  };
}

test("the README first save reaches the next session's prompt", async () => {
  const first = quickStart.match(/^1\. (.+)$/m)?.[1];
  expect(first).toContain("`/repo-init`");
  expect(first).toContain("`package.json`");
  expect(first).toContain("`memory_init`");
  expect(first).toContain("`Memories:`");
  expect(first).toContain("`npm run test`");
  expect(first).toContain("`collapsed=0`");
  expect(first).toContain("`blocked=0`");

  // Five newer commands fill the default window if the query misses "test".
  const plugin = await freshProject({
    test: "bun test",
    build: "tsc",
    lint: "biome lint",
    typecheck: "tsc --noEmit",
    check: "biome check",
    format: "biome format",
  });
  try {
    // Follow the installed slash command's tool instruction without a model.
    const command = readFileSync(
      join(store.root, "commands/repo-init.md"),
      "utf8",
    );
    expect(command).toContain("`memory_init`");
    const saved = await plugin.tools.memory_init.execute(
      {},
      { sessionID: "first-save", callID: "init" },
    );
    expect(saved.content).toContain(
      "Memories: written=6, collapsed=0, blocked=0",
    );
    expect(saved.content).toContain(exactCommand);

    const { injected, recalled } = await nextSession(plugin);
    expect(injected).toContain(exactCommand);
    expect(recalled).toContain(exactCommand);
  } finally {
    await plugin.cleanup();
  }
});

test("the test command survives a preceding test:e2e in the same manifest", async () => {
  const plugin = await freshProject({
    "test:e2e": "bun test e2e",
    test: "bun test",
  });
  try {
    const saved = await plugin.tools.memory_init.execute(
      {},
      { sessionID: "first-save", callID: "init" },
    );
    expect(saved.content).toContain(exactCommand);
    expect(saved.content).toContain("written=2, collapsed=0, blocked=0");
    const { injected, recalled } = await nextSession(plugin);
    for (const text of [injected, recalled]) {
      expect(text).toContain(exactCommand);
      expect(text).toContain('"npm run test:e2e"');
    }
  } finally {
    await plugin.cleanup();
  }
});

test("a detected script can be missing from memory after a blocked write", async () => {
  const plugin = await freshProject({ "test:e2e": "bun test e2e" });
  try {
    const sessionID = "first-save";
    const initial = await plugin.tools.memory_init.execute(
      {},
      { sessionID, callID: "init" },
    );
    expect(initial.content).toContain("written=1, collapsed=0, blocked=0");
    writeFileSync(
      join(store.root, "orchard", "package.json"),
      JSON.stringify({ scripts: { test: "bun test" } }),
    );
    const saved = await plugin.tools.memory_init.execute(
      { force: true },
      { sessionID, callID: "reinit" },
    );
    expect(saved.content).toContain(exactCommand);
    expect(saved.content).toContain("blocked=1");
    const { injected, recalled } = await nextSession(plugin);
    for (const text of [injected, recalled]) {
      expect(text).toContain('"npm run test:e2e"');
      expect(text).not.toContain(exactCommand);
    }
  } finally {
    await plugin.cleanup();
  }
});

test("a bare assertion still needs grounding even when the manifest exists", async () => {
  const plugin = await freshProject({ test: "bun test" });
  try {
    const sessionID = "first-assertion";
    const blocked = await plugin.tools.memory_remember.execute(
      {
        type: "pattern",
        scope: "tests",
        content: "This repo uses bun test to run its tests.",
      },
      { sessionID, callID: "remember" },
    );
    expect(blocked.content).toContain("ambiguous_memory");
    expect(blocked.content).toContain("memory_evidence ev=write_blocked");
    expect(quickStart).toContain("memory_evidence ev=write_blocked");
    const evidence = await plugin.tools.memory_evidence.execute(
      { ev: "write_blocked" },
      { sessionID, callID: "inspect" },
    );
    expect(evidence.content).toContain("reason=ambiguous_memory");
    const recall = await plugin.tools.memory_recall.execute(
      { query: "tests" },
      { sessionID: "another-session", callID: "recall" },
    );
    expect(recall.content).toContain("No memories found");
  } finally {
    await plugin.cleanup();
  }
});
