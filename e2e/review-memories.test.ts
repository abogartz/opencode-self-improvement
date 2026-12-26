import { expect, test } from "bun:test";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeGuest, REPO, startFake, turn } from "./support/harness.ts";
import { startServer } from "./support/server.ts";

function call(name: string, args: object) {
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

test("/review-memories presents drafts before an edited decision is saved", async () => {
  const fake = await startFake();
  const guest = makeGuest(fake, REPO, [], { autoCapture: false });
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    const configDir = guest.env.XDG_CONFIG_HOME;
    if (!configDir) throw new Error("The guest config directory is missing");
    guest.env.OPENCODE_COMMANDS_DIR = join(configDir, "opencode", "commands");
    const guide = "architecture.md";
    const draft =
      "Use SQLite for the local queue, as recorded in architecture.md.";
    const approved =
      "Use SQLite for the local queue on single-machine installs, as recorded in architecture.md.";
    writeFileSync(join(guest.projDir, guide), approved);
    const git = Bun.spawnSync(["git", "init", "--quiet", guest.projDir]);
    expect(git.exitCode, git.stderr.toString()).toBe(0);

    server = await startServer(guest);
    const base = server.url;
    const headers = {
      authorization: `Basic ${btoa(`opencode:${guest.env.OPENCODE_PASSWORD}`)}`,
      "content-type": "application/json",
    };
    const req = async (path: string, body?: object) => {
      const res = await fetch(base + path, {
        headers,
        method: body ? "POST" : "GET",
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15_000),
      });
      const data = await res.text();
      expect(res.ok, `${path}: ${data}`).toBe(true);
      return data;
    };
    const { data: session } = JSON.parse(
      await req("/api/session", { location: { directory: guest.projDir } }),
    );
    const sessionPath = `/api/session/${session.id}`;
    const prompt = (text: string) => req(`${sessionPath}/prompt`, { text });
    const waitForText = async (text: string) => {
      for (const deadline = Date.now() + 15_000; Date.now() < deadline; ) {
        if ((await req(`${sessionPath}/context`)).includes(text)) return;
        await Bun.sleep(100);
      }
      throw new Error(`Timed out waiting for the host to show: ${text}`);
    };
    const storeRows = () =>
      readdirSync(guest.memoryDir)
        .filter((name) => /^\d{4}-\d{2}-\d{2}\.logfmt$/.test(name))
        .flatMap((name) =>
          readFileSync(join(guest.memoryDir, name), "utf8")
            .split("\n")
            .filter(Boolean),
        );

    fake.setSteps({
      "queue discussion": [
        call("read", { path: join(guest.projDir, guide) }),
        { content: "DECISION-RECORDED" },
      ],
    });
    await prompt(
      "In our queue discussion we picked SQLite. I also floated Redis for a later load test.",
    );
    await waitForText("DECISION-RECORDED");
    expect(await req(`${sessionPath}/context`)).toContain(approved);

    const drafts =
      `1. ${draft} Evidence: architecture.md.\n` +
      "2. Try Redis in a later load test. Evidence: unconfirmed idea from the user discussion.\n" +
      "Which drafts should I keep?";
    // The model sees the expanded template, not the slash command name.
    const marker = "Review what the current session learned";
    const template = join(
      guest.env.OPENCODE_COMMANDS_DIR,
      "review-memories.md",
    );
    expect(readFileSync(template, "utf8")).toContain(marker);
    fake.setSteps({ [marker]: [{ content: drafts }] });
    await req(`${sessionPath}/command`, { name: "review-memories", text: "" });
    await waitForText("Which drafts should I keep?");
    expect(storeRows()).toEqual([]);

    const edited = `Revised draft 1. ${approved} Keep this version?`;
    fake.setSteps({ "Edit draft 1": [{ content: edited }] });
    await prompt(
      "Edit draft 1 to cover single-machine installs. Discard draft 2.",
    );
    await waitForText("Keep this version?");
    expect(storeRows()).toEqual([]);

    fake.setSteps({
      "Keep the revised draft 1": [
        call("memory_remember", {
          type: "decision",
          scope: "local-queue",
          content: approved,
          global: false,
        }),
        { content: "REVIEW-COMPLETE" },
      ],
    });
    await prompt("Keep the revised draft 1.");
    await waitForText("REVIEW-COMPLETE");
    const rows = storeRows();
    const afterSave = await req(`${sessionPath}/context`);
    expect(afterSave).toContain("Remembered: decision in local-queue");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain(approved);

    fake.setSteps({
      "Recall the queue decision": [
        call("memory_recall", { query: "SQLite local queue" }),
        { content: "RECALL-COMPLETE" },
      ],
    });
    const recalled = await turn(
      fake,
      guest,
      "Recall the queue decision.",
      30_000,
      base,
    );
    expect(recalled.errors()).toEqual([]);
    expect(recalled.outputs("memory_recall")[0]).toContain(approved);
    expect(recalled.outputs("memory_recall")[0]).not.toContain("Redis");
  } finally {
    try {
      await server?.stop();
    } finally {
      rmSync(guest.root, { recursive: true, force: true });
      fake.stop();
    }
  }
}, 90_000);
