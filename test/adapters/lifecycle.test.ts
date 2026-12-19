import { expect, spyOn, test } from "bun:test";
import { createOpenCodeMemoryHost } from "../../src/adapters/opencode/memory-host.ts";
import { createOpenCodeLifecycle } from "../../src/adapters/opencode/lifecycle.ts";
import { mergeSampling } from "../../src/adapters/opencode/capture-options.ts";
import type { LifecycleHandlers } from "../../src/host/lifecycle.ts";
import type { PluginCtx } from "../../src/adapters/opencode/context.ts";

function fixture(options?: Record<string, unknown>) {
  const hooks = new Map<string, (event: any) => Promise<void> | void>();
  const disposed: string[] = [];
  const ctx: PluginCtx = {
    ...(options ? { options } : {}),
    tool: {
      async transform() {},
      async hook(name, cb) {
        hooks.set(name, cb);
        return {
          dispose() {
            disposed.push(name);
          },
        };
      },
    },
    session: {
      async hook(name, cb) {
        hooks.set(name, cb);
        return {
          dispose() {
            disposed.push(name);
          },
        };
      },
    },
  };
  return { ctx, hooks, disposed };
}

function handlers(
  overrides: Partial<LifecycleHandlers> = {},
): LifecycleHandlers {
  return {
    async beforeTool() {},
    async afterTool() {},
    async context() {},
    async prompt() {},
    async compact() {},
    identity() {},
    async usage() {},
    error(error) {
      throw error;
    },
    ...overrides,
  };
}

test("context is normalized before awaits and append targets its own system parts", async () => {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  const seen: string[] = [];
  const registration = await createOpenCodeLifecycle(f.ctx).register(
    handlers({
      async context(event) {
        await gate.promise;
        seen.push(event.sessionID!);
        event.appendSystem?.(`memory for ${event.sessionID}`);
        expect(event.observedResults).toEqual([
          { callID: "c", tool: "read", text: "visible" },
        ]);
      },
    }),
  );
  const system: unknown[] = [];
  const raw = {
    sessionID: "a",
    system,
    messages: [
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            id: "c",
            name: "read",
            result: { type: "text", value: "visible" },
          },
        ],
      },
    ],
  };
  const pending = f.hooks.get("context")!(raw);
  raw.sessionID = "b";
  raw.system = [];
  gate.resolve();
  await pending;
  expect(seen).toEqual(["a"]);
  expect(system).toEqual([{ type: "text", text: "memory for a" }]);
  expect(raw.system).toEqual([]);
  await registration.dispose();
});

test("missing APIs register safely and missing delivery surfaces stay explicit", async () => {
  await (await createOpenCodeLifecycle({}).register(handlers())).dispose();
  const f = fixture();
  const registration = await createOpenCodeLifecycle(f.ctx).register(
    handlers({
      async context(event) {
        expect(event.appendSystem).toBeUndefined();
      },
      async afterTool(event) {
        expect(event.appendResult("tail")).toBe(false);
      },
    }),
  );
  await f.hooks.get("context")!({ sessionID: "s" });
  await f.hooks.get("execute.after")!({ sessionID: "s", result: "plain" });
  await registration.dispose();
});

test("cleanup stops late hooks, is idempotent, and attempts every disposer", async () => {
  const f = fixture();
  let prompts = 0;
  const registration = await createOpenCodeLifecycle(f.ctx).register(
    handlers({
      async prompt() {
        prompts++;
      },
    }),
  );
  await f.hooks.get("prompt")!({ sessionID: "s", prompt: { text: "hello" } });
  const cleanup = registration.dispose();
  await f.hooks.get("prompt")!({ sessionID: "s", prompt: { text: "late" } });
  await cleanup;
  await registration.dispose();
  expect(prompts).toBe(1);
  expect(f.disposed).toEqual([
    "compaction",
    "prompt",
    "context",
    "execute.after",
    "execute.before",
  ]);
});

test("an already-started context handler retains its delivery surface during cleanup", async () => {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  const registration = await createOpenCodeLifecycle(f.ctx).register(
    handlers({
      async context(event) {
        await gate.promise;
        event.appendSystem?.("delivered");
      },
    }),
  );
  const system: unknown[] = [];
  const pending = f.hooks.get("context")!({ sessionID: "s", system });
  await registration.dispose();
  gate.resolve();
  await pending;
  expect(system).toEqual([{ type: "text", text: "delivered" }]);
});

test("failed registration rolls back prior hooks, even when a disposer rejects", async () => {
  const f = fixture();
  const errors: unknown[] = [];
  const registrationError = new Error("registration failed");
  const disposalError = new Error("disposal failed");
  f.ctx.session!.hook = async () => {
    throw registrationError;
  };
  f.ctx.tool!.hook = async (name, cb) => {
    f.hooks.set(name, cb);
    return {
      dispose() {
        f.disposed.push(name);
        if (name === "execute.after") throw disposalError;
      },
    };
  };
  let called = false;
  await expect(
    createOpenCodeLifecycle(f.ctx).register(
      handlers({
        async beforeTool() {
          called = true;
        },
        error: (error) => {
          errors.push(error);
        },
      }),
    ),
  ).rejects.toBe(registrationError);
  await f.hooks.get("execute.before")!({});
  expect(called).toBe(false);
  expect(f.disposed).toEqual(["execute.after", "execute.before"]);
  expect(errors).toEqual([disposalError]);
});

test("queued observations after disposal are ignored and the subscription receives cancellation", async () => {
  const next = Promise.withResolvers<IteratorResult<unknown>>();
  const closed = Promise.withResolvers<void>();
  let signal: AbortSignal | undefined;
  let called = false;
  const registration = await createOpenCodeLifecycle({
    event: {
      subscribe(options) {
        signal = options?.signal;
        return {
          [Symbol.asyncIterator]() {
            return {
              next: () => next.promise,
              async return() {
                closed.resolve();
                return { done: true, value: undefined };
              },
            };
          },
        };
      },
    },
  }).register(
    handlers({
      identity() {
        called = true;
      },
    }),
  );
  await registration.dispose();
  expect(signal?.aborted).toBe(true);
  next.resolve({
    done: false,
    value: {
      type: "session.created",
      data: { sessionID: "late", location: { directory: "/wrong" } },
    },
  });
  await closed.promise;
  expect(called).toBe(false);
});

test("hooks register before observations and usage handlers retain stream order", async () => {
  const f = fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const seen: string[] = [];
  f.ctx.event = {
    async *subscribe() {
      expect([...f.hooks.keys()]).toEqual([
        "execute.before",
        "execute.after",
        "context",
        "prompt",
        "compaction",
      ]);
      yield {
        type: "session.moved",
        data: { sessionID: "s", location: { directory: "/new" } },
      };
      yield {
        type: "session.usage.updated",
        data: { sessionID: "s", tokens: { input: 2 } },
      };
      yield {
        type: "session.usage.updated",
        data: { sessionID: "s", tokens: { input: 3 } },
      };
    },
  };
  const registration = await createOpenCodeLifecycle(f.ctx).register(
    handlers({
      identity(event) {
        seen.push(`identity:${event.directory}`);
      },
      async usage(event) {
        seen.push(`usage:${event.input}`);
        expect(event.cumulative).toBe(true);
        if (event.input === 2) {
          entered.resolve();
          await release.promise;
        } else finished.resolve();
      },
    }),
  );
  try {
    await entered.promise;
    expect(seen).toEqual(["identity:/new", "usage:2"]);
  } finally {
    release.resolve();
  }
  await finished.promise;
  expect(seen).toEqual(["identity:/new", "usage:2", "usage:3"]);
  await registration.dispose();
});

test("compaction snapshots normalized public transcript before asynchronous handlers", async () => {
  const f = fixture();
  const resumed = Promise.withResolvers<void>();
  const raw = {
    sessionID: "s",
    messages: [
      { type: "user", text: "remember this" },
      { type: "assistant", content: [{ type: "reasoning", text: "private" }] },
    ],
  };
  const registration = await createOpenCodeLifecycle(f.ctx).register(
    handlers({
      async compact(event) {
        await resumed.promise;
        expect(event.transcript).toEqual([
          { role: "user", text: "remember this" },
          { role: "assistant", text: "" },
        ]);
      },
    }),
  );
  try {
    const pending = f.hooks.get("compaction")!(raw);
    raw.messages[0]!.text = "changed while waiting";
    resumed.resolve();
    await pending;
  } finally {
    await registration.dispose();
  }
});

// ---- the generateOverrides sampling rewrite ---------------------------
// The knob is optional by construction, so its registration is best-effort
// and its merge is scoped to kind="generate" and nothing else. The event
// shape is pinned here, not by the SDK: the installed @opencode/plugin is
// type-only in this tree, so these fakes are what the mechanism is held to.
// The real host presents a Fetch Request — .body a one-shot ReadableStream
// read only through clone().json(), replaced by a rebuilt Request — so the
// fake mirrors exactly that contract.

const LOCK = {
  generateOverrides: { options: { temperature: 0, reasoning_effort: "none" } },
};

const URL = "https://host.test/v1/chat/completions";

function fakeRequest(
  payload: unknown,
  opts: { body?: unknown; jsonRejects?: boolean } = {},
) {
  return {
    url: URL,
    method: "POST",
    headers: { "content-type": "application/json" },
    // A truthy stand-in for the one-shot stream: the mechanism must never
    // read this property, only clone().json().
    body: opts.body === undefined ? "one-shot-stream" : opts.body,
    clone() {
      return {
        json: () =>
          opts.jsonRejects
            ? Promise.reject(new Error("Unexpected end of JSON input"))
            : Promise.resolve(payload),
      };
    },
  };
}

test("the http.request rewrite hook registers only with the knob, and disposes with the rest", async () => {
  const off = fixture();
  const offRegistration = await createOpenCodeLifecycle(off.ctx).register(
    handlers(),
  );
  expect(off.hooks.has("http.request")).toBe(false);
  await offRegistration.dispose();

  const on = fixture(LOCK);
  const onRegistration = await createOpenCodeLifecycle(on.ctx).register(
    handlers(),
  );
  expect(on.hooks.has("http.request")).toBe(true);
  await onRegistration.dispose();
  expect(on.disposed).toContain("http.request");
});

test("per-model fields use the host ref, preserve siblings and yield to the global lock", async () => {
  const f = fixture({
    ...LOCK,
    captureOptions: {
      "router/vendor/m": {
        temperature: 0.9,
        reasoning_effort: "high",
        custom: { key: false },
      },
      "google/m": {
        "generationConfig.thinkingConfig.thinkingBudget": 0,
        "generationConfig.temperature": 0.8,
      },
    },
  });
  const registration = await createOpenCodeLifecycle(f.ctx).register(
    handlers(),
  );
  const hook = f.hooks.get("http.request")!;
  async function send(providerID: string, id: string) {
    const event = {
      kind: "generate",
      model: { providerID, id },
      request: new Request(URL, {
        method: "POST",
        body: JSON.stringify({
          model: "wire-alias",
          ...(providerID === "google"
            ? {
                contents: [],
                generationConfig: {
                  topP: 0.5,
                  thinkingConfig: {
                    thinkingBudget: 512,
                    includeThoughts: true,
                  },
                },
              }
            : {}),
        }),
      }),
    };
    await hook(event);
    return event.request.json();
  }
  const [router, google, miss] = await Promise.all([
    send("router", "vendor/m"),
    send("google", "m"),
    send("router", "m"),
  ]);
  expect(router).toMatchObject({
    model: "wire-alias",
    temperature: 0,
    reasoning_effort: "none",
    custom: { key: false },
  });
  expect(google).toEqual({
    model: "wire-alias",
    contents: [],
    generationConfig: {
      temperature: 0,
      topP: 0.5,
      thinkingConfig: { thinkingBudget: 0, includeThoughts: true },
    },
  });
  expect(miss.custom).toBeUndefined();
  expect(miss.temperature).toBe(0);
  expect(miss.generationConfig).toBeUndefined();
  await registration.dispose();
});

test("locked provider requests use the existing dialect and protect signed bytes", async () => {
  const f = fixture({
    ...LOCK,
    captureOptions: {
      "p/g": { "generationConfig.thinkingConfig.thinkingBudget": 0 },
      "p/r": { reasoning: { effort: "high" } },
    },
  });
  const registration = await createOpenCodeLifecycle(f.ctx).register(
    handlers(),
  );
  const hook = f.hooks.get("http.request")!;
  async function send(
    id: string,
    body: unknown,
    authorization = "Bearer test",
  ) {
    const request = new Request(URL, {
      method: "POST",
      headers: { authorization },
      body: JSON.stringify(body),
    });
    const event = { kind: "generate", model: { providerID: "p", id }, request };
    await hook(event);
    return event.request;
  }
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    for (let i = 0; i < 2; i++) {
      const signed = await send(
        "g",
        { prompt: "original" },
        "AWS4-HMAC-SHA256 Credential=private",
      );
      expect(await signed.json()).toEqual({ prompt: "original" });
    }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
    const gemini = await send("g", {
      contents: [],
      generationConfig: { temperature: 0.7 },
    });
    expect(await gemini.json()).toEqual({
      contents: [],
      generationConfig: {
        temperature: 0,
        thinkingConfig: { thinkingBudget: 0 },
      },
    });
    const response = await send("r", {
      input: [],
      reasoning: { summary: "auto" },
    });
    expect(await response.json()).toEqual({
      input: [],
      reasoning: { summary: "auto", effort: "none" },
      temperature: 0,
    });
    expect(
      await (
        await send("g", {
          contents: [],
          generationConfig: { thinkingConfig: { thinkingLevel: "LOW" } },
        })
      ).json(),
    ).toEqual({
      contents: [],
      generationConfig: {
        temperature: 0,
        thinkingConfig: { thinkingLevel: "LOW" },
      },
    });
    expect(
      await (
        await send("other", { messages: [], enable_thinking: true })
      ).json(),
    ).toEqual({
      messages: [],
      temperature: 0,
      enable_thinking: false,
    });
    expect(
      await (
        await send("other", {
          messages: [],
          thinking: { type: "enabled", budget_tokens: 512 },
        })
      ).json(),
    ).toEqual({
      messages: [],
      temperature: 0,
      thinking: { type: "disabled" },
    });
  } finally {
    warn.mockRestore();
    await registration.dispose();
  }
});

test("provider settings preserve siblings without mixing exclusive controls", () => {
  const lock = { reasoning_effort: "low" };
  expect(
    mergeSampling(
      { reasoning: { effort: "high", exclude: true } },
      { reasoning: { max_tokens: 100 } },
    ),
  ).toEqual({ reasoning: { max_tokens: 100, exclude: true } });
  expect(
    mergeSampling(
      { reasoning: { max_tokens: 100, enabled: true } },
      undefined,
      lock,
    ),
  ).toEqual({ reasoning: { enabled: true, effort: "low" } });
  for (const body of [
    { enable_thinking: true },
    { thinking: { type: "enabled" } },
  ])
    expect(mergeSampling(body, undefined, lock)).toEqual({ ...body, ...lock });
  const anthropic = { thinking: { type: "disabled" } };
  expect(mergeSampling(anthropic, undefined, lock, true)).toEqual(anthropic);
  const gemini = {
    generationConfig: {
      thinkingConfig: { thinkingBudget: 512, includeThoughts: true },
    },
  };
  expect(
    mergeSampling(gemini, {
      "generationConfig.thinkingConfig.thinkingLevel": "LOW",
    }),
  ).toEqual({
    generationConfig: {
      thinkingConfig: { thinkingLevel: "LOW", includeThoughts: true },
    },
  });
});

test("malformed options warn once, leaving valid entries scoped to matching generate requests", async () => {
  const f = fixture({
    captureOptions: {
      bare: { temperature: 0 },
      "p/invalid": [],
      "p/empty": {},
      "p/m": {
        "other.path": 1,
        "generationConfig.thinkingConfig.__proto__.bad": true,
        messages: [],
        instructions: "replace",
        previous_response_id: "other",
        models: ["other"],
        tool_config: {},
        system_instruction: "replace",
        functions: [],
        cachedContent: "replace",
        generation_config: {},
        model: "other",
        top_p: 0.3,
        "generationConfig.thinkingConfig.thinkingBudget": 0,
      },
    },
  });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const registration = await createOpenCodeLifecycle(f.ctx).register(
      handlers(),
    );
    const hook = f.hooks.get("http.request")!;
    const model = { providerID: "p", id: "m" };
    const request = new Request(URL, {
      method: "POST",
      body: JSON.stringify({ model: "m", messages: ["original"] }),
    });
    for (const props of [
      { kind: "primary", model },
      { kind: "title", model },
      { kind: "compaction", model },
      { kind: "generate" },
      { kind: "generate", model: { ...model, id: "empty" } },
    ]) {
      const event = { ...props, request };
      await hook(event);
      expect(event.request).toBe(request);
    }
    const event = { kind: "generate", model, request };
    await hook(event);
    expect(await event.request.json()).toEqual({
      model: "m",
      messages: ["original"],
      top_p: 0.3,
      generationConfig: { thinkingConfig: { thinkingBudget: 0 } },
    });
    expect(
      warn.mock.calls.filter(([msg]) => String(msg).includes("captureOptions")),
    ).toHaveLength(1);
    await registration.dispose();
  } finally {
    warn.mockRestore();
  }
});

test("the rewrite swaps generate requests for a rebuilt Request carrying the lock", async () => {
  const f = fixture(LOCK);
  const registration = await createOpenCodeLifecycle(f.ctx).register(
    handlers(),
  );
  const hook = f.hooks.get("http.request")!;

  // The merge lands on the REPLACED request: the event's .request becomes a
  // rebuilt Request whose body carries the lock, and untouched fields ride
  // along. The original event request is never read or mutated in place.
  const original = fakeRequest({
    temperature: 0.7,
    reasoning_effort: "high",
    model: "x",
  });
  const event: { kind: string; request: unknown } = {
    kind: "generate",
    request: original,
  };
  await hook(event);
  expect(event.request).not.toBe(original);
  expect(event.request).toBeInstanceOf(Request);
  const rebuilt = event.request as Request;
  expect(rebuilt.url).toBe(URL);
  expect(rebuilt.method).toBe("POST");
  expect(await rebuilt.json()).toEqual({
    temperature: 0,
    reasoning_effort: "none",
    model: "x",
  });

  // Every other kind keeps its request object by identity: the discriminator
  // the e2e wire log has to prove before merge.
  for (const kind of ["message", "primary", "title", "compaction", undefined]) {
    const request = fakeRequest({ temperature: 0.7, reasoning_effort: "high" });
    const other: { kind: string | undefined; request: unknown } = {
      kind,
      request,
    };
    await hook(other);
    expect(other.request).toBe(request);
  }

  // Bodies the mechanism cannot merge into leave the request untouched,
  // never guessed at: clone().json() rejecting (not JSON), a non-object
  // payload, no body, no request at all.
  const rejects = fakeRequest(null, { jsonRejects: true });
  const rejEvent: { kind: string; request: unknown } = {
    kind: "generate",
    request: rejects,
  };
  await hook(rejEvent);
  expect(rejEvent.request).toBe(rejects);
  for (const payload of [[1, 2], "plain", null]) {
    const request = fakeRequest(payload);
    const bad: { kind: string; request: unknown } = {
      kind: "generate",
      request,
    };
    await hook(bad);
    expect(bad.request).toBe(request);
  }
  const bodyless = fakeRequest({ temperature: 0.7 }, { body: null });
  const noBody: { kind: string; request: unknown } = {
    kind: "generate",
    request: bodyless,
  };
  await hook(noBody);
  expect(noBody.request).toBe(bodyless);
  await hook({ kind: "generate" });

  await registration.dispose();
});

test("the rewrite merges only the fields the mechanism writes", async () => {
  const f = fixture({ generateOverrides: { options: { temperature: 0.25 } } });
  const registration = await createOpenCodeLifecycle(f.ctx).register(
    handlers(),
  );
  const hook = f.hooks.get("http.request")!;
  const event: { kind: string; request: unknown } = {
    kind: "generate",
    request: fakeRequest({ temperature: 0.7, reasoning_effort: "high" }),
  };
  await hook(event);
  expect(await (event.request as Request).json()).toEqual({
    temperature: 0.25,
    reasoning_effort: "high",
  });
  await registration.dispose();
});

test("a boolean reasoning key in options is ignored, never emitted", async () => {
  // The host's protocol lowering drops anything that is not a typed
  // generation setting, and the thinking knob that survives is the string
  // `reasoning_effort`. A boolean `reasoning` is not it: it must not ride
  // the wire under a name the host would silently drop. (A knob carrying
  // ONLY that stray key has no lock field at all and takes the degenerate
  // malformed path above; this pins the stray-key case next to a real one.)
  const f = fixture({
    generateOverrides: { options: { reasoning: false, temperature: 0 } },
  });
  const registration = await createOpenCodeLifecycle(f.ctx).register(
    handlers(),
  );
  const hook = f.hooks.get("http.request")!;
  const event: { kind: string; request: unknown } = {
    kind: "generate",
    request: fakeRequest({ temperature: 0.7 }),
  };
  await hook(event);
  expect(await (event.request as Request).json()).toEqual({
    temperature: 0,
  });
  await registration.dispose();
});

// The adapter's job for a non-lock knob is silence and no hook: the
// warn-once-at-setup lives in core's configureAutoCapture now (pinned in
// test/host/capture.test.ts), and the route/hook both read the same core
// parse, so a malformed knob cannot register a rewrite here.
test("a non-object generateOverrides registers no rewrite hook", async () => {
  const f = fixture({ generateOverrides: "nope" });
  const registration = await createOpenCodeLifecycle(f.ctx).register(
    handlers(),
  );
  expect(f.hooks.has("http.request")).toBe(false);
  await registration.dispose();
});

test("generateOverrides without an options object registers no rewrite hook", async () => {
  // The lock lives under `options`; a knob object that does not carry it
  // cannot merge anything, so it must not register a hook that does nothing.
  const f = fixture({ generateOverrides: { temperature: 0 } });
  const registration = await createOpenCodeLifecycle(f.ctx).register(
    handlers(),
  );
  expect(f.hooks.has("http.request")).toBe(false);
  await registration.dispose();
});

test("an options object with no lock fields registers no rewrite hook", async () => {
  // An empty options object merges nothing, so the degenerate knob takes
  // the same no-hook path as an unreadable one.
  const f = fixture({ generateOverrides: { options: {} } });
  const registration = await createOpenCodeLifecycle(f.ctx).register(
    handlers(),
  );
  expect(f.hooks.has("http.request")).toBe(false);
  await registration.dispose();
});

test("a failing http.request registration warns and keeps plugin setup alive", async () => {
  // The knob is optional by construction: a host that does not know the
  // hook name must not take setup down for everyone who set it.
  const f = fixture(LOCK);
  const realHook = f.ctx.session!.hook.bind(f.ctx.session);
  f.ctx.session!.hook = async (name, cb) => {
    if (name === "http.request") throw new Error("unknown hook name");
    return realHook(name, cb);
  };
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const registration = await createOpenCodeLifecycle(f.ctx).register(
      handlers(),
    );
    expect(f.hooks.has("context")).toBe(true);
    expect(f.hooks.has("http.request")).toBe(false);
    expect(
      warn.mock.calls.filter(([message]) =>
        String(message).includes("generate sampling rewrite is off"),
      ),
    ).toHaveLength(1);
    await registration.dispose();
  } finally {
    warn.mockRestore();
  }
});

test("a failed wire hook leaves a matching per-model capture bounded", async () => {
  const { ctx } = fixture({ captureOptions: { "p/m": { top_p: 0.3 } } });
  ctx.session = {
    async hook(name) {
      if (name === "http.request") throw new Error("unknown hook");
    },
    async generate() {
      return "session";
    },
  };
  ctx.generate = {
    async text() {
      return "bounded";
    },
  };
  const host = createOpenCodeMemoryHost(ctx);
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const registration = await host.lifecycle.register(handlers());
    expect(
      await host.capture.generateText!({
        sessionID: "s",
        model: { providerID: "p", id: "m" },
        prompt: "mine",
        signal: new AbortController().signal,
      }),
    ).toBe("bounded");
    expect(warn).toHaveBeenCalledTimes(1);
    await registration.dispose();
  } finally {
    warn.mockRestore();
  }
});

test("a disposed rewrite hook ignores late generate requests", async () => {
  const f = fixture(LOCK);
  const registration = await createOpenCodeLifecycle(f.ctx).register(
    handlers(),
  );
  const hook = f.hooks.get("http.request")!;
  await registration.dispose();
  // The abort entry check: after disposal the hook is inert even for a
  // generate request it could otherwise rewrite.
  const request = fakeRequest({ temperature: 0.7 });
  const event: { kind: string; request: unknown } = {
    kind: "generate",
    request,
  };
  await hook(event);
  expect(event.request).toBe(request);
});
