import { expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { formatLine } from "../../src/core/logfmt/format.ts";
import { join } from "node:path";
import type { LifecycleHandlers } from "../../src/host/lifecycle.ts";
import { resolveRepo, sessionDirFirm } from "../../src/identity/repokey.ts";
import { setupMemory } from "../../src/runtime/setup.ts";
import { appendMemory } from "../../src/store/files/append.ts";
import { loadAll } from "../../src/store/files/load.ts";
import { readEvidenceLog } from "../helpers/logfmt.ts";
import { withTempStore } from "../helpers/temp-store.ts";
import { TestHost } from "../simulator/host.ts";

const store = withTempStore();
const config = { options: { autoCapture: false } };

for (const [port, method] of [
  ["tools", "registerTools"],
  ["lifecycle", "register"],
] as const) {
  test(`setup checks the original ${port} port before registration`, async () => {
    const d = new TestHost("broken");
    Object.assign(d.host[port], { [method]: undefined });
    await expect(setupMemory(d.host, config)).rejects.toThrow(
      `${port}.${method}`,
    );
    expect(d.commands.calls).toHaveLength(0);
    expect(d.toolRegistration.calls).toHaveLength(0);
  });
}

test("a shutdown declaration cannot substitute for a lifecycle disposer", async () => {
  const { host } = new TestHost("broken");
  host.lifecycle.register = async () => ({ dispose: undefined as never });
  await expect(setupMemory(host, config)).rejects.toThrow("dispose");
});

for (const [section, key] of [
  ["context", "system"],
  ["context", "toolResults"],
  ["context", "observedToolResults"],
  ["context", "promptDependentCache"],
  ["shutdown", "cooperative"],
  ["shutdown", "forcedExit"],
] as const) {
  test(`setup rejects invalid ${section}.${key} even without capture`, async () => {
    const d = new TestHost("broken");
    Object.assign(d.host.capabilities[section], { [key]: "invalid" });
    await expect(d.start()).rejects.toThrow(`${section}.${key}`);
    expect(d.disposal.calls).toHaveLength(1);
  });
}

test("setup checks declarations after registration and cleans up before capture starts", async () => {
  const d = new TestHost("broken");
  const { host } = d;
  const declared = host.capabilities;
  Object.defineProperty(host, "capabilities", {
    get() {
      expect(d.registration.calls).toHaveLength(1);
      return { ...declared, usageReceipts: "yes" };
    },
  });
  const events = spyOn(host.capture, "turnEndEvents");
  await expect(setupMemory(host)).rejects.toThrow("usageReceipts");
  expect(events).not.toHaveBeenCalled();
  expect(d.disposal.calls).toHaveLength(1);
  expect(readEvidenceLog().some((row) => row.ev === "plugin_load")).toBe(false);
});

for (const [declared, phase, observed] of [
  ["split", undefined, "combined"],
  ["combined", "prepare", "split"],
  ["unavailable", "complete", "split"],
] as const) {
  test(`registration delivered ${observed} compaction despite declaring ${declared}`, async () => {
    const d = new TestHost("drift", { compaction: declared });
    const register = d.host.lifecycle.register;
    d.host.lifecycle.register = async (handlers) => {
      const registration = await register(handlers);
      await handlers.compact({ phase, transcript: undefined });
      return registration;
    };
    await expect(setupMemory(d.host, config)).rejects.toThrow(
      `compaction declared ${declared}, observed ${observed}`,
    );
    expect(d.disposal.calls).toHaveLength(1);
  });
}

test("a late phase mismatch warns once and preserves actual compaction semantics", async () => {
  const d = new TestHost("drift", { compaction: "combined" });
  const runtime = await d.start();
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    for (const phase of ["prepare", "complete"] as const) {
      await d.emit("compact", {
        sessionID: "reader",
        phase,
        transcript: undefined,
      });
    }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain(
      "compaction declared combined, observed split",
    );
    expect(
      readEvidenceLog().filter((row) => row.ev === "t2_compaction"),
    ).toHaveLength(1);
  } finally {
    warn.mockRestore();
    await runtime.dispose();
  }
});

test("a host without tools, commands or directory sources can still register lifecycle hooks", async () => {
  const d = new TestHost("degraded", {
    capabilities: {
      tools: false,
      commands: false,
      sessionDirectory: false,
      transcriptDirectory: false,
    },
  });
  const runtime = await d.start();
  try {
    expect(runtime.capabilities.tools).toBe(false);
    expect(d.tools.size).toBe(0);
    expect(d.registration.calls).toHaveLength(1);
  } finally {
    await runtime.dispose();
  }
});

test("tool transforms may run after setup and directory lookups are optional", async () => {
  const { host } = new TestHost("deferred");
  let transform: Parameters<typeof host.tools.registerTools>[0] | undefined;
  host.tools = {
    directories: {},
    async registerTools(register) {
      transform = register;
    },
  };
  const runtime = await setupMemory(host, config);
  try {
    const names: string[] = [];
    transform?.({ add: (tool) => names.push(tool.name) });
    expect(names).toHaveLength(14);
  } finally {
    await runtime.dispose();
  }
});

for (const key of [
  "installCommands",
  "fromTranscript",
  "fromSession",
] as const) {
  test(`setup rejects a non-callable ${key}`, async () => {
    const { host } = new TestHost("broken");
    Object.assign(key === "installCommands" ? host : host.tools.directories, {
      [key]: null,
    });
    await expect(setupMemory(host, config)).rejects.toThrow(key);
  });
}

test("setup requires a directory port even when both lookups are absent", async () => {
  const { host } = new TestHost("broken");
  Object.assign(host.tools, { directories: null });
  await expect(setupMemory(host, config)).rejects.toThrow("tools.directories");
});

function replacingDirectories(replacement: unknown) {
  const d = new TestHost("replacement");
  const register = d.host.lifecycle.register;
  d.host.lifecycle.register = async (handlers) => {
    const registration = await register(handlers);
    Object.assign(d.host.tools, { directories: replacement });
    return registration;
  };
  return d;
}

for (const [replacement, field] of [
  [null, "tools.directories"],
  [42, "tools.directories"],
  [{ fromSession: null }, "tools.directories.fromSession"],
  [{ fromTranscript: null }, "tools.directories.fromTranscript"],
] as const) {
  test(`setup rejects and disposes an invalid directory replacement: ${JSON.stringify(replacement)}`, async () => {
    const d = replacingDirectories(replacement);
    await expect(d.start()).rejects.toThrow(field);
    expect(d.disposal.calls).toHaveLength(1);
  });
}

test("tool identity uses the replacement directory port with its receiver", async () => {
  const calls: unknown[] = [];
  const replacement = {
    async fromTranscript() {
      calls.push(this);
      return undefined;
    },
    async fromSession() {
      calls.push(this);
      return store.root;
    },
  };
  const d = replacingDirectories(replacement);
  const runtime = await d.start();
  try {
    await d.invoke("reader", "memory_forget", {
      type: "learning",
      scope: "archive",
      reason: "Testing the replacement directory lookup",
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toBe(replacement);
    expect(calls[1]).toBe(replacement);
    expect(sessionDirFirm("reader")).toBe(store.root);
    expect(d.transcriptDirectoryReads.calls).toHaveLength(0);
    expect(d.sessionDirectoryReads.calls).toHaveLength(0);
  } finally {
    await runtime.dispose();
  }
});

for (const pending of [false, true]) {
  test(`replacement handles an early session lookup (pending=${pending})`, async () => {
    const d = new TestHost("early");
    const first = d.sessionDirectoryReads.pause("old port");
    const register = d.host.lifecycle.register;
    let reads = 0;
    const replacement = { fromSession: async () => store.root };
    d.host.lifecycle.register = async (handlers) => {
      const registration = await register(handlers);
      handlers.identity({ sessionID: "early" });
      await first.entered;
      if (!pending) {
        first.resolve(undefined);
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      Object.defineProperty(d.host.tools, "directories", {
        get: () => (++reads === 1 ? replacement : {}),
      });
      return registration;
    };
    const runtime = await d.start();
    try {
      await d.invoke("early", "memory_forget", {
        type: "learning",
        scope: "archive",
        reason: "Testing an early identity lookup",
      });
      expect(sessionDirFirm("early")).toBe(store.root);
      expect(reads).toBe(1);
    } finally {
      if (pending) first.resolve(store.memoryDir);
      await new Promise<void>((resolve) => setImmediate(resolve));
      await runtime.dispose();
    }
    expect(sessionDirFirm("early")).toBe(store.root);
  });
}

for (const [method, change] of [
  ["fromSession", "method"],
  ["fromSession", "port"],
  ["fromSession", "port with transcript"],
  ["fromTranscript", "method"],
  ["fromTranscript", "port"],
] as const) {
  test(`a replaced ${method} cannot confirm the old repository before registration returns (${change})`, async () => {
    const sid = `early-${method}-${change}`;
    const old = join(store.root, "old");
    const own = join(store.root, "own");
    mkdirSync(old);
    mkdirSync(own);
    const d = new TestHost("early", { directory: store.root });
    const paused = (
      method === "fromSession"
        ? d.sessionDirectoryReads
        : d.transcriptDirectoryReads
    ).pause("original lookup");
    let calls = 0;
    const replacement = async () => {
      calls++;
      return own;
    };
    const register = d.host.lifecycle.register;
    d.host.lifecycle.register = async (handlers) => {
      const registration = await register(handlers);
      const early = handlers.prompt({ sessionID: sid, text: "Resume work" });
      await paused.entered;
      if (change === "port with transcript")
        d.host.tools.directories = {
          fromTranscript: replacement,
          fromSession: async () => old,
        };
      else if (change === "port")
        d.host.tools.directories = { [method]: replacement };
      else d.host.tools.directories[method] = replacement;
      paused.resolve(old);
      await early;
      return registration;
    };
    const runtime = await d.start();
    try {
      await d.invoke(sid, "memory_remember", {
        type: "context",
        scope: "archive",
        status: "open",
        content:
          "The archive rollout will evaluate retention policies before the next deployment.",
      });
      expect(calls).toBe(1);
      expect((await loadAll()).map((row) => row.repoPath)).toEqual([
        resolveRepo(own).path,
      ]);
    } finally {
      await runtime.dispose();
    }
  });
}

for (const change of ["none", "method", "attached"] as const) {
  test(`a resumed session reads its own repository after an early identity event (port change: ${change})`, async () => {
    const sid = `resumed-${change}`;
    const setup = join(store.root, `setup-${change}`);
    const own = join(store.root, `own-${change}`);
    for (const dir of [setup, own]) mkdirSync(dir);
    const d = new TestHost("early", {
      directory: setup,
      capabilities: { sessionDirectory: change !== "attached" },
    });
    if (change === "none") d.directories.set(sid, own);
    const port = d.host.tools.directories;
    const register = d.host.lifecycle.register;
    let live!: LifecycleHandlers;
    d.host.lifecycle.register = async (handlers) => {
      live = handlers;
      const registration = await register(handlers);
      handlers.identity({ sessionID: sid });
      // Let the early lookup finish before the host changes its port.
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (change !== "none") port.fromSession = async () => own;
      return registration;
    };
    const runtime = await d.start();
    try {
      for (const [dir, content] of [
        [setup, "SETUP_PRIVATE"],
        [own, "OWN_PRIVATE"],
      ] as const) {
        const repo = resolveRepo(dir);
        await appendMemory({
          type: "context",
          scope: "planning",
          status: "open",
          content,
          repo: repo.key,
          repoPath: repo.path,
        });
      }
      await live.prompt({ sessionID: sid, text: "Resume the planning work" });
      const { content } = await d.invoke(sid, "memory_recall", {});
      expect(content).toContain("OWN_PRIVATE");
      expect(content).not.toContain("SETUP_PRIVATE");
    } finally {
      await runtime.dispose();
    }
  });
}

for (const first of ["answers", "fails", "finds nothing"] as const) {
  test(`a write waits for its own repository when an early lookup ${first}`, async () => {
    const setup = join(store.root, "setup");
    const own = join(store.root, "own");
    mkdirSync(setup);
    mkdirSync(own);
    const d = new TestHost("early", { directory: setup });
    const started = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<string | undefined>();
    let calls = 0;
    d.host.tools.directories.fromSession = async () => {
      if (++calls === 1) {
        started.resolve();
        return answer.promise;
      }
      return own;
    };
    const register = d.host.lifecycle.register;
    d.host.lifecycle.register = async (handlers) => {
      const registration = await register(handlers);
      handlers.identity({ sessionID: "writer" });
      await started.promise;
      return registration;
    };
    const runtime = await d.start();
    try {
      const write = d.invoke("writer", "memory_remember", {
        type: "context",
        scope: "archive",
        status: "open",
        content:
          "The archive rollout will evaluate retention policies before the next deployment.",
      });
      await Bun.sleep(20);
      expect(calls).toBe(1);
      expect(await loadAll()).toHaveLength(0);
      if (first === "fails") answer.reject(new Error("unavailable"));
      else answer.resolve(first === "answers" ? own : undefined);
      await write;
      expect(calls).toBe(first === "answers" ? 1 : 2);
      expect((await loadAll()).map((row) => row.repoPath)).toEqual([
        resolveRepo(own).path,
      ]);
      expect(sessionDirFirm("writer")).toBe(own);
    } finally {
      answer.resolve(own);
      await runtime.dispose();
    }
  });
}

for (const change of ["removed", "replaced"] as const) {
  test(`a pending ${change} session method cannot send a write to the setup repository`, async () => {
    const sid = `writer-${change}`;
    const setup = join(store.root, "setup");
    const own = join(store.root, "own");
    mkdirSync(setup);
    mkdirSync(own);
    const d = new TestHost("early", {
      directory: setup,
      options: { autoCapture: true },
    });
    const started = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<string>();
    const port = d.host.tools.directories;
    port.fromSession = async () => {
      started.resolve();
      return answer.promise;
    };
    const register = d.host.lifecycle.register;
    d.host.lifecycle.register = async (handlers) => {
      const registration = await register(handlers);
      handlers.identity({ sessionID: sid });
      await started.promise;
      if (change === "removed") delete port.fromSession;
      else port.fromSession = async () => undefined;
      return registration;
    };
    const runtime = await d.start();
    try {
      const remember = () =>
        d.invoke(sid, "memory_remember", {
          type: "context",
          scope: "archive",
          status: "open",
          content:
            "The archive rollout will evaluate retention policies before the next deployment.",
        });
      const result = await remember();
      expect(result.content).toContain("no resolvable repository");
      expect(await loadAll()).toHaveLength(0);
      const repo = resolveRepo(setup);
      const ts = new Date(Date.now() - 30 * 86_400_000).toISOString();
      mkdirSync(store.memoryDir, { recursive: true });
      writeFileSync(
        join(store.memoryDir, `${ts.slice(0, 10)}.logfmt`),
        formatLine({
          ts,
          type: "context",
          scope: "planning",
          status: "open",
          content: "Keep the rollout plan with the deployment checklist.",
          repo: repo.key,
          repoPath: repo.path,
        }) + "\n",
      );
      const decay = await d.invoke(sid, "memory_decay", { dryRun: false });
      expect((await loadAll())[0]?.superseded_by).toBeUndefined();
      expect(decay.content).toContain("no resolvable repository");
      const forgotten = await d.invoke(sid, "memory_forget", {
        type: "context",
        scope: "planning",
        reason: "obsolete",
      });
      expect(await loadAll()).toHaveLength(1);
      expect(forgotten.content).toContain("no resolvable repository");
      const restore = await d.invoke(sid, "memory_undo", {
        snapshot: "snapshot.jsonl",
      });
      expect(restore.content).toContain("no resolvable repository");
      const merge = await d.invoke(sid, "memory_merge_review", {
        loser: "a",
        survivor: "b",
        reason: "duplicate",
      });
      expect(merge.content).toContain("no resolvable repository");
      let capture: Promise<void> | undefined;
      await d.emit("compact", {
        sessionID: sid,
        transcript: [
          {
            role: "user",
            text: "Verify the archived deployment checklist and retention policy before publication. ".repeat(
              5,
            ),
          },
        ],
        captureStarted: (work) => {
          capture = work;
        },
      });
      expect(capture).toBeDefined();
      await capture;
      expect(d.generation.calls).toHaveLength(0);
      expect(
        readEvidenceLog().some((row) => row.ev === "auto_capture_refused"),
      ).toBe(true);
      answer.resolve(own);
      await new Promise<void>((resolve) => setImmediate(resolve));
      await remember();
      expect(
        (await loadAll())
          .filter((row) => row.scope === "archive")
          .map((row) => row.repoPath),
      ).toEqual([resolveRepo(own).path]);
    } finally {
      answer.resolve(own);
      await runtime.dispose();
    }
  });
}

test("a callable directory source can enable session lookup during registration", async () => {
  const d = new TestHost("callable");
  let receiver: unknown;
  async function fromSession(this: unknown) {
    receiver = this;
    return undefined;
  }
  const directories = Object.assign(() => {}, { fromSession });
  Object.defineProperty(directories, "fromSession", {
    get() {
      if (!d.registration.calls.length) throw new Error("lookup not ready");
      return fromSession;
    },
  });
  d.host.tools.directories = directories;
  const runtime = await d.start();
  try {
    await d.invoke("reader", "memory_forget", {
      type: "learning",
      scope: "archive",
      reason: "Testing the directory lookup",
    });
    expect(receiver).toBe(directories);
  } finally {
    await runtime.dispose();
  }
});

for (const key of [
  "tools",
  "identityEvents",
  "usageReceipts",
  "toolEvents",
  "promptEvents",
  "compaction",
] as const) {
  test(`setup rejects an invalid ${key} declaration`, async () => {
    const d = new TestHost("broken");
    Object.assign(d.host.capabilities, { [key]: "invalid" });
    await expect(d.start()).rejects.toThrow(key);
    expect(d.disposal.calls).toHaveLength(1);
  });
}

test("late compaction checks follow the live declaration and tolerate getter failures", async () => {
  const { host } = new TestHost("dynamic", { compaction: "combined" });
  let compact!: LifecycleHandlers["compact"];
  host.lifecycle.register = async (handlers) => {
    compact = handlers.compact;
    return { dispose: async () => {} };
  };
  const runtime = await setupMemory(host, config);
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const event = { sessionID: "reader", transcript: undefined };
  try {
    await compact(event);
    Object.assign(host.capabilities, { compaction: "split" });
    expect(runtime.capabilities.compaction).toBe("split");
    await compact({ ...event, phase: "complete" });
    expect(warn).not.toHaveBeenCalled();
    await compact(event);
    expect(warn.mock.calls[0]?.[0]).toContain(
      "compaction declared split, observed combined",
    );
    Object.defineProperty(host, "capabilities", {
      get() {
        throw new Error("unreadable");
      },
    });
    await compact(event);
    await compact(event);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[1]?.[0]).toContain(
      "Cannot verify memory host compaction declaration",
    );
    expect(
      readEvidenceLog().filter((row) => row.ev === "t2_compaction"),
    ).toHaveLength(5);
  } finally {
    warn.mockRestore();
    await runtime.dispose();
  }
});
