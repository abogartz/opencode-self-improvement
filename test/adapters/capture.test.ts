import { expect, test } from "bun:test";
import { createOpenCodeCapture } from "../../src/adapters/opencode/capture.ts";
import { decodeTranscript } from "../../src/adapters/opencode/transcript.ts";
import type { PluginCtx } from "../../src/adapters/opencode/context.ts";
import {
  flattenTranscript,
  userTurnText,
} from "../../src/runtime/transcript.ts";
import { lagSince } from "../../src/capture/lag.ts";
import {
  deltaMessages,
  prefixFingerprint,
  transcriptReplaced,
} from "../../src/capture/policy.ts";

test("capture capabilities are explicit and host calls retain their receivers", async () => {
  const missing = createOpenCodeCapture({});
  expect(missing.turnEndEvents).toBeUndefined();
  expect(missing.readTranscript).toBeUndefined();
  expect(missing.generateText).toBeUndefined();
  expect(await missing.defaultModel?.()).toBeNull();
  const ctx: PluginCtx = {
    // The pinned route: an explicit captureModel rides generate.text.
    options: { captureModel: "p/m" },
    session: {
      async hook() {},
      async context(input) {
        expect(this).toBe(ctx.session!);
        expect(input).toEqual({ sessionID: "s" });
        return [{ type: "user", text: "visible" }];
      },
    },
    generate: {
      async text(input, options) {
        expect(this).toBe(ctx.generate!);
        expect(input).toEqual({
          model: { providerID: "p", id: "m" },
          prompt: "mine",
        });
        expect(options?.signal).toBeInstanceOf(AbortSignal);
        return { text: "answer" };
      },
    },
    model: {
      default: {
        get() {
          expect(this).toBe(ctx.model!.default!);
          return { providerID: "p", modelID: "m" };
        },
      },
    },
  };
  const host = createOpenCodeCapture(ctx);
  expect(await host.readTranscript!("s")).toEqual([
    { role: "user", text: "visible" },
  ]);
  const input = {
    sessionID: "s",
    model: { providerID: "p", id: "m" },
    prompt: "mine",
    signal: new AbortController().signal,
  };
  expect(await host.generateText!(input)).toBe("answer");
  expect(await host.defaultModel!()).toEqual(input.model);
  ctx.generate!.text = async () => "plain";
  expect(await host.generateText!(input)).toBe("plain");
  ctx.generate!.text = async () => ({});
  expect(await host.generateText!(input)).toBe("");
  const legacyDefault = ctx.model!.default!;
  if (typeof legacyDefault === "function")
    throw new Error("Expected legacy fixture");
  legacyDefault.get = () => ({ providerID: "", modelID: "m" });
  expect(await host.defaultModel!()).toBeNull();
  ctx.session!.context = async () => [
    { role: "assistant", content: "replacement" },
  ];
  expect(await host.readTranscript!("s")).toEqual([
    { role: "assistant", text: "replacement" },
  ]);
});

test("the current SDK default-model API is awaited with the instance location", async () => {
  const pending = Promise.withResolvers<{
    data: { providerID: string; modelID: string } | null;
  }>();
  const ctx: PluginCtx = {
    location: { directory: "/workspace/a" },
    model: {
      async default(input) {
        expect(this).toBe(ctx.model!);
        expect(input).toEqual({ location: { directory: "/workspace/a" } });
        return pending.promise;
      },
    },
  };
  const host = createOpenCodeCapture(ctx);
  const model = host.defaultModel!("session");
  pending.resolve({ data: { providerID: "provider", modelID: "model" } });
  expect(await model).toEqual({ providerID: "provider", id: "model" });
  ctx.model!.default = async () => ({ data: null });
  expect(await host.defaultModel!()).toBeNull();
});

test("generation offers cancellation to a supporting host and refuses an already aborted request", async () => {
  const controller = new AbortController();
  const entered = Promise.withResolvers<void>();
  let calls = 0;
  const host = createOpenCodeCapture({
    options: { captureModel: "p/m" },
    generate: {
      text(_input, options) {
        calls++;
        expect(options?.signal).toBe(controller.signal);
        return new Promise((_, reject) => {
          options!.signal!.addEventListener(
            "abort",
            () => reject(options!.signal!.reason),
            { once: true },
          );
          entered.resolve();
        });
      },
    },
  });
  const input = {
    sessionID: "s",
    model: { providerID: "p", id: "m" },
    prompt: "isolated",
    signal: controller.signal,
  };
  const pending = host.generateText!(input).catch((error) => error);
  await entered.promise;
  const reason = new Error("request cancelled");
  controller.abort(reason);
  expect(await pending).toBe(reason);
  await expect(host.generateText!(input)).rejects.toBe(reason);
  expect(calls).toBe(1);
});

// When only the global lock is configured the route is fixed at setup.
// Per-model settings can select a different route on every pass.
const LOCK_OPTIONS = {
  generateOverrides: { options: { temperature: 0, reasoning_effort: "none" } },
};

test("the lock arm rides session.generate with the session's receiver and no model on the wire", async () => {
  const ctx: PluginCtx = {
    options: LOCK_OPTIONS,
    session: {
      async hook() {},
      // Present on purpose: the bounded arm would ignore it entirely.
      async generate(input, options) {
        expect(this).toBe(ctx.session!);
        expect(input).toEqual({ sessionID: "s", prompt: "mine" });
        expect(options?.signal).toBeInstanceOf(AbortSignal);
        return { text: "answer" };
      },
    },
    generate: {
      async text() {
        throw new Error("the lock arm must not run");
      },
    },
  };
  const host = createOpenCodeCapture(ctx);
  expect(host.capabilityLabels?.generateText).toBe("session.generate");
  const input = {
    sessionID: "s",
    // Evidence-only on this arm: it must never reach the wire call.
    model: { providerID: "p", id: "m" },
    prompt: "mine",
    signal: new AbortController().signal,
  };
  expect(await host.generateText!(input)).toBe("answer");
  ctx.session!.generate = async () => "plain";
  expect(await host.generateText!(input)).toBe("plain");
  ctx.session!.generate = async () => ({});
  expect(await host.generateText!(input)).toBe("");
});

test("unset without a lock rides the bounded generate.text with the resolved model and never calls session.generate", async () => {
  // The route regression pin: the default install sends the bounded
  // extraction request — not the session's agent pipeline — with the
  // model the runtime resolved, exactly the base route.
  const ctx: PluginCtx = {
    session: {
      async hook() {},
      async generate() {
        throw new Error("the bounded arm must not ride session.generate");
      },
    },
    generate: {
      async text(input) {
        expect(input.model).toEqual({ providerID: "p", id: "m" });
        expect(input.prompt).toBe("mine");
        return "[]";
      },
    },
  };
  const host = createOpenCodeCapture(ctx);
  expect(host.capabilityLabels?.generateText).toBe("generate.text");
  const input = {
    sessionID: "s",
    model: { providerID: "p", id: "m" },
    prompt: "mine",
    signal: new AbortController().signal,
  };
  expect(await host.generateText!(input)).toBe("[]");
});

test("only a nonempty exact match opts that pass into session context, and pins stay bounded", async () => {
  const ctx: PluginCtx = {
    options: {
      captureOptions: {
        "p/vendor/m": { top_p: 0.4 },
        "p/empty": {},
      },
    },
    session: {
      async hook() {},
      async generate() {
        return { text: "session" };
      },
    },
    generate: {
      async text({ model }) {
        return model.id;
      },
    },
  };
  const host = createOpenCodeCapture(ctx);
  const input = {
    sessionID: "s",
    prompt: "extract",
    signal: new AbortController().signal,
    model: { providerID: "p", id: "vendor/m" },
  };
  expect(await host.generateText!(input)).toBe("session");
  const switched = { model: { providerID: "p", id: "new" } };
  for (const row of [switched, { data: switched }]) {
    const changed = createOpenCodeCapture({
      ...ctx,
      session: {
        ...ctx.session!,
        async get() {
          return row;
        },
      },
    });
    expect(await changed.generateText!(input)).toBe("vendor/m");
  }
  for (const model of [
    { providerID: "q", id: "vendor/m" },
    { providerID: "p", id: "m" },
    { providerID: "p", id: "empty" },
  ]) {
    expect(await host.generateText!({ ...input, model })).toBe(model.id);
  }
  const pinned = createOpenCodeCapture({
    ...ctx,
    options: { ...ctx.options, ...LOCK_OPTIONS, captureModel: "p/vendor/m" },
  });
  expect(await pinned.generateText!(input)).toBe("vendor/m");
});

test("a malformed knob takes the bounded arm, not session.generate", async () => {
  // A knob that cannot lock must not buy the session pipeline's context:
  // the runtime has already warned and left the rewrite off, and the route
  // stays on the bounded generate.text arm.
  const ctx: PluginCtx = {
    options: { generateOverrides: "nope" },
    session: {
      async hook() {},
      async generate() {
        throw new Error("the malformed arm must not ride session.generate");
      },
    },
    generate: {
      async text() {
        return "[]";
      },
    },
  };
  const host = createOpenCodeCapture(ctx);
  expect(host.capabilityLabels?.generateText).toBe("generate.text");
  const input = {
    sessionID: "s",
    model: { providerID: "p", id: "m" },
    prompt: "mine",
    signal: new AbortController().signal,
  };
  expect(await host.generateText!(input)).toBe("[]");
});

test("an options object with no lock fields takes the bounded arm, not session.generate", async () => {
  // A degenerate knob (zero fields to merge) costs nothing: it parses as
  // malformed, so the route stays on the bounded generate.text arm instead
  // of paying the session pipeline's context for a lock that locks nothing.
  const ctx: PluginCtx = {
    options: { generateOverrides: { options: {} } },
    session: {
      async hook() {},
      async generate() {
        throw new Error("the degenerate knob must not ride session.generate");
      },
    },
    generate: {
      async text() {
        return "[]";
      },
    },
  };
  const host = createOpenCodeCapture(ctx);
  expect(host.capabilityLabels?.generateText).toBe("generate.text");
  const input = {
    sessionID: "s",
    model: { providerID: "p", id: "m" },
    prompt: "mine",
    signal: new AbortController().signal,
  };
  expect(await host.generateText!(input)).toBe("[]");
});

test("each arm's generation is defined exactly when its own host function exists", async () => {
  // Bounded arm (unset, no knob), no generate.text: fails closed even
  // though session.generate is present — the arm the knob chose is the one
  // that must exist.
  const boundedMissing = createOpenCodeCapture({
    session: {
      async hook() {},
      async generate() {
        return "[]";
      },
    },
  });
  expect(boundedMissing.generateText).toBeUndefined();
  expect(boundedMissing.capabilityLabels?.generateText).toBe("generate.text");
  // Lock arm, no session.generate: generate.text alone fails closed.
  const lockMissing = createOpenCodeCapture({
    options: LOCK_OPTIONS,
    generate: {
      async text() {
        return "[]";
      },
    },
  });
  expect(lockMissing.generateText).toBeUndefined();
  expect(lockMissing.capabilityLabels?.generateText).toBe("session.generate");
  // Pinned arm, no generate.text: session.generate alone fails closed.
  const pinnedMissing = createOpenCodeCapture({
    options: { captureModel: "p/m" },
    session: {
      async hook() {},
      async generate() {
        return "[]";
      },
    },
  });
  expect(pinnedMissing.generateText).toBeUndefined();
  expect(pinnedMissing.capabilityLabels?.generateText).toBe("generate.text");
  // All present: the knob still chooses the arm.
  const lockedAll = createOpenCodeCapture({
    options: LOCK_OPTIONS,
    session: {
      async hook() {},
      async generate() {
        return "[]";
      },
    },
    generate: {
      async text() {
        return "[]";
      },
    },
  });
  expect(lockedAll.capabilityLabels?.generateText).toBe("session.generate");
  // Unset without a lock: bounded, even with session.generate present.
  const boundedAll = createOpenCodeCapture({
    session: {
      async hook() {},
      async generate() {
        return "[]";
      },
    },
    generate: {
      async text() {
        return "[]";
      },
    },
  });
  expect(boundedAll.capabilityLabels?.generateText).toBe("generate.text");
});

test("the lock arm refuses an already aborted request without calling the host", async () => {
  // The pinned SDK is proven to drop in-flight generate.text cancellation
  // (sdk-cancellation.test.ts); the same is assumed here, so this pins the
  // cooperative ENTRY check, not in-flight cancellation.
  const controller = new AbortController();
  let calls = 0;
  const host = createOpenCodeCapture({
    options: LOCK_OPTIONS,
    session: {
      async hook() {},
      async generate() {
        calls++;
        return "[]";
      },
    },
  });
  const input = {
    sessionID: "s",
    model: { providerID: "p", id: "m" },
    prompt: "isolated",
    signal: controller.signal,
  };
  controller.abort(new Error("request cancelled"));
  await expect(host.generateText!(input)).rejects.toThrow();
  expect(calls).toBe(0);
});

test("capture event decoding filters triggers, preserves missing identity, and stops queued events on abort", async () => {
  const controller = new AbortController();
  let closed = false;
  const ctx: PluginCtx = {
    event: {
      async *subscribe(options) {
        expect(this).toBe(ctx.event!);
        expect(options?.signal).toBe(controller.signal);
        try {
          yield {
            type: "session.execution.failed",
            data: { sessionID: "ignored" },
          };
          yield {
            type: "session.execution.succeeded",
            data: { sessionID: "a" },
          };
          yield {
            type: "session.execution.interrupted",
            properties: { sessionID: "b" },
          };
          yield { type: "session.execution.succeeded" };
          controller.abort();
          yield {
            type: "session.execution.succeeded",
            data: { sessionID: "late" },
          };
        } finally {
          closed = true;
        }
      },
    },
  };
  const seen = [];
  for await (const event of createOpenCodeCapture(ctx).turnEndEvents!(
    controller.signal,
  ))
    seen.push(event);
  expect(seen).toEqual([
    { sessionID: "a" },
    { sessionID: "b" },
    { sessionID: undefined },
  ]);
  expect(closed).toBe(true);
});

test("transcript decoding preserves cursor slots and timestamps without copying private or non-conversation text", () => {
  const raw = [
    {
      type: "user",
      text: "remember the archive policy",
      time: { created: 100 },
    },
    null,
    {
      type: "assistant",
      content: [{ type: "THINKING", text: "private" }],
      text: "private",
      time: { completed: 200 },
    },
    { type: "idle", text: "not conversation", time: { updated: 300 } },
    {
      role: "assistant",
      content: "quoted user: never change the policy",
      createdAt: new Date(400).toISOString(),
    },
  ];
  const transcript = decodeTranscript(raw)!;
  expect(transcript).toEqual([
    { role: "user", text: "remember the archive policy", timestamp: 100 },
    { text: "" },
    { role: "assistant", text: "", timestamp: 200 },
    { text: "", timestamp: 300 },
    {
      role: "assistant",
      text: "quoted user: never change the policy",
      timestamp: 400,
    },
  ]);
  expect(lagSince(transcript, 1000)).toBe(600);
  expect(flattenTranscript(deltaMessages(transcript, 4))).toBe(
    "assistant: quoted user: never change the policy",
  );
  expect(userTurnText(transcript)).toBe("remember the archive policy");
  const cursor = { msgs: 4, fp: prefixFingerprint(transcript, 4) };
  expect(transcriptReplaced(transcript, cursor)).toBe(false);
  raw[0]!.text = "new policy";
  expect(transcriptReplaced(decodeTranscript(raw), cursor)).toBe(true);
  expect(transcript[0]!.text).toBe("remember the archive policy");
  expect(decodeTranscript("unavailable")).toBeUndefined();
});
