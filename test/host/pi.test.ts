import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { toolMetadata } from "../../src/adapters/pi/runtime.ts";
import { sessionUsage } from "../../src/adapters/pi/usage.ts";
import { memoryOptions } from "../../src/adapters/pi/config.ts";
import { withTempStore } from "../helpers/temp-store.ts";
import { piRuntimeDriver } from "../adapters/pi-runtime-driver.ts";
import { readEvidenceLog } from "../helpers/logfmt.ts";
import { createPiCapture } from "../../src/adapters/pi/capture.ts";
import { evidenceDir } from "../../src/core/config/paths.ts";
import { parseLine } from "../../src/core/logfmt/format.ts";
import { dateStr } from "../../src/core/time.ts";
import { captureHealth } from "../../src/status/metrics.ts";

/** The evidence lines exactly as written, which is what `captureHealth` reads. */
function rawEvidenceLines(): string[] {
  const file = join(evidenceDir(), `${dateStr()}.logfmt`);
  return existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter((l) => l.trim() !== "")
    : [];
}

const store = withTempStore({ prefix: "osi-pi-boundary-" });
test("Pi capture close does not acknowledge an active pass; queued drops are attributed", async () => {
  const capture = createPiCapture();
  const stop = new AbortController();
  const iterator = capture.host.turnEndEvents!(stop.signal)[
    Symbol.asyncIterator
  ]();
  const next = iterator.next();
  const binding = {
    messages: [{ role: "user", content: "Original project fact" }],
    model: { providerID: "fixture", id: "scripted" },
    generateText: async () => "[]",
  };
  const active = capture.publish("active", binding);
  await next;
  const queued = Array.from({ length: 64 }, (_, i) =>
    capture.publish(`queued-${i}`, binding),
  );
  await capture.publish("overflow", binding);
  let finished = false;
  const settling = capture.settle().then(() => {
    finished = true;
  });
  capture.close();
  await Promise.all(queued);
  expect(finished).toBe(false);
  expect(
    readEvidenceLog().some(
      (row) =>
        row.ev === "auto_capture_skipped" &&
        row.harness === "pi" &&
        row.reason === "queue_full",
    ),
  ).toBe(true);
  // The drop is only fixed if the human can see it: feed the line pi wrote,
  // exactly as written, through the reader the status report is built on, and
  // require it to keep the CODE. Nothing else in this suite proves pi's
  // field names are the ones that reader looks for.
  const piDrops = rawEvidenceLines().filter((line) => {
    const f = parseLine(line);
    return (
      f?.ev === "auto_capture_skipped" &&
      f.harness === "pi" &&
      f.reason === "queue_full"
    );
  });
  expect(piDrops.length).toBeGreaterThan(0);
  expect(captureHealth(piDrops).lastDropped?.reason).toBe("queue_full");
  expect(
    readEvidenceLog().filter(
      (row) =>
        row.ev === "auto_capture_skipped" &&
        row.harness === "pi" &&
        row.reason === "host_shutdown",
    ),
  ).toHaveLength(64);
  // Only the consumer, after finishing the pass, may acknowledge this item.
  await iterator.next();
  await Promise.all([active, settling]);
  expect(finished).toBe(true);
});

describe("Pi native normalization", () => {
  test("shell receipts require finite structured exits and exclude failed reads", () => {
    for (const toolName of ["bash", "powershell"])
      for (const exit of [0, 1, -1])
        expect(
          toolMetadata({ toolName, structuredContent: { exit_code: exit } }),
        ).toEqual({ exitCode: exit });
    for (const exit of ["1", null, NaN, Infinity])
      expect(
        toolMetadata({
          toolName: "bash",
          structuredContent: { exit_code: exit },
        }),
      ).toEqual({});
    expect(
      toolMetadata({ toolName: "read", structuredContent: { exit_code: 1 } }),
    ).toEqual({});
  });

  test("Pi reasoning receipts survive empty aborted assistants and retain partial errors", () => {
    const entries = [
      {
        type: "message",
        message: {
          role: "assistant",
          stopReason: "stop",
          usage: {
            input: 11,
            cacheRead: 3,
            cacheWrite: 2,
            output: 7,
            reasoning: 2,
          },
        },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          stopReason: "aborted",
          usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
        },
      },
    ];
    const ctx = {
      sessionManager: {
        getSessionId: () => "pi-session",
        getEntries: () => entries,
      },
    };
    expect(sessionUsage(ctx, "generation", "reasoning")).toMatchObject({
      accountingID: "pi-session",
      input: 11,
      output: 5,
      reasoning: 2,
    });
    entries.push({
      type: "message",
      message: {
        role: "assistant",
        stopReason: "aborted",
        usage: { input: 5, cacheRead: 0, cacheWrite: 0, output: 1 },
      },
    });
    expect(sessionUsage(ctx, "generation", "reasoning")).toMatchObject({
      input: 16,
      output: 8,
      reasoning: undefined,
    });
  });

  test("configuration belongs to Pi rather than oh-my-pi", async () => {
    await Bun.write(
      `${store.memoryDir}/pi.json`,
      JSON.stringify({ autoCapture: false, injectBudget: 33 }),
    );
    await Bun.write(
      `${store.memoryDir}/oh-my-pi.json`,
      JSON.stringify({ injectBudget: 99 }),
    );
    expect(
      memoryOptions({}, { name: "pi", configEnv: "OSI_TEST_PI_CONFIG" }),
    ).toEqual({ autoCapture: false, injectBudget: 33 });
    expect(
      memoryOptions(
        { injectBudget: 44 },
        { name: "pi", configEnv: "OSI_TEST_PI_CONFIG" },
      ).injectBudget,
    ).toBe(44);
  });

  test("a cadence option is validated like the boolean options", async () => {
    const file = `${store.memoryDir}/pi.json`;
    await Bun.write(file, JSON.stringify({ captureEveryNTurns: true }));
    expect(() =>
      memoryOptions({}, { name: "pi", configEnv: "OSI_TEST_PI_CONFIG" }),
    ).toThrow("captureEveryNTurns must be a non-negative integer");
    await Bun.write(file, JSON.stringify({ captureEveryNTurns: "abc" }));
    expect(() =>
      memoryOptions({}, { name: "pi", configEnv: "OSI_TEST_PI_CONFIG" }),
    ).toThrow("captureEveryNTurns must be a non-negative integer");
    await Bun.write(file, JSON.stringify({ captureEveryNTurns: -1 }));
    expect(() =>
      memoryOptions({}, { name: "pi", configEnv: "OSI_TEST_PI_CONFIG" }),
    ).toThrow("captureEveryNTurns must be a non-negative integer");
    await Bun.write(file, JSON.stringify({ captureEveryNTurns: 5 }));
    expect(
      memoryOptions({}, { name: "pi", configEnv: "OSI_TEST_PI_CONFIG" })
        .captureEveryNTurns,
    ).toBe(5);
    // 0 is the documented off switch (docs/reference/options.md): it passes
    // the config layer untouched, in number and string form, and the shared
    // parse (src/runtime/capture.ts) is what turns the trigger off with it.
    await Bun.write(file, JSON.stringify({ captureEveryNTurns: 0 }));
    expect(
      memoryOptions({}, { name: "pi", configEnv: "OSI_TEST_PI_CONFIG" })
        .captureEveryNTurns,
    ).toBe(0);
    await Bun.write(file, JSON.stringify({ captureEveryNTurns: "0" }));
    expect(
      memoryOptions({}, { name: "pi", configEnv: "OSI_TEST_PI_CONFIG" })
        .captureEveryNTurns,
    ).toBe("0");
    // Absent stays absent at the config layer: the shared parse
    // (src/runtime/capture.ts) defaults it on at 5, so every adapter
    // gets the same default.
    await Bun.write(file, JSON.stringify({}));
    expect(
      memoryOptions({}, { name: "pi", configEnv: "OSI_TEST_PI_CONFIG" })
        .captureEveryNTurns,
    ).toBeUndefined();
    // Leave the file as the configuration test above left it.
    await Bun.write(
      file,
      JSON.stringify({ autoCapture: false, injectBudget: 33 }),
    );
  });

  test("native find participates in the shared search evidence contract", async () => {
    const d = await piRuntimeDriver({
      directory: store.root,
      options: { autoCapture: false },
    });
    try {
      await d.emit("afterTool", {
        sessionID: "finder",
        callID: "find-1",
        tool: "find",
        args: { pattern: "*.ts" },
        text: "src/archive.ts",
        metadata: {},
        appendResult: () => true,
      });
      expect(readEvidenceLog().some((row) => row.tool === "glob")).toBe(true);
    } finally {
      await d.close();
    }
  });
});

describe("Pi capture cadence", () => {
  const captureEveryNTurns = 5;

  test("replayed cumulative usage cannot start a capture", async () => {
    const d = await piRuntimeDriver({
      directory: store.root,
      options: { autoCapture: true, captureEveryNTurns },
    });
    try {
      for (let i = 0; i < captureEveryNTurns; i++) {
        await d.emit("usage", {
          sessionID: "cadence-replay",
          input: 20,
          read: 0,
          write: 0,
          output: 10,
        });
      }
    } finally {
      await d.close();
    }
    expect(readEvidenceLog().filter((row) => row.trigger === "turn")).toEqual(
      [],
    );
  });

  test("the fifth completed request captures with Pi's bound transcript", async () => {
    const d = await piRuntimeDriver({
      directory: store.root,
      options: { autoCapture: true, captureEveryNTurns },
    });
    const sid = "cadence-bound";
    d.transcripts.set(sid, [
      {
        role: "user",
        text: "Remember that the nightly archive job keeps fourteen days of tarballs. We finished reviewing the archive and importer configuration, checked the deployment procedure, and confirmed that this operational constraint should be retained for future maintenance sessions.",
      },
    ]);
    try {
      for (let completed = 1; completed <= captureEveryNTurns; completed++) {
        d.setCompletedRequests(sid, completed);
        await d.turnEnd(sid);
        if (completed < captureEveryNTurns) {
          expect(readEvidenceLog().some((row) => row.trigger === "turn")).toBe(
            false,
          );
        }
      }
    } finally {
      await d.close();
    }

    const finished = readEvidenceLog().filter(
      (row) => row.ev === "auto_capture_finish",
    );
    expect(
      finished.some(
        (row) => row.trigger === "idle" && row.reason === "completed",
      ),
    ).toBe(true);
    expect(
      finished.filter((row) => row.trigger === "turn").map((row) => row.reason),
    ).toEqual(["completed"]);
  });
});
