// Command self-install: the plugin mirrors /repo-init into opencode's commands
// dir on load — no terminal copy step. Idempotent (never overwrites edits).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetState } from "../../src/core/state.ts";
import { ensureCommand } from "../../src/adapters/opencode/commands.ts";
import { loadPlugin } from "../harness.ts";
import { removeStore } from "../helpers/remove-store.ts";

let commandsDirPath: string;
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-cmd-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  process.env.OPENCODE_COMMANDS_DIR = join(root, "commands");
  commandsDirPath = process.env.OPENCODE_COMMANDS_DIR;
  resetState();
});

afterEach(() => {
  removeStore(root);
});

describe("OpenCode command installation", () => {
  const commands = ["repo-init", "memory-report", "review-memories"];

  test("concurrent installers claim a new file only once", async () => {
    const results = await Promise.all([
      ensureCommand("repo-init"),
      ensureCommand("repo-init"),
    ]);
    expect(results.filter(Boolean)).toEqual([
      join(commandsDirPath, "repo-init.md"),
    ]);
  });

  test.each(["override", "xdg", "relative", "empty", "unset"])(
    "installs all commands once in an isolated home (%s)",
    (mode) => {
      const home = join(root, "home");
      const xdg = join(root, "profile");
      mkdirSync(home);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
      };
      delete env.XDG_CONFIG_HOME;
      if (mode !== "override") delete env.OPENCODE_COMMANDS_DIR;
      if (mode === "override" || mode === "xdg") env.XDG_CONFIG_HOME = xdg;
      if (mode === "relative") env.XDG_CONFIG_HOME = "relative";
      if (mode === "empty") env.XDG_CONFIG_HOME = "";
      const fallback = join(home, ".config", "opencode", "commands");
      const profile = join(xdg, "opencode", "commands");
      const target =
        mode === "override"
          ? commandsDirPath
          : mode === "xdg"
            ? profile
            : fallback;
      const install = () => {
        const child = Bun.spawnSync({
          cmd: [
            process.execPath,
            "-e",
            `
            import { homedir } from "node:os";
            import { ensureCommand } from ${JSON.stringify(new URL("../../src/adapters/opencode/commands.ts", import.meta.url).href)};
            if (homedir() !== process.env.HOME) throw new Error("unexpected home");
            for (const name of ${JSON.stringify(commands)}) await ensureCommand(name);
          `,
          ],
          cwd: root,
          env,
        });
        if (child.exitCode) throw new Error(child.stderr.toString());
      };
      install();
      for (const dir of [commandsDirPath, profile, fallback]) {
        if (dir !== target) expect(existsSync(dir)).toBe(false);
      }
      const files = commands.map((name) => join(target, `${name}.md`));
      for (const file of files) {
        expect(readFileSync(file, "utf8")).toContain("description:");
        writeFileSync(file, "edited");
      }
      install();
      for (const file of files)
        expect(readFileSync(file, "utf8")).toBe("edited");
    },
  );

  test.each(commands)(
    "fresh /%s installation retains its description frontmatter",
    async (name) => {
      const target = await ensureCommand(name);
      if (!target) throw new Error(`command ${name} was not installed`);
      const installed = readFileSync(target, "utf8");
      expect(installed).toMatch(/^---\r?\ndescription: [^\r\n]+\r?\n---\r?\n/);
      expect(installed).toBe(
        readFileSync(
          join(import.meta.dir, "..", "..", "command", `${name}.md`),
          "utf8",
        ),
      );
    },
  );

  test("writes /repo-init on plugin load; content points at memory_init", async () => {
    mkdirSync(commandsDirPath, { recursive: true });
    await loadPlugin(process.cwd());
    const target = join(commandsDirPath, "repo-init.md");
    expect(existsSync(target)).toBe(true);
    expect(readFileSync(target, "utf8")).toContain("memory_init");
  });

  test("installs /review-memories at startup and preserves later edits", async () => {
    const target = join(commandsDirPath, "review-memories.md");
    const plugin = await loadPlugin(process.cwd());
    try {
      expect(readFileSync(target, "utf8")).toContain("memory_remember");
      writeFileSync(target, "# edited review\n");
      expect(await ensureCommand("review-memories")).toBeNull();
      expect(readFileSync(target, "utf8")).toBe("# edited review\n");
    } finally {
      await plugin.cleanup();
    }
  });

  test("does not overwrite an existing command (write-if-missing)", async () => {
    mkdirSync(commandsDirPath, { recursive: true });
    const target = join(commandsDirPath, "repo-init.md");
    writeFileSync(target, "# user-customized\n");
    await loadPlugin(process.cwd());
    expect(readFileSync(target, "utf8")).toBe("# user-customized\n");
  });

  test("a missing command source returns null and writes no command", async () => {
    // Exercise the actual missing-source branch without changing the package.
    expect(existsSync(commandsDirPath)).toBe(false);
    expect(await ensureCommand("deliberately-absent-test-command")).toBeNull();
    expect(existsSync(commandsDirPath)).toBe(false);
  });
});
