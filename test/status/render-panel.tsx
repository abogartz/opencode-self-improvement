// Run in a child so the Solid transform and the host mock never affect other suites.
import { mock } from "bun:test";
import { strict as assert } from "node:assert";
import { testRender } from "@opentui/solid";
import type { KeymapLayer } from "@opencode/plugin/tui/context";

let keys: () => KeymapLayer = () => assert.fail("missing panel keymap");
let focused = true;
const actions: string[] = [];
function press(key: string) {
  const layer = keys();
  assert.equal(layer.enabled, true);
  const command = layer.commands?.find((c) => c.bind === key);
  assert(command, key);
  command.run();
}

mock.module("@opencode/plugin/tui", () => ({
  Plugin: { define: (plugin: unknown) => plugin },
  usePlugin: () => ({
    theme: { text: { base: "#ffffff" } },
    keymap: {
      layer: (factory: () => KeymapLayer) => {
        keys = factory;
      },
    },
  }),
}));
const { MemoryPanel } = await import(
  "../../src/adapters/opencode/tui/panel.tsx"
);
const panel = await testRender(
  () => (
    <MemoryPanel
      panel={{
        name: "self-improvement.memory",
        sessionID: "ses_x",
        width: 65,
        presentation: "panel",
        get focused() {
          return focused;
        },
        focus() {},
        close() {
          actions.push("close");
        },
        toggleFullscreen() {
          actions.push("fullscreen");
        },
      }}
      refresh={async (sid) => {
        actions.push(`refresh ${sid}`);
      }}
      blocked={[]}
      status={{
        apiVersion: "0.1.0",
        at: "2026-10-20T12:00:00.000Z",
        sessionID: "ses_x",
        reason: "first",
        recomputes: 1,
        block: `start ${"verylong".repeat(17)}LASTWORD`,
        blockChars: 150,
        budget: 1200,
        store: { active: 3, superseded: 1, open: 1, scopes: 2, malformed: 0 },
        stats: {
          requests: 14,
          abstained: 3,
          cumChars: 11400,
          epochRequests: 11,
          invalidations: 1,
          storeMoves: 1,
          lastInvalidation: null,
        },
        measured: {
          at: "2026-10-20T11:58:00.000Z",
          input: 300,
          read: 41200,
          write: 1400,
        },
      }}
    />
  ),
  { width: 65, height: 30 },
);
try {
  // The host docks the report in half of a 130-column window.
  for (const [width, height] of [
    [65, 40],
    [130, 40],
    [60, 28],
  ]) {
    panel.resize(width, height);
    await panel.flush();
    for (let i = 0; i < 4; i++) press("pageup");
    await panel.flush();
    const top = panel.captureCharFrame();
    if (width === 65) {
      assert(!top.includes("3 active"));
      press("pagedown");
      await panel.flush();
      assert.match(panel.captureCharFrame(), /3 active/);
      press("pageup");
      await panel.flush();
    }
    assert.match(top, /MEMORY — as of/);
    const frames = [top];
    for (let i = 0; i < 60 && !frames.at(-1)?.includes("3 active"); i++) {
      press("down");
      await panel.renderOnce();
      frames.push(panel.captureCharFrame());
    }
    for (const text of [
      "▍ CONTEXT",
      "▍ CACHE",
      "▍ CONTEXT WINDOW",
      "▍ INJECTED BLOCK",
      "LASTWORD",
      "▍ MEMORY ATTRIBUTION",
      "▍ RECENT BLOCKED WRITES",
      "▍ STORE",
      "3 active",
    ]) {
      assert(
        frames.some((frame) => frame.includes(text)),
        `Missing ${text} at ${width}x${height}`,
      );
    }
    assert(
      frames.every((frame) =>
        frame.includes("r refresh · f fullscreen · esc close"),
      ),
    );
  }
  focused = false;
  assert.equal(keys().enabled, false);
  focused = true;
  press("r");
  press("f");
  press("escape");
  assert.deepEqual(actions, ["refresh ses_x", "fullscreen", "close"]);
} finally {
  panel.renderer.destroy();
}
process.stdout.write("panel assertions complete\n");
