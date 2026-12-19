// The turn-cadence trigger, pinned where it lives. configureAutoCapture owns
// the count: which receipts are new to the session's accounting (a
// re-emitted cumulative snapshot and a repeated message receipt are not), the
// cadence modulo, and the in-flight rule. The usage hook in events.ts owns
// the containment: a throw from the trigger cannot reach the host's event
// subscription, which opencode awaits inside its own loop.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetCaptureCursors } from "../../src/capture/policy.ts";
import { guarded } from "../../src/core/hooks.ts";
import { resetState, session } from "../../src/core/state.ts";
import { setRepoScope } from "../../src/identity/repokey.ts";
import { createSessionContext } from "../../src/identity/session-context.ts";
import { createInjectionEpochs } from "../../src/inject/epochs.ts";
import { PULL_SHIPPED } from "../../src/inject/pull.ts";
import type { Measured } from "../../src/status/payload.ts";
import type {
  CaptureTranscript,
  MemoryCaptureHost,
} from "../../src/host/capture.ts";
import type {
  LifecycleHandlers,
  MemoryLifecycleHost,
} from "../../src/host/lifecycle.ts";
import type { SessionUsage } from "../../src/host/observations.ts";
import { registerHooks } from "../../src/runtime/events.ts";
import {
  configureAutoCapture,
  resetCaptureCooldowns,
  resetTurnCadenceState,
} from "../../src/runtime/capture.ts";
import { ev, readEvidenceLog } from "../helpers/logfmt.ts";
import { removeStore } from "../helpers/remove-store.ts";

const FACT = "The nightly archive job keeps fourteen days of tarballs.";
const transcript: CaptureTranscript = [
  {
    role: "user",
    text: "We finished the archive change. Remember that the nightly archive job keeps fourteen days of tarballs. The batch importer respects the staging rate limit per key, which matters while wiring the importer tooling.",
  },
  {
    role: "assistant",
    text: "The archive policy has been verified and the importer will respect the staging limit.",
  },
];

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-turn-cadence-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  process.env.OPENCODE_COMMANDS_DIR = join(root, "commands");
  setRepoScope(null);
  resetState();
  resetCaptureCooldowns();
  resetTurnCadenceState(); // cadence state is module-level too, for the same reason as the cooldown
  resetCaptureCursors();
});

afterEach(() => {
  delete process.env.OPENCODE_MEMORY_DIR;
  delete process.env.OPENCODE_COMMANDS_DIR;
  // The store lock is a SQLite connection, and a connection is an open
  // file; Windows refuses to delete a directory that holds one (EBUSY).
  // removeStore closes this process's lock handles first and retries
  // while a handle drains - the same teardown the sibling capture tests
  // use.
  removeStore(root);
});

function cadenceFixture(cadence: unknown) {
  const dir = join(root, "project");
  mkdirSync(dir, { recursive: true });
  const identity = createSessionContext(
    {},
    { instanceDir: dir, liveRoot: dir },
  );
  const calls: Array<{ model: unknown; prompt: string }> = [];
  const host: MemoryCaptureHost = {
    subscribedEvents: ["turn-finished"],
    async *turnEndEvents() {},
    async readTranscript(sid) {
      expect(sid).toBe("writer");
      return transcript;
    },
    async generateText(input) {
      calls.push(input);
      return JSON.stringify([
        { type: "context", scope: "batch", content: FACT, status: "settled" },
      ]);
    },
    defaultModel: () => ({ providerID: "fixture", id: "capture" }),
  };
  session("writer").sawEngagement = true;
  const capture = configureAutoCapture(
    host,
    // undefined means the key is absent, which is what production sees
    // for an unconfigured user; the parse defaults that to on at 5.
    cadence === undefined ? {} : { captureEveryNTurns: cadence },
    { instanceDir: dir, gateContext: identity.gateContext, guarded },
  );
  return { capture, calls };
}

test("a duplicate cumulative snapshot does not advance the cadence", async () => {
  const f = cadenceFixture(2);
  try {
    // The shape pi re-emits: a session total marked cumulative, delivered
    // again at every lifecycle boundary with no new request behind it.
    const snapshot: SessionUsage = {
      sessionID: "writer",
      cumulative: true,
      input: 10,
      read: 1,
      write: 2,
      output: 5,
    };
    // The first finalized usage counts; at cadence 2 no pass yet.
    expect(await f.capture.onTurnCapture?.("writer", snapshot)).toBeUndefined();
    expect(f.calls).toHaveLength(0);
    // Re-emissions of the same total do not count.
    await f.capture.onTurnCapture?.("writer", snapshot);
    await f.capture.onTurnCapture?.("writer", snapshot);
    expect(f.calls).toHaveLength(0);
    // A total that grew is a new finalized request: the second count fires.
    await f.capture.onTurnCapture?.("writer", {
      ...snapshot,
      input: 12,
      output: 7,
    });
    expect(f.calls).toHaveLength(1);
  } finally {
    await f.capture.cleanup?.();
  }
});

describe("delayed cumulative receipts", () => {
  const first: SessionUsage = {
    sessionID: "writer",
    cumulative: true,
    input: 10,
    read: 1,
    write: 2,
    output: 5,
  };
  const second = { ...first, input: 12, output: 7 };

  for (const acrossRegistrations of [false, true]) {
    const source = acrossRegistrations
      ? "a second registration"
      : "the same registration";
    test(`replaying both totals through ${source} after completion costs no extra call`, async () => {
      const a = cadenceFixture(2);
      const b = acrossRegistrations ? cadenceFixture(2) : a;
      try {
        for (const f of [a, b]) {
          await f.capture.onTurnCapture?.("writer", { ...first });
          await f.capture.onTurnCapture?.("writer", { ...second });
          expect(a.calls).toHaveLength(1);
          if (b !== a) expect(b.calls).toHaveLength(0);
        }
      } finally {
        await a.capture.cleanup?.();
        if (b !== a) await b.capture.cleanup?.();
      }
    });
  }

  test("copies leave the next boundary intact and distinct corrections count", async () => {
    const f = cadenceFixture(4);
    const send = (usage: SessionUsage) =>
      f.capture.onTurnCapture?.("writer", usage);
    try {
      await send(first);
      await send(second);
      // The message-less fallback reports the same session total.
      await send({ ...first, cumulative: undefined });
      // A different breakdown with the same sum is the third receipt.
      await send({ ...second, input: 11, output: 8 });
      expect(f.calls).toHaveLength(0);
      // An unseen lower total is a correction, not a replay.
      await send({ ...first, input: 9 });
      expect(f.calls).toHaveLength(1);
    } finally {
      await f.capture.cleanup?.();
    }
  });

  test("a total first delivered mid-pass stays seen after later totals", async () => {
    const f = cadenceFixture(1);
    const send = (usage: SessionUsage) =>
      f.capture.onTurnCapture?.("writer", usage);
    try {
      const pass = send(first);
      const suppressed = send(second);
      await Promise.all([pass, suppressed]);
      expect(f.calls).toHaveLength(1);
      await send({ ...second, reasoning: 0 });
      expect(f.calls).toHaveLength(2);
      await send(second);
      expect(f.calls).toHaveLength(2);
    } finally {
      await f.capture.cleanup?.();
    }
  });
});

test("a message receipt counts once per messageID, not per streaming update", async () => {
  const f = cadenceFixture(2);
  try {
    const first: SessionUsage = {
      sessionID: "writer",
      messageID: "msg-1",
      input: 3,
      read: 0,
      write: 0,
      output: 1,
    };
    expect(await f.capture.onTurnCapture?.("writer", first)).toBeUndefined();
    expect(f.calls).toHaveLength(0);
    // The same message updated mid-stream overwrites its own receipt in
    // accounting; it is not a second request.
    await f.capture.onTurnCapture?.("writer", { ...first, output: 4 });
    expect(f.calls).toHaveLength(0);
    await f.capture.onTurnCapture?.("writer", {
      ...first,
      messageID: "msg-2",
      output: 2,
    });
    expect(f.calls).toHaveLength(1);
  } finally {
    await f.capture.cleanup?.();
  }
});

test("each session counts on its own", async () => {
  const f = cadenceFixture(2);
  try {
    const a: SessionUsage = {
      sessionID: "writer",
      cumulative: true,
      input: 1,
      read: 0,
      write: 0,
      output: 1,
    };
    const b: SessionUsage = { ...a, sessionID: "other" };
    await f.capture.onTurnCapture?.("writer", a);
    await f.capture.onTurnCapture?.("other", b);
    expect(f.calls).toHaveLength(0);
    await f.capture.onTurnCapture?.("writer", { ...a, input: 2 });
    expect(f.calls).toHaveLength(1);
  } finally {
    await f.capture.cleanup?.();
  }
});

test("a boolean, a word, or a fraction never turns the cadence on, and never falls back to the default", () => {
  // Number(true) is 1, the most aggressive cadence there is; a typo must
  // not buy it, and the failure must not be silent. Under default-on, an
  // explicit invalid value still goes off: a visible off like an explicit
  // 0, never a silent substitution of the default of 5.
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const bad = [true, false, "abc", "", 2.5, -1, null, {}, []];
    for (const value of bad) {
      const f = cadenceFixture(value);
      expect(f.capture.onTurnCapture).toBeUndefined();
    }
    const messages = warn.mock.calls.map(([message]) => String(message));
    expect(messages).toHaveLength(bad.length);
    for (const message of messages)
      expect(message).toInclude("captureEveryNTurns");
  } finally {
    warn.mockRestore();
  }
});

test("a positive integer or a numeric string turns the cadence on", () => {
  const a = cadenceFixture(3);
  expect(a.capture.onTurnCapture).toBeDefined();
  const b = cadenceFixture("3");
  expect(b.capture.onTurnCapture).toBeDefined();
});

test("an absent cadence defaults on at 5, the bench cadence", async () => {
  // The owner set the absent case to the benchmarked cadence; the
  // decision is recorded in the pull description, the contract is here.
  const f = cadenceFixture(undefined);
  try {
    expect(f.capture.onTurnCapture).toBeDefined();
    const snapshot = (input: number): SessionUsage => ({
      sessionID: "writer",
      cumulative: true,
      input,
      read: 0,
      write: 0,
      output: 1,
    });
    // The first four new receipts count; at the default cadence 5 no pass.
    for (let i = 1; i <= 4; i++)
      await f.capture.onTurnCapture?.("writer", snapshot(10 + i));
    expect(f.calls).toHaveLength(0);
    // The fifth fires.
    await f.capture.onTurnCapture?.("writer", snapshot(20));
    expect(f.calls).toHaveLength(1);
  } finally {
    await f.capture.cleanup?.();
  }
});

test("an explicit zero cadence stays off without a warning", () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  // The owner's note changes what absent means, not what an explicit 0
  // means: 0 stays the off switch.
  try {
    const f = cadenceFixture(0);
    expect(f.capture.onTurnCapture).toBeUndefined();
    expect(warn.mock.calls).toHaveLength(0);
  } finally {
    warn.mockRestore();
  }
});

test("a synchronous throw from the trigger cannot end usage accounting", async () => {
  // opencode awaits the usage hook inside its event subscription loop; a
  // throw that escapes ends identity and usage events for the life of the
  // process. The call site contains it, and accounting runs anyway.
  const measuredTurns = new Map<string, Measured>();
  let handlers: LifecycleHandlers | undefined;
  const host: MemoryLifecycleHost = {
    async register(captured) {
      handlers = captured;
      return { dispose: async () => {} };
    },
  };
  await registerHooks(host, {
    guarded,
    sessions: createInjectionEpochs({
      budget: 0,
      frontierBudget: 0,
      measuredTurns,
      forgetUsage: () => {},
      noteHits: async () => {},
    }),
    instanceDir: undefined,
    budget: 0,
    noteHits: async () => {},
    bindSessionIdentity: async () => {},
    bindSessionFromApi: async () => {},
    measuredTurns,
    flushStatus: async () => {},
    pullScope: PULL_SHIPPED,
    getCompactCapture: () => undefined,
    getTurnCapture: () => () => {
      throw new Error("the cadence trigger failed synchronously");
    },
  });
  await handlers!.usage({
    sessionID: "thrower",
    input: 4,
    read: 0,
    write: 0,
    output: 2,
  });
  expect(measuredTurns.has("thrower")).toBe(true);
});

// The host bus delivers each usage receipt to every live registration, and
// every registration runs setupMemory, which builds its own capture closure.
// Per-closure cadence state made two registrations strangers: one turn
// boundary reached two counters that were strangers, and paid for two
// identical model calls. The cadence state is module-level now, keyed by
// session; freshness is the single dedupe point for bus delivery.
describe("cadence state shared across registrations", () => {
  test("one turn boundary, two live registrations, exactly ONE model call", async () => {
    const a = cadenceFixture(2);
    const b = cadenceFixture(2);
    try {
      const receipts: SessionUsage[] = [
        {
          sessionID: "writer",
          messageID: "turn-1",
          input: 100,
          read: 10,
          write: 20,
          output: 30,
        },
        {
          sessionID: "writer",
          messageID: "turn-2",
          input: 110,
          read: 10,
          write: 20,
          output: 32,
        },
      ];
      // Delivery the way the host bus does: every live registration receives
      // every receipt. Each boundary is joined before the next is delivered,
      // so a pass the first receipt schedules has finished by the time the
      // second arrives - the double-count shape fires there, not under the
      // in-flight guard.
      for (const usage of receipts) {
        const work: Promise<unknown>[] = [];
        for (const f of [a, b]) {
          const p = f.capture.onTurnCapture?.("writer", usage);
          if (p) work.push(p);
        }
        await Promise.allSettled(work);
      }
      expect(a.calls.length + b.calls.length).toBe(1);
      const starts = ev(readEvidenceLog(), "auto_capture_start");
      expect(starts).toHaveLength(1);
    } finally {
      await a.capture.cleanup?.();
      await b.capture.cleanup?.();
    }
  });

  test("the reset clears the cadence state, so the same receipt counts again", async () => {
    // What a process restart does: freshness and count start from one again,
    // so a receipt delivered before the restart is fresh and first-count after
    // it. A counter outside the shared state survives the reset and fires the
    // modulo one receipt early.
    const a = cadenceFixture(2);
    const receipt: SessionUsage = {
      sessionID: "writer",
      messageID: "turn-1",
      input: 100,
      read: 10,
      write: 20,
      output: 30,
    };
    try {
      await a.capture.onTurnCapture?.("writer", receipt);
      expect(a.calls).toHaveLength(0);
      resetTurnCadenceState();
      await a.capture.onTurnCapture?.("writer", receipt);
      expect(a.calls).toHaveLength(0);
    } finally {
      await a.capture.cleanup?.();
    }
  });
});
