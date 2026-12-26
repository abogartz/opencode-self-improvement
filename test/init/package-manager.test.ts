import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetState } from "../../src/core/state.ts";
import { setRepoScope } from "../../src/identity/repokey.ts";
import { detectScripts } from "../../src/init/detect.ts";
import { runInit } from "../../src/init/run.ts";
import { appendMemory } from "../../src/store/files/append.ts";
import { loadAll } from "../../src/store/files/load.ts";
import { isActive, isInjectable } from "../../src/store/model/predicates.ts";
import { removeStore } from "../helpers/remove-store.ts";

let base: string;
let root: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "osi-runner-"));
  root = join(base, "repo");
  mkdirSync(root);
  process.env.OPENCODE_MEMORY_DIR = join(base, "memory");
  resetState();
  setRepoScope(null);
});

afterEach(() => {
  setRepoScope(null);
  delete process.env.OPENCODE_MEMORY_DIR;
  removeStore(base);
});

function manifest(packageManager: unknown, keys = ["test"]) {
  const scripts = Object.fromEntries(keys.map((key) => [key, "bun test"]));
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ packageManager, scripts }),
  );
}

test.each([
  ["bun@1.4.4", "package-lock.json", "bun"],
  ["pnpm@10.0.0+sha512.abcdef", "yarn.lock", "pnpm"],
  ["yarn@4.2.1", "bun.lock", "yarn"],
  ["npm@11.0.0", "pnpm-lock.yaml", "npm"],
])("%s takes precedence over %s", async (declared, lock, runner) => {
  manifest(declared, ["test", "lint:fix", "test && echo invalid", "deploy"]);
  writeFileSync(join(root, lock), "");
  expect((await detectScripts(root)).map((s) => s.cmd)).toEqual([
    `${runner} run test`,
    `${runner} run lint:fix`,
  ]);
});

test.each([
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["bun.lock,bun.lockb", "bun"],
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["package-lock.json,pnpm-lock.yaml", "npm"],
  ["npm-shrinkwrap.json,yarn.lock", "npm"],
  ["bun.lock,yarn.lock", "npm"],
  ["", "npm"],
])("resolves lockfile signals '%s' to %s", async (files, runner) => {
  for (const file of files.split(",").filter(Boolean))
    writeFileSync(join(root, file), "");
  for (const declared of [
    undefined,
    {},
    "unknown@2",
    "yarn@1 && echo unsafe",
  ]) {
    manifest(declared);
    expect((await detectScripts(root))[0]?.cmd).toBe(`${runner} run test`);
  }
});

const init = () => runInit({ liveRoot: root, force: true });
const active = async () => (await loadAll()).filter(isActive);

for (const name of [
  "repo",
  "a-long-project-name-with-many-shared-words-in-the-command",
]) {
  test(`forced init in ${name} replaces the runner and collapses repeats`, async () => {
    root = join(base, name);
    mkdirSync(root, { recursive: true });
    for (const runner of ["npm", "bun", "pnpm", "yarn", "npm"]) {
      manifest(`${runner}@1.0.0`);
      expect(await init()).toMatchObject({
        written: 1,
        collapsed: 0,
        blocked: 0,
      });
      expect(await init()).toMatchObject({
        written: 0,
        collapsed: 1,
        blocked: 0,
      });
      const rows = await active();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.content).toContain(`"${runner} run test"`);
    }
  });
}

test("a lockfile alone can change the runner in a repository store", async () => {
  setRepoScope({ key: "a".repeat(40), path: root });
  manifest(undefined);
  await init();
  writeFileSync(join(root, "bun.lock"), "");
  expect(await init()).toMatchObject({ written: 1, blocked: 0 });
  const rows = await active();
  expect(rows).toHaveLength(1);
  expect(rows[0]?.content).toContain('"bun run test"');
});

test("a manually tagged lookalike is not retired as a generated command", async () => {
  const ts = await appendMemory({
    type: "pattern",
    scope: "repo",
    repo: "global",
    tags: ["init", "package.json"],
    content:
      'repo test command: run "npm run test" from the repo root (package.json).',
  });
  manifest("bun@1.4.4");
  await init();
  expect((await active()).some((m) => m.ts === ts)).toBe(true);
});

test("a blocked replacement leaves the old command active", async () => {
  manifest("npm@11");
  await init();
  const [original] = await active();
  if (!original) throw new Error("Expected initial command");
  await appendMemory({
    type: "pattern",
    scope: "repo",
    content:
      'repo test:unit command: run "bun run test:unit" from the repo root (package.json).',
  });
  manifest("bun@1.4.4");
  expect(await init()).toMatchObject({ written: 0, blocked: 1 });
  expect((await active()).some((row) => row.ts === original.ts)).toBe(true);
});

test("a visible global command stays active when a repository changes runner", async () => {
  manifest("npm@11");
  await init();
  setRepoScope({ key: "a".repeat(40), path: root });
  manifest("bun@1");
  await init();
  const rows = await active();
  expect(rows).toHaveLength(2);
  expect(rows.find((row) => row.repo === "global")?.content).toContain(
    '"npm run test"',
  );
});

test("runner changes retain the quarantine on an injection-shaped directory", async () => {
  root = join(base, "eval (x)");
  mkdirSync(root);
  manifest("npm@11");
  await init();
  manifest("pnpm@10");
  await init();
  const rows = await active();
  expect(rows).toHaveLength(1);
  expect(rows[0]?.content).toContain('"pnpm run test"');
  expect(rows.filter(isInjectable)).toHaveLength(0);
});
