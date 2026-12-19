// Provider refusals of an inherited capture model, pinned where they live:
// configureAutoCapture owns the classification at the catch site and the
// suppression state keyed by (session, resolved model ref). The case bank
// below is append-only — a row is ADDED when a new shape is found, and an
// expected verdict is never edited to match new behavior. Every row whose
// verdict discards future attempts names a same-shape control, so a
// suppression predicate that killed the relation would fail the control,
// not pass silently.
//
// The free-usage-limit shape is the error the ticket quotes verbatim; the
// 429-quota, rate-limit, auth and model shapes are constructed from the
// vocabulary the ticket names; the transcript-error shape pins that a
// preparation failure is never a provider refusal; the opaque shape pins the
// fail-closed rule: an unclassifiable error stays in capture_threw and never
// suspends.
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetCaptureCursors } from "../../src/capture/policy.ts";
import {
  recordSessionModel,
  resetSessionModels,
} from "../../src/capture/session-model.ts";
import { guarded } from "../../src/core/hooks.ts";
import { evidenceDir } from "../../src/core/config/paths.ts";
import { formatLine, parseLine } from "../../src/core/logfmt/format.ts";
import { resetState, session } from "../../src/core/state.ts";
import { dateStr } from "../../src/core/time.ts";
import type { MemoryCaptureHost } from "../../src/host/capture.ts";
import { setRepoScope } from "../../src/identity/repokey.ts";
import { createSessionContext } from "../../src/identity/session-context.ts";
import {
  configureAutoCapture,
  resetCaptureCooldowns,
  resetCaptureRefusals,
  resetTurnCadenceState,
} from "../../src/runtime/capture.ts";
import { captureHealth } from "../../src/status/metrics.ts";
import { captureLines } from "../../src/status/report.ts";
import { loadAll } from "../../src/store/files/load.ts";
import { isActive } from "../../src/store/model/predicates.ts";
import { removeStore } from "../helpers/remove-store.ts";

const QUOTA =
  "429 quota exhausted: free-tier model has no remaining background-call quota";
const RATE_LIMIT = "429 Too Many Requests: rate limit reached, retry later";
const OPAQUE = "socket closed unexpectedly while reading the response";
const FREE_USAGE_LIMIT =
  "Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode.ai/go";
const TRANSCRIPT_AUTH = "Authentication failed while reading the transcript";

const FREE_TIER = { providerID: "free-tier", id: "glm-free" };

const FACT = "The nightly archive job keeps fourteen days of tarballs.";
const transcript = [
  {
    role: "user" as const,
    text: `We finished the archive change. Remember that ${FACT} The batch importer respects the staging rate limit per key, which matters while wiring the importer tooling into the nightly job.`,
  },
  {
    role: "assistant" as const,
    text: "The archive policy has been verified and the importer will respect the staging limit.",
  },
];

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-provider-refusal-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  process.env.OPENCODE_COMMANDS_DIR = join(root, "commands");
  setRepoScope(null);
  resetState();
  resetCaptureCooldowns();
  resetCaptureRefusals();
  resetTurnCadenceState();
  resetCaptureCursors();
  resetSessionModels();
});

afterEach(() => {
  setSystemTime();
  delete process.env.OPENCODE_MEMORY_DIR;
  delete process.env.OPENCODE_COMMANDS_DIR;
  removeStore(root);
});

interface Fixture {
  calls: Array<{ model: { providerID: string; id: string } }>;
  drive: (sid: string, turns: number) => Promise<void>;
  compact: (sid: string) => Promise<void> | undefined;
  cleanup: () => Promise<void> | void;
}

function fixture(
  options: Record<string, unknown>,
  generate: () => Promise<string>,
  // A preparation-phase reader override: the transcript-error row fails the
  // host's readTranscript once, before any provider call.
  read?: () => Promise<typeof transcript>,
  guard = guarded,
): Fixture {
  const dir = join(root, "project");
  mkdirSync(dir, { recursive: true });
  const identity = createSessionContext(
    {},
    { instanceDir: dir, liveRoot: dir },
  );
  const calls: Array<{ model: { providerID: string; id: string } }> = [];
  const host: MemoryCaptureHost = {
    subscribedEvents: ["turn-finished"],
    // eslint-disable-next-line require-yield
    async *turnEndEvents(): AsyncGenerator<never> {},
    async readTranscript() {
      return read ? await read() : transcript;
    },
    async generateText(input) {
      calls.push({ model: input.model });
      return generate();
    },
  };
  const capture = configureAutoCapture(host, options, {
    instanceDir: dir,
    gateContext: identity.gateContext,
    guarded: guard,
  });
  // Message ids count across drive() calls: a repeated id is not fresh to
  // the session's accounting and would not schedule a pass.
  let receipts = 0;
  return {
    calls,
    compact: (sid) => capture.onCompactCapture?.(sid, transcript),
    drive: async (sid, turns) => {
      // Engagement grounds settled writes at the gate; the session under
      // test must carry it, not a fixture name.
      session(sid).sawEngagement = true;
      for (let i = 0; i < turns; i++) {
        receipts++;
        await capture.onTurnCapture?.(sid, {
          sessionID: sid,
          messageID: `msg-${receipts}`,
          input: 3,
          read: 0,
          write: 0,
          output: 1,
        });
      }
    },
    cleanup: () => capture.cleanup?.(),
  };
}

function rawEvidenceLines(): string[] {
  const file = join(evidenceDir(), `${dateStr()}.logfmt`);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean);
}

function evidenceFields(): Array<Record<string, unknown>> {
  return rawEvidenceLines()
    .map((line) => parseLine(line))
    .filter((f): f is Record<string, unknown> => f !== null);
}

function refusalReasons(): string[] {
  return evidenceFields()
    .filter((f) => f.ev === "auto_capture_refused")
    .map((f) => String(f.reason));
}

function statusLines(): string[] {
  // The real plugin setup writes this heartbeat; the direct fixture does
  // not, and without it the status surface renders "unknown — no
  // plugin_load heartbeat" instead of the line a user actually reads.
  const file = join(evidenceDir(), `${dateStr()}.logfmt`);
  mkdirSync(evidenceDir(), { recursive: true });
  appendFileSync(
    file,
    formatLine({
      ts: new Date().toISOString(),
      ev: "plugin_load",
      capture: "on",
      version: "fixture",
    }) + "\n",
  );
  return captureLines(captureHealth(rawEvidenceLines()));
}

// ---- The case bank. Append-only: rows are added, verdicts never edited. ----
// `escapes` marks a row whose verdict discards future attempts; every one
// names a `control` row of the same shape that proves the relation moved
// rather than died.
function refusalPair(
  id: string,
  reason: "auth_failed" | "model_unavailable",
  message: string,
  nearMiss: string,
) {
  const control = `${id}-control`;
  return [
    { id, message, reason, escapes: true, control },
    { id: control, message: nearMiss, reason: "capture_threw", escapes: false },
  ] as const;
}

// Keep each classifier alternative isolated so a second keyword cannot
// hide a missing match. The controls differ only in the decisive wording.
const PROVIDER_CASES = [
  ...refusalPair(
    "unauthorized",
    "auth_failed",
    "401 Unauthorized",
    "401 Request rejected",
  ),
  ...refusalPair(
    "forbidden",
    "auth_failed",
    "403 Forbidden",
    "403 Request rejected",
  ),
  ...refusalPair(
    "invalid-api-key",
    "auth_failed",
    "400 Invalid API key",
    "400 Invalid API version",
  ),
  ...refusalPair(
    "invalid-key",
    "auth_failed",
    "400 Invalid key",
    "400 Invalid parameter",
  ),
  ...refusalPair(
    "authentication",
    "auth_failed",
    "Authentication failed",
    "Validation failed",
  ),
  ...refusalPair(
    "missing-model",
    "model_unavailable",
    "404 Model 'atlas' not found",
    "404 Template 'atlas' not found",
  ),
  ...refusalPair(
    "not-available",
    "model_unavailable",
    "Model 'atlas' not available",
    "Model 'atlas' not ready",
  ),
  ...refusalPair(
    "unavailable",
    "model_unavailable",
    "Model 'atlas' unavailable",
    "Service 'atlas' unavailable",
  ),
  ...refusalPair(
    "disabled",
    "model_unavailable",
    "Model 'atlas' disabled",
    "Caching for 'atlas' disabled",
  ),
];

const CASE_BANK = [
  { id: "ticket-shape-quota", escapes: true, control: "healthy-control" },
  { id: "healthy-control", escapes: false },
  {
    id: "pinned-refusal-control",
    escapes: true,
    control: "healthy-control",
  },
  {
    id: "transient-rate-limit",
    escapes: true,
    control: "unclassifiable-error",
  },
  { id: "unclassifiable-error", escapes: false },
  { id: "resume-on-ref-change", escapes: true, control: "healthy-control" },
  {
    id: "new-session-same-model",
    escapes: true,
    control: "unclassifiable-error",
  },
  {
    id: "verbatim-free-usage-limit",
    escapes: true,
    control: "healthy-control",
  },
  { id: "transcript-prep-error", escapes: false },
  ...PROVIDER_CASES,
] as const;

test("the case bank can say both things", () => {
  // A bank of only suppression rows passes on a predicate that suspends
  // everything; one of only continuing rows passes on one that suspends
  // nothing. Both verdicts must be present, and every escaping row must
  // name a control that exists and does not itself discard attempts.
  const ids = new Set(CASE_BANK.map((c) => c.id));
  expect(ids.size).toBe(CASE_BANK.length);
  expect(CASE_BANK.some((c) => c.escapes)).toBe(true);
  expect(CASE_BANK.some((c) => !c.escapes)).toBe(true);
  for (const c of CASE_BANK) {
    if (!c.escapes) continue;
    const control = CASE_BANK.find((x) => x.id === c.control);
    expect(
      control,
      `${c.id} discards future attempts but names no control`,
    ).toBeDefined();
    expect(
      control && !control.escapes,
      `${c.id}'s control ${c.control} must itself keep attempting, or the pair proves nothing`,
    ).toBe(true);
  }
});

// Row: ticket-shape-quota. The inherited free-tier model refuses every
// call. Expected: exactly one attempt, one refusal of the new kind, zero
// further attempts, and a status line a user can read — not "on, last
// outcome capture_threw".
test("a quota refusal is recorded under its own reason and suspends the session", async () => {
  const f = fixture({ captureEveryNTurns: 1 }, async () => {
    throw new Error(QUOTA);
  });
  try {
    recordSessionModel("ses-refusal-quota", FREE_TIER);
    await f.drive("ses-refusal-quota", 5);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.model).toEqual(FREE_TIER);
    expect(refusalReasons()).toEqual(["quota_exhausted"]);
    const starts = evidenceFields().filter(
      (x) => x.ev === "auto_capture_start",
    );
    expect(starts).toHaveLength(1);
    const lines = statusLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("capture is off for this session");
    expect(lines[0]).toContain("quota_exhausted");
    expect(lines[0]).not.toContain("capture_threw");
  } finally {
    await f.cleanup();
  }
});

// Row: healthy-control. The same fixture with a healthy model: the row is
// promoted and the pass completes, exactly as today. This is the control
// the suppression rows are paired with — capture still works when the
// model serves.
test("a healthy capture model still promotes rows and completes", async () => {
  const f = fixture(
    { captureEveryNTurns: 1, captureModel: "fake/model" },
    async () =>
      JSON.stringify([
        {
          type: "context",
          scope: "staging",
          content:
            "The staging API rate limit is 120 requests per minute per key as of October 2026.",
          status: "settled",
        },
      ]),
  );
  try {
    await f.drive("ses-refusal-healthy", 1);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.model).toEqual({ providerID: "fake", id: "model" });
    const rows = (await loadAll()).filter(isActive);
    expect(rows).toHaveLength(1);
    expect(refusalReasons()).toEqual([]);
    const lines = statusLines();
    expect(lines.join("\n")).toContain(
      "last outcome completed, 1 rows, 0 refused",
    );
  } finally {
    await f.cleanup();
  }
});

// Row: pinned-refusal-control. An explicitly pinned model that refuses: the
// pin is kept (never replaced by a fallback), and the refusal is
// classified, not collapsed into capture_threw.
test("a pinned model that refuses keeps its pin and is classified", async () => {
  const f = fixture(
    { captureEveryNTurns: 1, captureModel: "fake/model" },
    async () => {
      throw new Error(QUOTA);
    },
  );
  try {
    await f.drive("ses-refusal-pinned", 3);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.model).toEqual({ providerID: "fake", id: "model" });
    expect(refusalReasons()).toEqual(["quota_exhausted"]);
    expect(statusLines()[0]).toContain("capture is off for this session");
  } finally {
    await f.cleanup();
  }
});

// Row: transient-rate-limit. A rate limit is the transient class: the first
// refusal backs off for the window, and after the window the same model is
// retried — the condition clears on the clock, so it never suspends.
test("a rate-limit refusal backs off, then retries the same model", async () => {
  const started = Date.now();
  const f = fixture({ captureEveryNTurns: 1 }, async () => {
    throw new Error(RATE_LIMIT);
  });
  try {
    recordSessionModel("ses-refusal-rate", FREE_TIER);
    await f.drive("ses-refusal-rate", 1);
    expect(f.calls).toHaveLength(1);
    expect(refusalReasons()).toEqual(["rate_limited"]);
    // Inside the backoff window: the attempt is suppressed, not spent.
    await f.drive("ses-refusal-rate", 1);
    expect(f.calls).toHaveLength(1);
    // After the window: the retry is owed, with no model change at all.
    setSystemTime(new Date(started + 6 * 60_000));
    await f.drive("ses-refusal-rate", 1);
    expect(f.calls).toHaveLength(2);
    expect(refusalReasons()).toEqual(["rate_limited", "rate_limited"]);
  } finally {
    setSystemTime();
    await f.cleanup();
  }
});

// Row: unclassifiable-error. An error that matches no pattern stays in the
// capture_threw bucket and never suspends: every turn still attempts. The
// fail-closed rule — a wrong "permanent" verdict is the silent loss this
// vocabulary exists to name.
test("an unclassifiable error stays in capture_threw and never suspends", async () => {
  const f = fixture({ captureEveryNTurns: 1 }, async () => {
    throw new Error(OPAQUE);
  });
  try {
    recordSessionModel("ses-refusal-opaque", FREE_TIER);
    await f.drive("ses-refusal-opaque", 3);
    expect(f.calls).toHaveLength(3);
    expect(refusalReasons()).toEqual([
      "capture_threw",
      "capture_threw",
      "capture_threw",
    ]);
    expect(statusLines().join("\n")).toContain("last outcome capture_threw");
  } finally {
    await f.cleanup();
  }
});

// Row: resume-on-ref-change. The session moves to a different model: the
// attempts resume, because the condition was keyed to the old ref. The
// new model's own refusal is recorded under its own reason too.
test("a model switch resumes attempts for the session", async () => {
  const f = fixture({ captureEveryNTurns: 1 }, async () => {
    throw new Error(QUOTA);
  });
  try {
    recordSessionModel("ses-refusal-switch", FREE_TIER);
    await f.drive("ses-refusal-switch", 3);
    expect(f.calls).toHaveLength(1);
    expect(refusalReasons()).toEqual(["quota_exhausted"]);
    recordSessionModel("ses-refusal-switch", { providerID: "paid", id: "pro" });
    await f.drive("ses-refusal-switch", 2);
    expect(f.calls).toHaveLength(2);
    expect(f.calls[1]?.model).toEqual({ providerID: "paid", id: "pro" });
    expect(refusalReasons()).toEqual(["quota_exhausted", "quota_exhausted"]);
  } finally {
    await f.cleanup();
  }
});

// Row: new-session-same-model. A NEW session on the same dead model does
// not inherit the first session's verdict: it attempts once, and if the
// model refuses it, it earns its own refusal and its own suspension.
test("a new session on the same dead model attempts once, then suspends itself", async () => {
  const f = fixture({ captureEveryNTurns: 1 }, async () => {
    throw new Error(QUOTA);
  });
  try {
    recordSessionModel("ses-refusal-a", FREE_TIER);
    await f.drive("ses-refusal-a", 2);
    expect(f.calls).toHaveLength(1);
    recordSessionModel("ses-refusal-b", FREE_TIER);
    await f.drive("ses-refusal-b", 2);
    // One attempt for ses-a, one for ses-b: the verdict did not transfer,
    // and ses-b's own second turn is suppressed by ses-b's own refusal.
    expect(f.calls).toHaveLength(2);
    expect(refusalReasons()).toEqual(["quota_exhausted", "quota_exhausted"]);
  } finally {
    await f.cleanup();
  }
});

// Row: verbatim-free-usage-limit. The ticket's own observed error, carried
// verbatim: a free-tier usage limit whose message carries no quota, 429,
// auth or model vocabulary. Expected: the same verdict as the synthesized
// quota row — classified quota_exhausted, one attempt, the suspension
// rendered — earned by the message the provider actually sent.
test("the verbatim free-usage-limit error is classified and suspends", async () => {
  const f = fixture({ captureEveryNTurns: 1 }, async () => {
    throw new Error(FREE_USAGE_LIMIT);
  });
  try {
    recordSessionModel("ses-refusal-verbatim", FREE_TIER);
    await f.drive("ses-refusal-verbatim", 5);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.model).toEqual(FREE_TIER);
    expect(refusalReasons()).toEqual(["quota_exhausted"]);
    const lines = statusLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("capture is off for this session");
    expect(lines[0]).toContain("quota_exhausted");
  } finally {
    await f.cleanup();
  }
});

// Row: transcript-prep-error. The host's transcript reader fails once with
// auth-shaped wording, before any provider call. Expected: the preparation
// failure stays capture_threw and never suspends — the session's model is
// healthy, and the next turns reach it. A preparation failure blamed on the
// provider would silence a model that never refused anything.
test("a transcript-read failure never suspends the session's healthy model", async () => {
  let reads = 0;
  const f = fixture(
    { captureEveryNTurns: 1 },
    async () =>
      JSON.stringify([
        {
          type: "context",
          scope: "staging",
          content:
            "The staging API rate limit is 120 requests per minute per key as of October 2026.",
        },
      ]),
    async () => {
      reads++;
      if (reads === 1) throw new Error(TRANSCRIPT_AUTH);
      return transcript;
    },
  );
  try {
    recordSessionModel("ses-refusal-prep", FREE_TIER);
    await f.drive("ses-refusal-prep", 3);
    // Turn 1 never reaches the provider; turns 2 and 3 do.
    expect(f.calls).toHaveLength(2);
    expect(f.calls[0]?.model).toEqual(FREE_TIER);
    expect(refusalReasons()).toEqual(["capture_threw"]);
    expect(statusLines().join("\n")).not.toContain("capture is off");
  } finally {
    await f.cleanup();
  }
});

// Retry past the five-minute rate-limit backoff so transient suppression
// cannot pass for a permanent refusal.
for (const row of PROVIDER_CASES) {
  test(`${row.id} records ${row.reason}`, async () => {
    const sid = `ses-refusal-${row.id}`;
    const f = fixture({ captureEveryNTurns: 1 }, async () => {
      throw new Error(row.message);
    });
    try {
      recordSessionModel(sid, FREE_TIER);
      await f.drive(sid, 1);
      expect(refusalReasons()).toEqual([row.reason]);
      setSystemTime(new Date(Date.now() + 6 * 60_000));
      await f.drive(sid, 1);
      expect(f.calls).toHaveLength(row.escapes ? 1 : 2);
    } finally {
      await f.cleanup();
    }
  });
}

test("compaction records the provider refusal before rethrowing to the guard", async () => {
  const sid = "ses-refusal-compaction";
  const refusal = new Error(QUOTA);
  // The production guard swallows the error. Snapshot the evidence when
  // the guard receives it, then let the test check the original error.
  let atRethrow: Array<Record<string, unknown>> = [];
  const observe: typeof guarded = async (_name, run) => {
    try {
      await run();
    } catch (error) {
      atRethrow = evidenceFields().filter(
        (f) => f.ev === "auto_capture_refused",
      );
      throw error;
    }
  };
  const f = fixture(
    { captureOnCompact: true },
    async () => {
      throw refusal;
    },
    undefined,
    observe,
  );
  try {
    recordSessionModel(sid, FREE_TIER);
    await expect(f.compact(sid)).rejects.toBe(refusal);
    expect(atRethrow).toEqual([
      expect.objectContaining({
        session: sid,
        trigger: "compaction",
        reason: "quota_exhausted",
      }),
    ]);

    // Once the compaction cooldown expires, the recorded refusal must
    // still prevent another call on this model.
    setSystemTime(new Date(Date.now() + 6 * 60_000));
    const retry = f.compact(sid);
    expect(retry).toBeDefined();
    await retry;
    expect(f.calls).toHaveLength(1);
  } finally {
    await f.cleanup();
  }
});
