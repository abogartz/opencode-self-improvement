import { expect, spyOn, test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createPiMemory } from "../../src/adapters/pi/extension.ts";
import type { PiMemoryConfig } from "../../src/adapters/pi/runtime.ts";
import { readEvidenceLog, field, ev } from "../helpers/logfmt.ts";
import { withTempStore } from "../helpers/temp-store.ts";

const store = withTempStore({ prefix: "osi-pi-binding-" });

// The Pi SDK catches every handler rejection and routes it to its error
// channel, so a handler that throws never surfaces in a headless run. The
// fake below captures rejections the same way, letting these tests assert
// that a binding failure stays visible without costing the turn its receipt.

type Entry = Record<string, unknown>;
type Compaction = NonNullable<PiMemoryConfig["compaction"]>;

function usageEntry(input: number, output: number): Entry {
  return {
    type: "message",
    message: {
      role: "assistant",
      stopReason: "stop",
      usage: { input, cacheRead: 0, cacheWrite: 0, output },
    },
  };
}

const LONG_USER_TEXT =
  "Remember this project fact: the nightly archive job keeps fourteen days of tarballs and the retention window is a deliberate operational constraint. We finished reviewing the archive and importer configuration, checked the deployment procedure, and confirmed that this constraint should be retained for future maintenance sessions.";

async function installPi(
  options: Record<string, unknown>,
  registry: unknown,
  state: { entries: Entry[]; branch: Entry[] },
  compaction?: Compaction,
) {
  const callbacks = new Map<
    string,
    (event: any, ctx: ExtensionContext) => unknown
  >();
  const context = (sid: string) =>
    ({
      cwd: store.root,
      model: undefined,
      modelRegistry: registry,
      sessionManager: {
        getSessionId: () => sid,
        getEntries: () => state.entries,
        getBranch: () => state.branch,
      },
    }) as unknown as ExtensionContext;
  const config: PiMemoryConfig = { options };
  if (compaction) config.compaction = compaction;
  await createPiMemory(config)({
    on: (name, handler) => {
      callbacks.set(name, handler);
      return () => {
        callbacks.delete(name);
      };
    },
    registerTool() {},
    registerCommand() {},
    sendMessage() {},
  });
  return async (name: string, sid: string, event: unknown = {}) => {
    const handler = callbacks.get(name);
    if (!handler) throw new Error(`No Pi handler was registered for ${name}`);
    try {
      await handler(event, context(sid));
      return { rejections: [] as string[] };
    } catch (error) {
      return {
        rejections: [error instanceof Error ? error.message : String(error)],
      };
    }
  };
}

function receiptLines(sid: string) {
  return ev(readEvidenceLog(), "session_usage").filter(
    (line) => field(line, "session") === sid,
  );
}

// Skip lines carry the reason and harness but no session field: identity()
// resolves the repo scope before the skip is recorded, and a scoped line
// never stamps a sid. The store is per-test, so the reason is unique here.
function bindingSkipLines() {
  return ev(readEvidenceLog(), "auto_capture_skipped").filter(
    (line) => field(line, "reason") === "binding_unavailable",
  );
}

// The cadence pass is fire-and-forget by design - the usage handler voids
// it - and session_shutdown aborts in-flight requests, so no signal marks
// the pass's outcome. Polling the evidence is the only deterministic
// assertion that does not race shutdown.
async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 6000;
  while (!check()) {
    if (Date.now() > deadline)
      throw new Error("timed out waiting for the expected evidence line");
    const tick = Promise.withResolvers<void>();
    setTimeout(tick.resolve, 25);
    await tick.promise;
  }
}

function warnedText(calls: unknown[][]): string {
  return calls.map((call) => call.join(" ")).join("\n");
}

test("a configured-but-unavailable capture model still records the turn's usage receipt", async () => {
  const sid = "binding-unavailable";
  const entries: Entry[] = [];
  const branch: Entry[] = [];
  const fire = await installPi(
    { autoCapture: true, captureModel: "fixture/gone", captureEveryNTurns: 0 },
    { find: () => undefined },
    { entries, branch },
  );
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await fire("session_start", sid);
    entries.push(usageEntry(111, 22));
    const result = await fire("agent_end", sid);
    const receipts = receiptLines(sid);
    expect(receipts).toHaveLength(1);
    expect(field(receipts[0]!, "input")).toBe("111");
    expect(field(receipts[0]!, "output")).toBe("22");
    expect(bindingSkipLines()).toHaveLength(1);
    expect(result.rejections).toEqual([]);
    expect(warnedText(warn.mock.calls)).toContain(
      "Pi capture model is unavailable",
    );
  } finally {
    warn.mockRestore();
    await fire("session_shutdown", sid);
  }
});

test("a capture registry that throws still records the turn's usage receipt", async () => {
  const sid = "binding-throws";
  const entries: Entry[] = [];
  const branch: Entry[] = [];
  const fire = await installPi(
    { autoCapture: true, captureModel: "fixture/available" },
    undefined,
    { entries, branch },
  );
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await fire("session_start", sid);
    entries.push(usageEntry(111, 22));
    const result = await fire("agent_end", sid);
    expect(receiptLines(sid)).toHaveLength(1);
    expect(bindingSkipLines()).toHaveLength(1);
    expect(result.rejections).toEqual([]);
    expect(warnedText(warn.mock.calls)).toContain(
      "Capture completion failed (request_failed)",
    );
  } finally {
    warn.mockRestore();
    await fire("session_shutdown", sid);
  }
});

test("agent_settled survives an unavailable capture model and records the skip", async () => {
  const sid = "settled-unavailable";
  const fire = await installPi(
    { autoCapture: true, captureModel: "fixture/gone" },
    { find: () => undefined },
    { entries: [], branch: [] },
  );
  await fire("session_start", sid);
  const result = await fire("agent_settled", sid, { aborted: false });
  expect(result.rejections).toEqual([]);
  expect(bindingSkipLines()).toHaveLength(1);
  expect(ev(readEvidenceLog(), "auto_capture_finish")).toHaveLength(0);
  await fire("session_shutdown", sid);
});

test("session_before_compact survives an unavailable capture model and still prepares compaction", async () => {
  const sid = "compaction-unavailable";
  const prepared: string[][] = [];
  const fire = await installPi(
    { autoCapture: true, captureModel: "fixture/gone" },
    { find: () => undefined },
    { entries: [], branch: [] },
    async (_event, _ctx, anchors) => {
      prepared.push([...anchors]);
    },
  );
  await fire("session_start", sid);
  const result = await fire("session_before_compact", sid, {
    signal: new AbortController().signal,
    preparation: { messagesToSummarize: [], turnPrefixMessages: [] },
    branchEntries: [],
  });
  expect(result.rejections).toEqual([]);
  expect(prepared).toHaveLength(1);
  expect(bindingSkipLines()).toHaveLength(1);
  await fire("session_shutdown", sid);
});

test("a valid capture model keeps the bound cadence path green", async () => {
  const sid = "bound-cadence";
  const entries: Entry[] = [];
  const branch: Entry[] = [
    { type: "message", message: { role: "user", content: LONG_USER_TEXT } },
  ];
  const calls: unknown[] = [];
  const fire = await installPi(
    {
      autoCapture: true,
      captureModel: "fixture/scripted",
      captureEveryNTurns: 1,
    },
    {
      find: (provider: string, id: string) =>
        provider === "fixture" && id === "scripted"
          ? { provider: "fixture", id: "scripted" }
          : undefined,
      streamSimple: (model: unknown) => {
        calls.push(model);
        return {
          result: async () => ({
            stopReason: "stop",
            content: [{ type: "text", text: "[]" }],
          }),
        };
      },
    },
    { entries, branch },
  );
  await fire("session_start", sid);
  entries.push(usageEntry(111, 22));
  const result = await fire("agent_end", sid);
  expect(result.rejections).toEqual([]);
  expect(receiptLines(sid)).toHaveLength(1);
  await waitFor(() =>
    readEvidenceLog().some(
      (row) =>
        row.ev === "auto_capture_finish" &&
        row.trigger === "turn" &&
        row.reason === "completed",
    ),
  );
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ provider: "fixture", id: "scripted" });
  await fire("session_shutdown", sid);
});

test("a capture pass that fails mid-generation still records the turn's usage receipt", async () => {
  const sid = "pass-throws";
  const entries: Entry[] = [];
  const branch: Entry[] = [
    { type: "message", message: { role: "user", content: LONG_USER_TEXT } },
  ];
  const fire = await installPi(
    {
      autoCapture: true,
      captureModel: "fixture/scripted",
      captureEveryNTurns: 1,
    },
    {
      find: (provider: string, id: string) =>
        provider === "fixture" && id === "scripted"
          ? { provider: "fixture", id: "scripted" }
          : undefined,
      streamSimple: () => ({
        result: async () => {
          throw new Error("provider down");
        },
      }),
    },
    { entries, branch },
  );
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await fire("session_start", sid);
    entries.push(usageEntry(111, 22));
    const result = await fire("agent_end", sid);
    expect(result.rejections).toEqual([]);
    expect(receiptLines(sid)).toHaveLength(1);
    // Wait for the finish receipt, not the refusal: the finally block records
    // auto_capture_finish only after the console.warn above, so a slow runner
    // can see the refusal row while the spy is still empty.
    await waitFor(() =>
      readEvidenceLog().some(
        (row) =>
          row.ev === "auto_capture_finish" && row.reason === "capture_threw",
      ),
    );
    const refused = ev(readEvidenceLog(), "auto_capture_refused").find(
      (row) => row.reason === "capture_threw",
    );
    expect(field(refused, "error")).toBe(
      "Capture completion failed (request_failed)",
    );
    expect(warnedText(warn.mock.calls)).toContain("hook failed (ignored)");
    expect(warnedText(warn.mock.calls)).not.toContain("provider down");
  } finally {
    warn.mockRestore();
    await fire("session_shutdown", sid);
  }
});

test("a capture request that times out still records the turn's usage receipt", async () => {
  const sid = "pass-times-out";
  const entries: Entry[] = [];
  const branch: Entry[] = [
    { type: "message", message: { role: "user", content: LONG_USER_TEXT } },
  ];
  const pendingCapture = Promise.withResolvers<never>();
  const fire = await installPi(
    {
      autoCapture: true,
      captureModel: "fixture/scripted",
      captureEveryNTurns: 1,
      captureRequestTimeoutMs: 50,
    },
    {
      find: (provider: string, id: string) =>
        provider === "fixture" && id === "scripted"
          ? { provider: "fixture", id: "scripted" }
          : undefined,
      streamSimple: () => ({
        result: () => pendingCapture.promise,
      }),
    },
    { entries, branch },
  );
  await fire("session_start", sid);
  entries.push(usageEntry(111, 22));
  const result = await fire("agent_end", sid);
  expect(result.rejections).toEqual([]);
  expect(receiptLines(sid)).toHaveLength(1);
  await waitFor(() =>
    readEvidenceLog().some(
      (row) =>
        row.ev === "auto_capture_refused" && row.reason === "request_timeout",
    ),
  );
  await fire("session_shutdown", sid);
});
