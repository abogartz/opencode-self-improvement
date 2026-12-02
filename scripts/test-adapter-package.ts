import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  installExtractedAdapter,
  removeBundledAdapters,
} from "../integration/adapter/package.ts";

const root = resolve(import.meta.dir, "..");
const parent = realpathSync(tmpdir());
const work = mkdtempSync(join(parent, "osi-external-adapter-"));
const consumer = join(work, "consumer");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(GIT_|OPENCODE_|NODE_PATH$|BUN_OPTIONS$)/.test(key)) delete env[key];
}
env.OPENCODE_MEMORY_DIR = join(work, "memory");
env.OPENCODE_COMMANDS_DIR = join(work, "commands");

async function run(label: string, args: string[], cwd = consumer) {
  const process = Bun.spawn(args, { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ]);
  assert.equal(code, 0, `${label}\n${stdout}\n${stderr}`);
  console.log(`${label}: passed`);
}

try {
  mkdirSync(consumer);
  for (const project of ["project", "other"]) mkdirSync(join(work, project));
  const tarball = join(work, "memory.tgz");
  await run(
    "Pack",
    [process.execPath, "pm", "pack", "--filename", tarball],
    root,
  );
  writeFileSync(
    join(consumer, "package.json"),
    JSON.stringify({
      name: "external-memory-adapter-fixture",
      private: true,
      type: "module",
      dependencies: { "opencode-self-improvement": `file:${tarball}` },
      devDependencies: {
        typescript: manifest.devDependencies.typescript,
        "@types/node": "24.10.1",
        tsx: "4.21.0",
      },
    }),
  );
  writeFileSync(
    join(consumer, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ESNext",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        types: ["node"],
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        allowImportingTsExtensions: true,
        verbatimModuleSyntax: true,
      },
      include: ["consumer.ts", "type-closure.ts"],
    }),
  );
  const fixture = join(root, "integration/adapter/fixtures/api-0.1.0");
  const source = readFileSync(join(fixture, "consumer.ts"), "utf8").replaceAll(
    "\r\n",
    "\n",
  );
  assert.equal(
    createHash("sha256").update(source).digest("hex"),
    readFileSync(join(fixture, "consumer.sha256"), "utf8").trim(),
    "The API baseline fixture changed; retain old fixtures when evolving the contract",
  );
  copyFileSync(join(fixture, "consumer.ts"), join(consumer, "consumer.ts"));
  copyFileSync(
    join(root, "integration/adapter/type-closure.ts"),
    join(consumer, "type-closure.ts"),
  );
  await run("Install packed consumer with strict npm engine checks", [
    "npm",
    "install",
    "--engine-strict",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--package-lock=false",
  ]);
  const installed = join(consumer, "node_modules/opencode-self-improvement");
  assert.equal(realpathSync(installed), installed);
  for (const peer of ["@opentui/core", "@opentui/solid"])
    assert.equal(
      existsSync(join(consumer, "node_modules", peer)),
      false,
      `A non-TUI consumer should not install ${peer}`,
    );
  for (const sdk of [
    "@opencode/plugin",
    "@earendil-works/pi-coding-agent",
    "@oh-my-pi/pi-ai",
  ])
    assert.equal(existsSync(join(consumer, "node_modules", sdk)), false, sdk);
  await run("Typecheck public API with Node-only types", [
    process.execPath,
    join(consumer, "node_modules/typescript/bin/tsc"),
    "--project",
    "tsconfig.json",
  ]);
  copyFileSync(
    join(root, "integration/adapter/node-consumer.mjs"),
    join(consumer, "node-consumer.mjs"),
  );
  for (const [runtime, command] of [
    ["Bun", [process.execPath, "consumer.ts"]],
    ["Node", ["node", "node-consumer.mjs"]],
  ] as const) {
    env.OPENCODE_MEMORY_DIR = join(work, `${runtime}-memory`);
    for (const mode of ["write", "read", "foreign"]) {
      await run(`Fresh ${runtime} process ${mode}`, [
        ...command,
        mode,
        join(work, mode === "foreign" ? "other" : "project"),
      ]);
    }
  }
  const adapters = [];
  const consumerAlias = join(work, "consumer-alias");
  symlinkSync(
    consumer,
    consumerAlias,
    process.platform === "win32" ? "junction" : "dir",
  );
  assert.notEqual(realpathSync(consumerAlias), consumerAlias);
  try {
    for (const adapter of ["pi", "oh-my-pi", "opencode"] as const) {
      adapters.push(
        await installExtractedAdapter({
          adapter,
          consumer: consumerAlias,
          engineTarball: tarball,
          env,
        }),
      );
      assert.equal(
        adapters.at(-1)?.installed,
        join(consumer, "node_modules", `osi-external-${adapter}`),
      );
    }
  } finally {
    unlinkSync(consumerAlias);
  }
  // Host SDKs are needed to typecheck the real adapters, not to load the engine.
  const sdkNames = [
    "@earendil-works/pi-coding-agent",
    "@earendil-works/pi-ai",
    "@oh-my-pi/pi-ai",
    "@oh-my-pi/pi-catalog",
    "@opencode/plugin",
    "@opentui/core",
    "@opentui/solid",
    "solid-js",
  ];
  const omp = await Bun.file(
    join(root, "integration/oh-my-pi/package.json"),
  ).json();
  await run("Install native SDK types", [
    process.execPath,
    "add",
    "--dev",
    "--ignore-scripts",
    `@types/bun@${manifest.devDependencies["@types/bun"]}`,
    ...sdkNames.map((name) => `${name}@${manifest.devDependencies[name]}`),
    `@oh-my-pi/pi-coding-agent@${omp.dependencies["@oh-my-pi/pi-coding-agent"]}`,
  ]);
  removeBundledAdapters(consumer);
  const config = await Bun.file(join(consumer, "tsconfig.json")).json();
  config.compilerOptions.module = "ESNext";
  config.compilerOptions.moduleResolution = "bundler";
  config.compilerOptions.types = ["bun"];
  config.compilerOptions.jsx = "preserve";
  config.compilerOptions.jsxImportSource = "@opentui/solid";
  config.include.push(
    ...adapters.map(({ name }) => `node_modules/${name}/src/**/*`),
    "reject-version.ts",
  );
  copyFileSync(
    join(root, "integration/adapter/reject-version.ts"),
    join(consumer, "reject-version.ts"),
  );
  await Bun.write(join(consumer, "tsconfig.json"), JSON.stringify(config));
  await run("Typecheck every extracted adapter including OpenCode TUI", [
    process.execPath,
    join(consumer, "node_modules/typescript/bin/tsc"),
    "--project",
    "tsconfig.json",
  ]);
  // Fault injection is confined to the installed fixture, then loaded in a fresh process.
  const versionFile = join(installed, "src/host/api-version.ts");
  const versionSource = readFileSync(versionFile, "utf8");
  assert(versionSource.includes('ADAPTER_API_VERSION = "0.1.0"'));
  // Package managers may hardlink installs to their cache; replace this inode first.
  const cachedVersion = join(work, "cached-version.ts");
  linkSync(versionFile, cachedVersion);
  unlinkSync(versionFile);
  writeFileSync(
    versionFile,
    versionSource.replace(
      'ADAPTER_API_VERSION = "0.1.0"',
      'ADAPTER_API_VERSION = "0.2.0"',
    ),
  );
  assert.equal(readFileSync(cachedVersion, "utf8"), versionSource);
  env.OPENCODE_MEMORY_DIR = join(work, "mismatch-memory");
  await run("Reject incompatible engine in all extracted adapters", [
    process.execPath,
    "reject-version.ts",
  ]);
} finally {
  assert.equal(dirname(realpathSync(work)), parent);
  assert.equal(realpathSync(work), work);
  rmSync(work, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  });
}
