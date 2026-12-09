import assert from "node:assert/strict";
import { cpSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

export type AdapterName = "opencode";

async function run(args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const child = Bun.spawn(args, { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [exit, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  assert.equal(exit, 0, `${args.join(" ")}\n${stdout}\n${stderr}`);
}

/** Pack the unchanged production sources as a separate consumer of the engine. */
export async function installExtractedAdapter({
  adapter,
  consumer,
  engineTarball,
  env = process.env,
}: {
  adapter: AdapterName;
  consumer: string;
  engineTarball: string;
  env?: NodeJS.ProcessEnv;
}) {
  consumer = realpathSync(consumer);
  const name = `osi-external-${adapter}`;
  const source = join(dirname(consumer), name);
  mkdirSync(source);
  cpSync(
    join(
      consumer,
      "node_modules/opencode-self-improvement/src/adapters",
      adapter,
    ),
    join(source, "src"),
    { recursive: true },
  );
  const entry = "./src/plugin.ts";
  await Bun.write(
    join(source, "index.ts"),
    `export { default } from "${entry}";\nexport * from "${entry}";\n`,
  );
  await Bun.write(
    join(source, "tui.ts"),
    'export { default } from "./src/tui/panel.tsx";\n',
  );
  await Bun.write(
    join(source, "package.json"),
    JSON.stringify({
      name,
      version: "0.0.0",
      type: "module",
      main: "./index.ts",
      exports: {
        ".": "./index.ts",
        "./tui": "./src/tui/panel.tsx",
      },
      files: ["src", "index.ts", "tui.ts"],
      dependencies: { "opencode-self-improvement": `file:${engineTarball}` },
    }),
  );
  const archive = join(dirname(consumer), `${name}.tgz`);
  await run(
    [process.execPath, "pm", "pack", "--filename", archive],
    source,
    env,
  );
  await run(
    [process.execPath, "add", "--ignore-scripts", archive],
    consumer,
    env,
  );
  const installed = join(consumer, "node_modules", name);
  assert.equal(realpathSync(installed), installed);
  return { name, installed, entry: join(installed, entry) };
}

/** Make any accidental fallback to a bundled adapter fail in the fixture. */
export function removeBundledAdapters(consumer: string) {
  const modules = realpathSync(join(consumer, "node_modules"));
  const engine = realpathSync(join(modules, "opencode-self-improvement"));
  assert.equal(dirname(engine), modules);
  const adapters = realpathSync(join(engine, "src/adapters"));
  assert.equal(adapters, join(engine, "src/adapters"));
  rmSync(adapters, { recursive: true, force: true, maxRetries: 5 });
}
