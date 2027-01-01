// Self-installs the plugin's slash commands as part of plugin load, so users
// never run a terminal command to set up. Command markdown ships in the
// package (command/<name>.md) and is mirrored idempotently
// (write-if-missing; never overwrites a user's edits). Failures are swallowed —
// a missing command degrades to "ask the model to call the tool".
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { readMemoryCommand } from "opencode-self-improvement/host";

export function commandsDir(): string {
  const override = process.env.OPENCODE_COMMANDS_DIR;
  if (override) return override;
  const xdg = process.env.XDG_CONFIG_HOME;
  const config = xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".config");
  return join(config, "opencode", "commands");
}

export async function ensureCommand(name: string): Promise<string | null> {
  try {
    if (
      name !== "repo-init" &&
      name !== "memory-report" &&
      name !== "review-memories"
    )
      return null;
    const target = join(commandsDir(), `${name}.md`);
    if (existsSync(target)) return null;
    const text = await readMemoryCommand(name);
    await mkdir(dirname(target), { recursive: true });
    // Another loader or editor may have created the file during the awaits.
    await writeFile(target, text, { flag: "wx" });
    return target;
  } catch {
    return null;
  }
}

export async function ensureInitCommand(): Promise<string | null> {
  return ensureCommand("repo-init");
}

// /memory-report: the chat-client parity for the terminal /memory panel
// (drives the memory_status tool). Terminal users with the TUI half get the
// live panel via /memory instead; both are documented in the README.
export async function ensureMemoryReportCommand(): Promise<string | null> {
  return ensureCommand("memory-report");
}
