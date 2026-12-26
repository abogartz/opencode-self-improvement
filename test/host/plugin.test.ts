// Smoke test: the V2 plugin's setup registers the full surface (tools, tool &
// session hooks) and the memory-first prompt injection works. This is what
// "install from scratch as an opencode extension" depends on.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pluginDefault, { SelfImprovement } from "../../index.ts";
import { memoryRoot } from "../../src/core/config/paths.ts";
import { formatLine } from "../../src/core/logfmt/format.ts";
import { resetState } from "../../src/core/state.ts";
import { loadPlugin } from "../harness.ts";
import { createOpenCodeMemoryHost } from "../../src/adapters/opencode/memory-host.ts";
import { setupMemory } from "../../src/runtime/setup.ts";
import { readEvidenceLog, ev } from "../helpers/logfmt.ts";
import { waitFor } from "../helpers/wait-for.ts";
import { droppedEvidenceWrites } from "../../src/telemetry/record.ts";
import { resolveRepo, setRepoScope } from "../../src/identity/repokey.ts";
import { removeStore } from "../helpers/remove-store.ts";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-plugin-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  process.env.OPENCODE_COMMANDS_DIR = join(root, "commands");
  mkdirSync(join(root, "repo"), { recursive: true });
  resetState();
});

afterEach(() => {
  removeStore(root);
});

const dir = () => join(process.env.OPENCODE_MEMORY_DIR!, "..", "repo");

describe("plugin wiring (OpenCode V2)", () => {
  test.each([true, false])(
    "failed subscriptions keep their warnings (writable evidence: %s)",
    async (writable) => {
      const plugin = await loadPlugin(dir(), {});
      const owner = resolveRepo(dir());
      const store = memoryRoot();
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        await waitFor(() => plugin.capture.events.subscribeCalls === 2);
        // Another instance can own the ambient repository when the bus fails.
        setRepoScope({ key: "b".repeat(40), path: join(root, "other") });
        if (!writable)
          process.env.OPENCODE_MEMORY_DIR = "refused-relative-store";
        plugin.capture.events.push(null);
        plugin.capture.events.push({
          get type() {
            throw new Error("private event marker");
          },
        });
        const warnings = () =>
          warn.mock.calls.map(([message]) => String(message));
        await waitFor(
          () =>
            warnings().some((s) => s.includes("lifecycle subscription")) &&
            warnings().some((s) =>
              s.includes("auto-capture (idle) subscription"),
            ),
        );
        expect(
          warnings().filter((s) => s.includes("subscription")),
        ).toHaveLength(2);
        if (!writable) {
          expect(droppedEvidenceWrites()).toMatchObject({
            dropped: 2,
            lastEvent: "subscription_failed",
          });
        }
      } finally {
        process.env.OPENCODE_MEMORY_DIR = store;
        warn.mockRestore();
        setRepoScope(null);
        await plugin.cleanup();
      }
      const failures = ev(readEvidenceLog(), "subscription_failed");
      expect(failures.map((row) => row.subsystem).sort()).toEqual(
        writable ? ["capture", "lifecycle"] : [],
      );
      for (const row of failures) {
        expect(row).toEqual({
          ev: "subscription_failed",
          ts: expect.any(String),
          harness: "opencode",
          repo: owner.key,
          repoPath: owner.path,
          subsystem: row.subsystem,
          reason: "subscription_error",
        });
      }
      expect(droppedEvidenceWrites()).toBeNull();
    },
  );

  test("normal shutdown emits no subscription failure", async () => {
    const plugin = await loadPlugin(dir(), {});
    await plugin.cleanup();
    expect(ev(readEvidenceLog(), "subscription_failed")).toHaveLength(0);
  });

  test("a stream that throws synchronously still records a failure", async () => {
    const host = createOpenCodeMemoryHost({
      tool: { async transform() {}, async hook() {} },
      session: { async hook() {} },
      event: {
        subscribe() {
          throw new Error("cannot start stream");
        },
      },
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const runtime = await setupMemory(host, {
        directory: dir(),
        options: { autoCapture: false },
      });
      await runtime.dispose();
      expect(
        ev(readEvidenceLog(), "subscription_failed").map(
          (row) => row.subsystem,
        ),
      ).toEqual(["lifecycle"]);
    } finally {
      warn.mockRestore();
    }
  });

  test.each([true, false])(
    "a failed disposer only warns (rollback: %p)",
    async (rollback) => {
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      const host = createOpenCodeMemoryHost({
        tool: {
          async transform() {},
          async hook() {
            return {
              dispose() {
                throw new Error("failed disposer");
              },
            };
          },
        },
        session: {
          async hook() {
            if (rollback) throw new Error("registration failed");
          },
        },
      });
      try {
        const pending = setupMemory(host, { directory: dir() });
        if (rollback)
          await expect(pending).rejects.toThrow("registration failed");
        else await (await pending).dispose();
        expect(
          warn.mock.calls.some(([msg]) =>
            String(msg).includes("failed disposer"),
          ),
        ).toBe(true);
        expect(ev(readEvidenceLog(), "subscription_failed")).toHaveLength(0);
        expect(droppedEvidenceWrites()).toBeNull();
      } finally {
        warn.mockRestore();
      }
    },
  );

  test("default export is the plugin and setup registers tools + hooks", async () => {
    expect(pluginDefault).toBe(SelfImprovement);
    expect(pluginDefault.id).toBe("opencode-self-improvement");
    expect(typeof pluginDefault.setup).toBe("function");

    const loaded = await loadPlugin(dir());

    expect(Object.keys(loaded.tools).sort()).toEqual(
      [
        "memory_consolidate",
        "memory_decay",
        "memory_evidence",
        "memory_export",
        "memory_forget",
        "memory_import",
        "memory_init",
        "memory_list",
        "memory_merge_review",
        "memory_recall",
        "memory_remember",
        "memory_status",
        "memory_undo",
        "memory_update",
      ].sort(),
    );
    // tool hooks (execute.before/after) and session hooks (context/prompt/compaction)
    expect(typeof loaded.toolHooks["execute.before"]).toBe("function");
    expect(typeof loaded.toolHooks["execute.after"]).toBe("function");
    expect(typeof loaded.sessionHooks["context"]).toBe("function");
    expect(typeof loaded.sessionHooks["prompt"]).toBe("function");
    expect(typeof loaded.sessionHooks["compaction"]).toBe("function");
  });

  test("session.prompt leaves admitted text untouched; session.context delivers memory invisibly", async () => {
    const mem = join(memoryRoot(), "2026-09-18.logfmt");
    mkdirSync(memoryRoot(), { recursive: true });
    appendFileSync(
      mem,
      formatLine({
        ts: new Date().toISOString(),
        type: "pattern",
        scope: "Babylon.js",
        content:
          "Run Babylon.js unit tests with npx vitest run from the repo root.",
      }) + "\n",
    );
    const loaded = await loadPlugin(dir());

    const event: { sessionID: string; prompt: { text: string } } = {
      sessionID: "ses_x",
      prompt: { text: "run the unit tests for Babylon.js" },
    };
    await loaded.sessionHooks["prompt"]!(event);

    // Prompt text is stored verbatim and rendered in the UI — it must never carry injected memory.
    expect(event.prompt.text).toBe("run the unit tests for Babylon.js");

    const delivered: {
      sessionID: string;
      system: Array<{ type: string; text: string }>;
    } = {
      sessionID: "ses_x",
      system: [],
    };
    await loaded.sessionHooks["context"]!(delivered);
    expect(delivered.system.map((part) => part.text).join("\n")).toContain(
      "npx vitest run",
    ); // relevant memory via system channel
  });

  test("session.prompt fails closed (text untouched, nothing stashed) when nothing matches", async () => {
    const loaded = await loadPlugin(dir());
    const event: { sessionID: string; prompt: { text: string } } = {
      sessionID: "ses_x",
      prompt: { text: "zzz nothing relevant here" },
    };
    await loaded.sessionHooks["prompt"]!(event);
    expect(event.prompt.text).toBe("zzz nothing relevant here");
    const delivered: {
      sessionID: string;
      system: Array<{ type: string; text: string }>;
    } = {
      sessionID: "ses_x",
      system: [],
    };
    await loaded.sessionHooks["context"]!(delivered);
    expect(delivered.system.map((part) => part.text).join("\n")).not.toContain(
      "zzz",
    );
  });

  test("session.context pushes the memory digest as a system text part", async () => {
    mkdirSync(memoryRoot(), { recursive: true });
    appendFileSync(
      join(memoryRoot(), "2026-09-18.logfmt"),
      formatLine({
        ts: new Date().toISOString(),
        type: "pattern",
        scope: "engine",
        content: "build with npm run build:source",
      }) + "\n",
    );
    const loaded = await loadPlugin(dir());
    const event: {
      sessionID: string;
      system: Array<{ type: string; text: string }>;
    } = {
      sessionID: "ses_ctx",
      system: [],
    };
    await loaded.sessionHooks["context"]!(event);
    expect(event.system).toHaveLength(1);
    expect(event.system[0].type).toBe("text");
    expect(event.system[0].text).toContain("## Persistent memory");
    // With no query, the digest advertises recall rather than injecting rows.
    expect(event.system[0].text).toContain(
      "Check memory_recall BEFORE grepping or reading",
    );
    expect(event.system[0].text).toContain(
      "Relevant memories are also auto-injected when your message matches.",
    );
  });
});
