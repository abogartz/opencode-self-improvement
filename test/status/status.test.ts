// The status hand-off: server epoch + per-session ledger + measured usage ->
// status/<sessionID>.json (+ global latest) -> surfaces (memory_status tool;
// the /memory TUI panel reads the same files). Also /memory-report command
// install parity.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createStatusRefresh } from "../../src/adapters/opencode/tui/refresh.ts";
import { readStatus as readSnapshot } from "../../src/status/index.ts";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evidenceDir, memoryRoot } from "../../src/core/config/paths.ts";
import { formatLine } from "../../src/core/logfmt/format.ts";
import { resetState } from "../../src/core/state.ts";
import { dateStr } from "../../src/core/time.ts";
import {
  bindSessionProvisional,
  resetSessionScopes,
  resolveRepo,
  setRepoScope,
} from "../../src/identity/repokey.ts";
import { createInjectionEpochs } from "../../src/inject/epochs.ts";
import {
  CAPTURE_DISABLED_REASONS,
  CAPTURE_DROP_REASONS,
} from "../../src/host/capture.ts";
import {
  CAPTURE_REFUSAL_REASONS,
  PERMANENT_REFUSAL_REASONS,
} from "../../src/capture/refusal.ts";
import {
  cacheHealth,
  cacheRate,
  estTok,
  fmtCount,
} from "../../src/status/format.ts";
import { captureHealth } from "../../src/status/metrics.ts";
import type { StatusPayload } from "../../src/status/payload.ts";
import {
  attributionLines,
  cacheLines,
  captureLines,
  contextLines,
  evidenceWriteLines,
  renderMemoryReport,
  windowLines,
} from "../../src/status/report.ts";
import {
  blockedRecent,
  readStatus,
  sessionStatusFile,
  statusDir,
  statusFile,
  writeStatus,
} from "../../src/status/write.ts";
import { addBlock } from "../../src/store/blocklist.ts";
import { appendMemory } from "../../src/store/files/append.ts";
import { memoryFiles } from "../../src/store/files/load.ts";
import { hitsFile, recordOutcome } from "../../src/telemetry/ledger.ts";
import { recordBestEffort } from "../../src/telemetry/record.ts";
import { loadPlugin } from "../harness.ts";
import { removeStore } from "../helpers/remove-store.ts";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-status-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  setRepoScope(null);
  process.env.OPENCODE_COMMANDS_DIR = join(root, "commands");
  mkdirSync(memoryRoot(), { recursive: true });
  resetState();
});

afterEach(() => {
  delete process.env.OPENCODE_MEMORY_DIR;
  delete process.env.OPENCODE_COMMANDS_DIR;
  removeStore(root);
});

const payload = (over: Partial<StatusPayload> = {}): StatusPayload => ({
  at: "2026-10-20T12:00:00.000Z",
  sessionID: "ses_x",
  reason: "first",
  recomputes: 1,
  block:
    "## Relevant durable memory\n- [2026-10-20] pattern/build: run bun test",
  blockChars: 70,
  budget: 1200,
  store: { active: 3, superseded: 1, open: 1, scopes: 2, malformed: 0 },
  stats: {
    requests: 14,
    abstained: 3,
    cumChars: 11400,
    epochRequests: 11,
    invalidations: 1,
    storeMoves: 1,
    lastInvalidation: {
      at: "2026-10-20T11:47:00.000Z",
      reason: "store_changed",
    },
  },
  measured: {
    at: "2026-10-20T11:58:00.000Z",
    input: 300,
    read: 41200,
    write: 1400,
  },
  ...over,
});

describe("status files", () => {
  test("home keeps the global count but never borrows a session badge", async () => {
    await writeStatus(payload());
    let visible: StatusPayload | null = null;
    let size: number | undefined;
    const view = createStatusRefresh({
      read: readSnapshot,
      readBlocked: async () => [],
      status: (value) => {
        visible = value;
      },
      storeSize: (value) => {
        size = value;
      },
      blocked() {},
      clearBlocked() {},
    });
    await view.refresh();
    expect(size).toBe(3);
    expect(visible).toBeNull();
    await view.select("ses_x");
    expect(visible).toMatchObject({ sessionID: "ses_x", blockChars: 70 });
    const pending = view.select("ses_missing");
    expect(visible).toBeNull();
    await pending;
    expect(visible).toBeNull();
    await view.select("ses_x");
    await view.select(undefined);
    expect(visible).toBeNull();
    expect((await readSnapshot())?.sessionID).toBe("ses_x");
  });

  test("late status and blocked reads cannot publish after switching sessions", async () => {
    await writeStatus(payload());
    const old = await readSnapshot("ses_x");
    if (!old) throw new Error("missing fixture");
    const delayed = Promise.withResolvers<typeof old>();
    const started = Promise.withResolvers<void>();
    const rows = Promise.withResolvers<[]>();
    let commits = 0;
    let visible: StatusPayload | null = null;
    const view = createStatusRefresh({
      read: (sid) => (sid === "ses_x" ? delayed.promise : readSnapshot(sid)),
      readBlocked: async (sid) => {
        if (sid === "ses_y") {
          return rows.promise;
        }
        return [];
      },
      status: (value) => {
        visible = value;
        if (value?.sessionID === "ses_y") started.resolve();
      },
      storeSize() {},
      blocked() {
        commits++;
      },
      clearBlocked() {},
    });
    await writeStatus(payload({ sessionID: "ses_y", blockChars: 15 }));
    const x = view.select("ses_x");
    const y = view.select("ses_y");
    await started.promise;
    delayed.resolve(old);
    await x;
    expect(visible).toMatchObject({ sessionID: "ses_y", blockChars: 15 });
    await view.select(undefined);
    rows.resolve([]);
    await y;
    expect(commits).toBe(1);
    expect(visible).toBeNull();
  });

  test("polls let pending rows land and disposal invalidates both reads", async () => {
    await writeStatus(payload());
    const first = Promise.withResolvers<[]>();
    const second = Promise.withResolvers<[]>();
    const pending = [first.promise, second.promise];
    const snapshot = await readSnapshot("ses_x");
    const status = Promise.withResolvers<typeof snapshot>();
    let rows = 0;
    let figures = 0;
    let size: number | undefined;
    const view = createStatusRefresh({
      read: (sid) => (sid ? status.promise : Promise.resolve(snapshot)),
      readBlocked: () => pending.shift() ?? Promise.resolve([]),
      status: (value) => {
        if (value) figures++;
      },
      storeSize: (value) => {
        size = value;
      },
      blocked: () => {
        rows++;
      },
      clearBlocked() {},
    });
    const a = view.select("ses_x");
    const b = view.refresh();
    first.resolve([]);
    await first.promise;
    expect(rows).toBe(1);
    expect(size).toBe(3);
    view.dispose();
    second.resolve([]);
    status.resolve(snapshot);
    await Promise.all([a, b]);
    expect(rows).toBe(1);
    expect(figures).toBe(0);
  });

  test("switching views does not replay historical blocked-write toasts", async () => {
    const notices: string[] = [];
    let ts = "first";
    const view = createStatusRefresh({
      read: async () => null,
      readBlocked: async (sid) => [{ sid: sid ?? "", ts, reason: "blocked" }],
      status() {},
      storeSize() {},
      blocked: (_rows, _sid, fresh) => {
        notices.push(...fresh.map((row) => row.ts));
      },
      clearBlocked() {},
    });
    await view.select("ses_a");
    await view.select("ses_b");
    await view.select("ses_a");
    expect(notices).toEqual([]);
    ts = "second";
    await view.refresh();
    await view.refresh();
    expect(notices).toEqual(["second"]);
  });

  test("round-trip write/read (global latest + per-session)", async () => {
    await writeStatus(payload());
    const got = await readStatus();
    expect(got?.blockChars).toBe(70);
    expect(got?.store.active).toBe(3);
    expect(evidenceWriteLines(got?.droppedEvidenceWrites, "snapshot")).toEqual(
      [],
    );
    expect(statusFile()).toContain("status.json");
    expect(await readStatus("ses_x")).not.toBeNull();
    expect(sessionStatusFile("ses_x")).toContain("ses_x.json");
  });

  test("status files carry the redacted evidence loss snapshot", async () => {
    const token = "sk-AbCdEfGhIjKlMnOpQrSt";
    process.env.OPENCODE_MEMORY_DIR = join(root, token);
    mkdirSync(memoryRoot(), { recursive: true });
    writeFileSync(evidenceDir(), "blocked");

    await recordBestEffort("capture_cost");
    await writeStatus(payload());
    await recordBestEffort("capture_lag");

    for (const file of [statusFile(), sessionStatusFile("ses_x")]) {
      const json = readFileSync(file, "utf8");
      expect(json).not.toContain(token);
      expect(JSON.parse(json).droppedEvidenceWrites).toEqual({
        dropped: 1,
        lastEvent: "capture_cost",
        lastError: expect.stringContaining("[redacted]"),
      });
    }

    const status = await readStatus("ses_x");
    const lines = evidenceWriteLines(status?.droppedEvidenceWrites, "snapshot");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("1 as of last status update");
    expect(lines[0]).toContain("capture_cost");
    expect(lines[0]).toContain("[redacted]");

    await writeStatus(payload());
    expect((await readStatus("ses_x"))?.droppedEvidenceWrites).toMatchObject({
      dropped: 2,
      lastEvent: "capture_lag",
    });
  });

  test("missing or corrupt file reads as null (never throws)", async () => {
    expect(await readStatus()).toBeNull();
    await Bun.write(statusFile(), "{ not json");
    expect(await readStatus()).toBeNull();
    await Bun.write(statusFile(), JSON.stringify({ junk: true }));
    expect(await readStatus()).toBeNull();
  });

  test("a session with no file gets null — never another session's epoch", async () => {
    await writeStatus(payload());
    expect(await readStatus("ses_different")).toBeNull();
  });

  test("write failure is swallowed (surfaces degrade, injection survives)", async () => {
    // memory root is a FILE -> every write under it fails
    delete process.env.OPENCODE_MEMORY_DIR;
    process.env.OPENCODE_MEMORY_DIR = join(root, "a-file");
    writeFileSync(join(root, "a-file"), "blocked");
    await writeStatus(payload()); // must not throw
    expect(await readStatus()).toBeNull();
    expect(await readStatus("ses_x")).toBeNull();
    expect(await blockedRecent()).toEqual([]);
  });

  test("LRU cap prunes the oldest per-session files", async () => {
    for (let i = 0; i < 35; i++) {
      await writeStatus(payload({ sessionID: `ses_${i}` }));
      await Bun.sleep(2); // distinct mtimes so the prune order is deterministic
    }
    const files = (await readdir(statusDir())).filter((n) =>
      n.endsWith(".json"),
    );
    expect(files.length).toBe(32);
    expect(await readStatus("ses_34")).not.toBeNull(); // newest survives
    expect(await readStatus("ses_0")).toBeNull(); // oldest pruned
  });
});

describe("blockedRecent", () => {
  test("filters to write_blocked, newest-first, respects limit", async () => {
    seedEvidence(dateStr(), [
      { ts: "2026-10-20T10:00:00.000Z", sid: "s1", reason: "ambiguous_memory" },
      { ts: "2026-10-20T10:01:00.000Z", sid: "s1", reason: "ok", noise: true },
      { ts: "2026-10-20T10:02:00.000Z", sid: "s2", reason: "ref_path_missing" },
    ]);
    const rows = await blockedRecent(5);
    expect(rows.length).toBe(2);
    expect(rows[0]!.reason).toBe("ref_path_missing"); // newest first
    expect(rows[1]!.reason).toBe("ambiguous_memory");
  });

  test("includes yesterday and caps at limit", async () => {
    const yesterday = new Date(Date.now() - 86_400_000)
      .toISOString()
      .split("T")[0]!;
    seedEvidence(yesterday, [
      {
        ts: `${yesterday}T09:00:00.000Z`,
        sid: "s1",
        reason: "superseded_overlap",
      },
    ]);
    seedEvidence(dateStr(), [
      { ts: "2026-10-20T10:00:00.000Z", sid: "s1", reason: "a" },
      { ts: "2026-10-20T10:01:00.000Z", sid: "s1", reason: "b" },
    ]);
    const rows = await blockedRecent(2);
    expect(rows.map((r) => r.reason)).toEqual(["b", "a"]);
    const all = await blockedRecent(9);
    expect(all.length).toBe(3);
    expect(all[2]!.reason).toBe("superseded_overlap");
  });
});

describe("cache math", () => {
  test("cacheRate: reads over total prompt tokens; null when nothing measured", () => {
    const r = cacheRate({ at: "x", input: 300, read: 41200, write: 1400 });
    expect(r?.prompt).toBe(42900);
    expect(r?.pct).toBe(96);
    expect(cacheRate(null)).toBeNull();
    expect(cacheRate({ at: "x", input: 0, read: 0, write: 0 })).toBeNull(); // never 0% for no data
  });

  test("estTok is an estimate, fmtCount compresses only >=10k", () => {
    expect(estTok(812)).toBe(203);
    expect(fmtCount(9999)).toBe("9999");
    expect(fmtCount(11400)).toBe("11.4k");
    expect(fmtCount(41234)).toBe("41.2k");
  });

  test("cacheHealth: dot rules — recent invalidation outranks the last rate", () => {
    expect(cacheHealth(payload())).toBe("green"); // 96%, invalidation BEFORE last measurement
    expect(cacheHealth(payload({ measured: null }))).toBe("recent"); // busted, not yet re-warmed
    expect(
      cacheHealth(
        payload({
          stats: {
            ...payload().stats!,
            invalidations: 2,
            lastInvalidation: {
              at: "2026-10-20T12:30:00.000Z",
              reason: "store_changed",
            },
          },
        }),
      ),
    ).toBe("recent"); // invalidation after the last measurement outranks a 96% rate
    const noInv = {
      ...payload().stats!,
      invalidations: 0,
      lastInvalidation: null,
    };
    expect(
      cacheHealth(
        payload({
          stats: noInv,
          measured: { at: "x", input: 400, read: 600, write: 100 },
        }),
      ),
    ).toBe("amber"); // 55%
    expect(
      cacheHealth(
        payload({
          stats: noInv,
          measured: { at: "x", input: 24000, read: 100, write: 0 },
        }),
      ),
    ).toBe("red"); // 0%
  });

  test("cacheHealth unknown: nothing measured, no invalidation", () => {
    expect(
      cacheHealth(
        payload({
          stats: {
            ...payload().stats!,
            invalidations: 0,
            lastInvalidation: null,
          },
          measured: null,
        }),
      ),
    ).toBe("unknown");
  });

  // `prompt_reveal` joined the reason values, and the surfaces must not
  // have to learn new ones. Every reason reaches `/memory` and `memory_status`
  // by interpolation, so a value a later build adds renders as-is instead of
  // blanking or being relabelled as something the plugin did not record.
  // Each surface is asserted on ITS OWN line: the two interpolations are
  // separate code paths (`contextLines` renders the riding epoch, `cacheLines`
  // the last byte-moving one), and a joined string lets one of them enumerate
  // the reasons while the other's interpolation keeps the assertion green.
  test("epoch reason is display-only: known and unknown values render verbatim", () => {
    const reasons = [
      "first",
      "store_changed",
      "prompt_reveal",
      // A value no build emits today: the contract is that a later one needs
      // no surface change.
      "provider_restart",
    ];
    for (const reason of reasons) {
      const line = contextLines(
        payload({ reason: reason as StatusPayload["reason"] }),
      ).find((l) => l.startsWith("  this epoch"));
      expect(line).toContain(reason);
    }
    for (const reason of reasons) {
      const line = cacheLines(
        payload({
          stats: {
            ...payload().stats!,
            invalidations: 1,
            lastInvalidation: {
              at: "2026-10-20T12:30:00.000Z",
              reason,
            },
          },
        }),
      ).find((l) => l.startsWith("  epochs whose bytes moved"));
      expect(line).toContain(reason);
    }
  });
});

describe("renderMemoryReport", () => {
  test("other hosts get no unsupported slash commands", () => {
    for (const captureHarness of ["dsh", "unknown", "future-host", undefined]) {
      const text = renderMemoryReport({
        captureHarness,
        status: null,
        store: payload().store,
        blocked: [],
      });
      expect(text).not.toContain("/memory");
    }
  });

  test("no epoch: says so plainly", () => {
    const text = renderMemoryReport({
      status: null,
      store: payload().store,
      blocked: [],
    });
    expect(text).toContain("no epoch yet");
    expect(text).toContain("MEMORY STATUS");
  });

  test("epoch: CONTEXT + CACHE receipts + verbatim block", () => {
    const text = renderMemoryReport({
      status: payload(),
      store: payload().store,
      blocked: [],
    });
    expect(text).toContain("run bun test");
    expect(text).toContain("INJECTED BLOCK (verbatim)");
    expect(text).toContain("CONTEXT");
    expect(text).toContain("70c ≈ 18 tok · 6% of 1200c budget");
    expect(text).toContain("rode 11 request(s)");
    expect(text).toContain(
      "14 request(s) · 11.4kc ≈ 2850 tok rode · abstained 3",
    );
    expect(text).toContain("CACHE");
    expect(text).toContain("epochs whose bytes moved  1 this session");
    expect(text).toContain("1 block builds since server start (all sessions)");
    expect(text).toContain("41.2k/42.9k prompt tok served from cache (96%)");
    expect(text).toContain("3 active · 1 superseded · 1 open · 2 scopes");
  });

  test("abstention is explained, not shown as empty silence", () => {
    const text = renderMemoryReport({
      status: payload({ block: "", blockChars: 0 }),
      store: payload().store,
      blocked: [],
    });
    expect(text).toContain("abstained");
  });

  test("CONTEXT reports the whole riding section, not only the budgeted block", () => {
    const text = renderMemoryReport({
      status: payload({ sectionChars: 1400 }),
      store: payload().store,
      blocked: [],
    });
    expect(text).toContain("memory section 1400c ≈ 350 tok riding the prompt");
    // A status file written before the distinction existed prints no phantom line.
    expect(
      renderMemoryReport({
        status: payload(),
        store: payload().store,
        blocked: [],
      }),
    ).not.toContain("memory section");
  });

  test("no measurement yet says so, never 0%", () => {
    const text = renderMemoryReport({
      status: payload({ measured: null }),
      store: payload().store,
      blocked: [],
    });
    expect(text).toContain("provider reports no cache usage yet");
    expect(text).toContain("byte history only");
    expect(text).not.toContain("served from cache (0%)");
  });

  test("pre-v2 payloads without stats/measured still render", () => {
    const bare = payload();
    delete (bare as Partial<StatusPayload>).stats;
    delete (bare as Partial<StatusPayload>).measured;
    const text = renderMemoryReport({
      status: bare,
      store: bare.store,
      blocked: [],
    });
    expect(text).toContain("0 request(s)");
    expect(text).toContain("provider reports no cache usage yet");
  });

  test("blocked rows render with reasons", () => {
    const text = renderMemoryReport({
      status: null,
      store: payload().store,
      blocked: [
        {
          ts: "2026-10-20T10:02:00.000Z",
          sid: "s2",
          reason: "ref_path_missing",
        },
      ],
    });
    expect(text).toContain("ref_path_missing");
  });

  test("CONTEXT WINDOW + MEMORY ATTRIBUTION sections render with labels", () => {
    const text = renderMemoryReport({
      status: payload({
        attribution: {
          commandSaves: 2,
          commandsMatched: 3,
          pathsCited: 5,
          pathsReRead: 1,
          pathsSkipped: 4,
          readsTotal: 9,
          readsNotCovered: 7,
        },
      }),
      store: payload().store,
      blocked: [],
    });
    expect(text).toContain("CONTEXT WINDOW — is memory bloating your context?");
    expect(text).toContain(
      "MEMORY ATTRIBUTION — answered from memory vs re-reading files",
    );
    // measured vs inferred labels are explicit
    expect(text).toContain("2 lookup(s) avoided [measured]");
    expect(text).toContain("re-read 1 [measured] · not opened 4 [inferred]");
    expect(text).toContain(
      "7/9 file lookups had no memory coverage [measured]",
    );
  });

  test("null attribution says not computed, never fabricates a number", () => {
    const text = renderMemoryReport({
      status: payload({ attribution: null }),
      store: payload().store,
      blocked: [],
    });
    expect(text).toContain(
      "not computed — no memory was injected this session",
    );
  });

  // capture off / misconfigured / armed-but-inert must differ on the
  // chat surface, not only in the evidence file.
  test("auto-capture line: off is named off", () => {
    const text = renderMemoryReport({
      status: null,
      store: payload().store,
      blocked: [],
      capture: {
        state: "off",
        rows: 0,
        blocked: 0,
        lastFired: null,
        lastExecuted: null,
      },
    });
    expect(text).toContain("auto-capture: off (autoCapture: false)");
  });

  test("auto-capture line: misconfiguration is named, not silence", () => {
    for (const state of ["invalid_model", "no_capabilities"] as const) {
      const text = renderMemoryReport({
        status: null,
        store: payload().store,
        blocked: [],
        capture: {
          state,
          rows: 0,
          blocked: 0,
          lastFired: null,
          lastExecuted: null,
        },
      });
      expect(text).toContain(`auto-capture: ${state}`);
    }
    const mismatch = renderMemoryReport({
      status: null,
      store: payload().store,
      blocked: [],
      capture: {
        state: "switch_mismatch",
        rows: 0,
        blocked: 0,
        lastFired: null,
        lastExecuted: null,
      },
    });
    expect(mismatch).toContain("auto-capture: switch_mismatch");
    expect(mismatch).toContain("captureOnCompact");
  });

  test("auto-capture line: armed and inert says ARMED BUT NEVER FIRED", () => {
    const text = renderMemoryReport({
      status: null,
      store: payload().store,
      blocked: [],
      capture: {
        state: "on",
        rows: 0,
        blocked: 0,
        lastFired: null,
        lastExecuted: null,
      },
    });
    expect(text).toContain("ARMED BUT NEVER FIRED");
  });

  //F1: a successful capture whose model returned `[]` writes only the
  // capture_lag completion receipt. That is execution evidence — the status
  // surface must render it alive with zero rows, not inert.
  test("auto-capture line: empty successful capture is alive, not ARMED BUT NEVER FIRED", () => {
    const text = renderMemoryReport({
      status: null,
      store: payload().store,
      blocked: [],
      capture: {
        state: "on",
        rows: 0,
        blocked: 0,
        lastFired: null,
        lastExecuted: new Date(Date.now() - 2 * 3600_000).toISOString(),
      },
    });
    expect(text).not.toContain("ARMED BUT NEVER FIRED");
    expect(text).toContain("auto-capture: on");
    expect(text).toContain("last fired 2h ago");
    expect(text).toContain("0 rows");
    expect(text).toContain("0 refused");
  });

  test("auto-capture line: firing shows last fire, rows, and refusals", () => {
    const text = renderMemoryReport({
      status: null,
      store: payload().store,
      blocked: [],
      capture: {
        state: "on",
        rows: 4,
        blocked: 1,
        lastFired: new Date(Date.now() - 3 * 3600_000).toISOString(),
        lastExecuted: new Date(Date.now() - 3 * 3600_000).toISOString(),
      },
    });
    expect(text).toContain("auto-capture: on");
    expect(text).toContain("last fired 3h ago");
    expect(text).toContain("4 rows");
    expect(text).toContain("1 refused");
  });
});

// the metric that reads the evidence file and answers "is capture off,
// misconfigured, armed-and-inert, or alive?" — the evidence file alone must
// distinguish the states, so this parses only plugin_load + auto_capture_*.
describe("captureHealth", () => {
  const hb = (capture: string, ts: string) =>
    formatLine({ ev: "plugin_load", ts, capture });
  const ac = (action: string, ts: string) =>
    formatLine({ ev: `auto_capture_${action}`, ts, session: "ses_x" });

  test("no heartbeat line at all is unknown, never off", () => {
    expect(captureHealth([]).state).toBe("unknown");
    expect(
      captureHealth(["ev=write_promoted ts=2026-01-01T00:00:00.000Z"]).state,
    ).toBe("unknown");
  });

  test("the newest heartbeat wins", () => {
    const lines = [
      hb("on", "2026-01-01T00:00:00.000Z"),
      hb("off", "2026-01-02T00:00:00.000Z"),
    ];
    expect(captureHealth(lines).state).toBe("off");
    expect(captureHealth([...lines].reverse()).state).toBe("off");
  });

  const setup = (ts: string, policy: string) =>
    formatLine({
      ev: "plugin_load",
      ts,
      capture: "on",
      capture_model_policy: policy,
      capture_triggers: "[idle]",
      capture_request_timeout_ms: 60000,
      capture_every_n_turns: 0,
      capture_on_compact: false,
    });

  test("only the newest setup can describe a capture policy, and only known policies render", () => {
    const first = setup("2026-01-01T00:00:00.000Z", "session_only");
    const later = "2026-01-02T00:00:00.000Z";
    const report = captureLines(captureHealth([first])).join("\n");
    expect(report).toContain("session model");
    expect(report).not.toContain("host default");
    expect(report).toContain("Eligible triggers (idle)");
    for (const latest of [hb("on", later), setup(later, "PRIVATE_INPUT")]) {
      for (const lines of [
        [first, latest],
        [latest, first],
      ]) {
        const health = captureHealth(lines);
        expect(health.settings).toBeUndefined();
        expect(captureLines(health).join("\n")).not.toContain("PRIVATE_INPUT");
      }
    }
  });

  test("same-millisecond setups use numeric sequence within one instance", () => {
    const ts = new Date().toISOString();
    const older = hb("on", ts);
    const newer = hb("off", ts);
    const sequenced = [
      older + " setup_instance=a setup_seq=9",
      newer + " setup_instance=a setup_seq=10",
    ];
    expect(captureHealth(sequenced).state).toBe("off");
    expect(captureHealth([...sequenced].reverse()).state).toBe("off");
  });

  test("tied setups from different or unidentified instances withhold state and settings", () => {
    const ts = "2026-01-01T00:00:00.000Z";
    const on = setup(ts, "explicit");
    const off = hb("off", ts);
    const active = on + " setup_instance=a setup_seq=99";
    const other = off + " setup_instance=b setup_seq=1";
    const later = hb("on", "2026-01-01T00:00:00.001Z");
    expect(captureHealth([active, active]).settings?.policy).toBe("explicit");
    for (const tied of [
      [active, other],
      [active, other, on + " setup_instance=a setup_seq=100"],
      [active, on + " setup_instance=b setup_seq=99"],
      [active, off],
      [on + " setup_seq=99", off + " setup_seq=1"],
      [on, off],
    ]) {
      for (const lines of [tied, [...tied].reverse()]) {
        const health = captureHealth(lines);
        expect(health.state).toBe("unknown");
        expect(health.settings).toBeUndefined();
        expect(captureLines(health).join("\n")).toContain("same timestamp");
        expect(captureHealth([...lines, later])).toEqual(
          captureHealth([later]),
        );
        expect(captureHealth([later, ...lines])).toEqual(
          captureHealth([later]),
        );
      }
    }
  });

  test("a heartbeat tied with a no-model refusal withholds the advice", () => {
    const ts = new Date().toISOString();
    const missing = ac("refused", ts) + " reason=no_model";
    const restart = hb("on", ts);
    for (const lines of [
      [restart, missing],
      [missing, restart],
    ]) {
      expect(captureHealth(lines).lastNoModel).toBeUndefined();
    }
  });

  test("a later skip or outcome retires no-model advice in either file order", () => {
    const now = Date.now();
    const before = new Date(now - 2000).toISOString();
    const ts = new Date(now - 1000).toISOString();
    const later = new Date(now).toISOString();
    const missing = ac("refused", ts) + " reason=no_model";
    const setup = hb("on", before);
    const health = captureHealth([setup, missing, ac("seen", later)]);
    expect(health.lastNoModel).toBe(ts);
    expect(health.blocked).toBe(1);
    expect(health.lastFired).toBe(ts);
    for (const outcome of [
      ac("skipped", later) + " reason=transcript_too_thin model=demo/ready",
      ac("refused", later) + " reason=insufficient_host_grant",
      ac("start", later),
      ac("finish", later) + " reason=completed",
      formatLine({ ev: "capture_lag", ts: later, session: "ses_x" }),
      formatLine({ ev: "capture_cost", ts: later, session: "ses_x" }),
      ac("skipped", ts) + " reason=transcript_too_thin",
    ]) {
      for (const lines of [
        [setup, missing, outcome],
        [outcome, missing, setup],
      ]) {
        const next = captureHealth(lines);
        expect(next.lastNoModel).toBeUndefined();
        expect(captureLines(next).join("\n")).not.toContain("Set captureModel");
      }
    }
  });

  test("a new setup clears stale no-model advice regardless of file order", () => {
    const now = Date.now();
    const missing = formatLine({
      ev: "auto_capture_refused",
      ts: new Date(now - 1000).toISOString(),
      reason: "no_model",
    });
    const restart = hb("on", new Date(now).toISOString());
    for (const lines of [
      [restart, missing],
      [missing, restart],
    ]) {
      const health = captureHealth(lines);
      expect(health.lastNoModel).toBeUndefined();
      expect(captureLines(health).join("\n")).not.toContain(
        "no model available",
      );
    }
  });

  test("armed with zero capture rows is inert", () => {
    const h = captureHealth([hb("on", new Date().toISOString())]);
    expect(h.state).toBe("on");
    expect(h.rows).toBe(0);
    expect(h.lastFired).toBeNull();
    expect(h.lastExecuted).toBeNull();
  });

  //F1: the capture_lag completion receipt is execution evidence even
  // when the model returned no candidates; a stale receipt is outside the
  // window and must not clear the inert verdict.
  test("capture_lag receipt sets lastExecuted without touching rows or lastFired", () => {
    const recent = new Date(Date.now() - 3600_000).toISOString();
    const lag = (ts: string, outcome: string) =>
      formatLine({
        ev: "capture_lag",
        ts,
        session: "ses_x",
        outcome,
        model: "fake/model",
      });
    const h = captureHealth([hb("on", recent), lag(recent, "empty")]);
    expect(h.state).toBe("on");
    expect(h.rows).toBe(0);
    expect(h.blocked).toBe(0);
    expect(h.lastFired).toBeNull();
    expect(h.lastExecuted).toBe(recent);

    const stale = new Date(Date.now() - 90 * 86_400_000).toISOString();
    expect(
      captureHealth([hb("on", recent), lag(stale, "empty")]).lastExecuted,
    ).toBeNull();
  });

  test("capture rows move rows/lastFired; refusals count separately", () => {
    const old = new Date(Date.now() - 90 * 86_400_000).toISOString();
    const recent = new Date(Date.now() - 3600_000).toISOString();
    const h = captureHealth([
      hb("on", recent),
      ac("promoted", old), // outside the 30d window: not counted
      ac("promoted", recent),
      ac("blocked", recent),
      ac("refused", recent),
    ]);
    expect(h.rows).toBe(1);
    expect(h.blocked).toBe(2);
    expect(h.lastFired).toBe(recent);
  });
});

// The arrival receipt `auto_capture_seen` names every delivered turn-end event
// before the dispatch loop can skip it. It must never read as firing, and its
// absence in an old store must change no existing verdict.
describe("captureHealth arrival receipts", () => {
  const now = new Date();
  const nowMs = now.getTime();
  const at = (min: number) => new Date(nowMs - min * 60_000).toISOString();
  const heartbeat = formatLine({
    ev: "plugin_load",
    ts: at(120),
    capture: "on",
  });
  const seen = (ts: string, discard: string) =>
    formatLine({ ev: "auto_capture_seen", ts, sid: "ses_a", discard });
  const start = (ts: string) =>
    formatLine({
      ev: "auto_capture_start",
      ts,
      sid: "ses_a",
      trigger: "idle",
    });
  const skip = (ts: string) =>
    formatLine({
      ev: "auto_capture_skipped",
      ts,
      sid: "ses_a",
      reason: "transcript_too_thin",
    });
  const dispose = (ts: string) =>
    `ev=auto_capture_dispose ts=${ts} armed=true turn_end_events=0 passes=0 reason=no_turn_end_observed`;

  test("an arrival receipt alone never advances lastFired and sets lastArrived", () => {
    const ts = at(5);
    const h = captureHealth([heartbeat, seen(ts, "none")], 30, nowMs);
    expect(h.lastFired).toBeNull();
    expect(h.lastExecuted).toBeNull();
    expect(h.rows).toBe(0);
    expect(h.blocked).toBe(0);
    expect(h.lastArrived).toBe(ts);
    expect(h.arrivedWithoutStart).toBe(true);
    // Outside the trailing window the receipt claims nothing.
    const h2 = captureHealth(
      [heartbeat, seen(at(90 * 24 * 60), "none")],
      30,
      nowMs,
    );
    expect(h2.lastArrived).toBeNull();
    expect(h2.arrivedWithoutStart).toBe(false);
  });

  test("attributed discards never owe a pass and never set lastArrived", () => {
    const h = captureHealth(
      [heartbeat, seen(at(6), "no_sid"), seen(at(5), "cooldown")],
      30,
      nowMs,
    );
    expect(h.lastFired).toBeNull();
    expect(h.lastArrived).toBeNull();
    expect(h.arrivedWithoutStart).toBe(false);
  });

  test("a start or a skip newer than the arrival accounts for it", () => {
    expect(
      captureHealth([heartbeat, seen(at(6), "none"), start(at(5))], 30, nowMs)
        .arrivedWithoutStart,
    ).toBe(false);
    expect(
      captureHealth([heartbeat, seen(at(6), "none"), skip(at(5))], 30, nowMs)
        .arrivedWithoutStart,
    ).toBe(false);
    // The arrival is newer than either outcome: the owed pass never began.
    expect(
      captureHealth([heartbeat, start(at(9)), seen(at(6), "none")], 30, nowMs)
        .arrivedWithoutStart,
    ).toBe(true);
  });

  test("a start or skip in the same millisecond withholds the loss verdict", () => {
    const ts = at(5);
    for (const outcome of [start(ts), skip(ts)]) {
      const h = captureHealth(
        [heartbeat, seen(ts, "none"), outcome],
        30,
        nowMs,
      );
      expect(h.lastArrived).toBe(ts);
      expect(h.arrivedWithoutStart).toBe(false);
    }
  });

  test("a trail of arrivals without a pass renders the arrived-never-started arm", () => {
    expect(
      captureLines(captureHealth([heartbeat, seen(at(5), "none")], 30, nowMs)),
    ).toEqual([
      "  auto-capture: ARMED BUT NEVER STARTED — a turn-end event reached the plugin and nothing skipped it; no pass began, so the turn was lost between arrival and start.",
    ]);
  });

  test("a healthy skip after the arrival keeps the pre-receipt inert verdict", () => {
    expect(
      captureLines(
        captureHealth([heartbeat, seen(at(6), "none"), skip(at(5))], 30, nowMs),
      ),
    ).toEqual([
      "  auto-capture: ARMED BUT NEVER FIRED — capture is on, no capture pass or completion evidence in the last 30d",
    ]);
  });

  test("the new arm outranks the predictive dispose and yields to the cut", () => {
    expect(
      captureLines(
        captureHealth(
          [heartbeat, dispose(at(1)), seen(at(3), "none")],
          30,
          nowMs,
        ),
      )[0],
    ).toContain("ARMED BUT NEVER STARTED");
    expect(
      captureLines(
        captureHealth(
          [heartbeat, dispose(at(1)), seen(at(3), "none"), start(at(2))],
          30,
          nowMs,
        ),
      )[0],
    ).toContain("reached the model call");
  });

  test("a store with no seen lines renders the pre-receipt verdicts exactly", () => {
    // Pinned word for word: an old evidence store must gain no verdict from
    // the receipt's absence.
    expect(captureLines(captureHealth([heartbeat], 30, nowMs))).toEqual([
      "  auto-capture: ARMED BUT NEVER FIRED — capture is on, no capture pass or completion evidence in the last 30d",
    ]);
    expect(
      captureLines(captureHealth([heartbeat, dispose(at(1))], 30, nowMs)),
    ).toEqual([
      "  auto-capture: ARMED BUT NEVER FIRED — no turn-end event was observed before disposal; this state has not been seen on a released host (an idle restart also produces it).",
    ]);
    expect(
      captureLines(captureHealth([heartbeat, start(at(2))], 30, nowMs)),
    ).toEqual([
      "  auto-capture: ARMED — a pass reached the model call but recorded no verdict; the turn-end event arrived and the pass did not complete.",
    ]);
  });
});

// A start with no completion is a cut; a later completed pass must not
// erase it. Both alive renderings carry the window's cut count, the inert
// branch names the loss in its own sentence, and a cut-free window claims
// nothing. Absence guards are case-insensitive; the JS `/i` folds ASCII only,
// so homoglyph substitution is a named limit, not a silent gap.
describe("captureHealth cut-pass reporting", () => {
  const nowMs = Date.now();
  const at = (sec: number) => new Date(nowMs - sec * 1000).toISOString();
  const heartbeat = formatLine({
    ev: "plugin_load",
    ts: at(120),
    capture: "on",
  });
  const start = (sec: number, sid: string) =>
    formatLine({
      ev: "auto_capture_start",
      ts: at(sec),
      sid,
      trigger: "idle",
    });
  const lag = (sec: number, session: string) =>
    formatLine({
      ev: "capture_lag",
      ts: at(sec),
      session,
      outcome: "empty",
      model: "fake/model",
    });
  const finish = (sec: number, session: string, reason: string) =>
    formatLine({ ev: "auto_capture_finish", ts: at(sec), session, reason });

  // H1: a paired start and completion adds no claim — the alive line stays
  // byte-identical to the pre-clause rendering.
  test("a completed pass claims no cut", () => {
    const h = captureHealth(
      [heartbeat, start(3_700, "ses_b"), lag(3_600, "ses_b")],
      30,
      nowMs,
    );
    expect(h.cutPasses).toBeUndefined();
    const lines = captureLines(h);
    expect(lines).toEqual([
      "  auto-capture: on, last fired 1h ago, 0 rows, 0 refused",
    ]);
    expect(lines.join("\n")).not.toMatch(/cut pass/i);
  });

  // H2: a start older than the window never enters the pairing.
  test("a cut outside the window claims nothing", () => {
    const h = captureHealth(
      [
        heartbeat,
        start(31 * 86_400, "ses_a"),
        start(3_700, "ses_b"),
        lag(3_600, "ses_b"),
      ],
      30,
      nowMs,
    );
    expect(h.cutPasses).toBeUndefined();
    const lines = captureLines(h);
    expect(lines).toEqual([
      "  auto-capture: on, last fired 1h ago, 0 rows, 0 refused",
    ]);
    expect(lines.join("\n")).not.toMatch(/cut pass/i);
  });

  // H3: with no completion at all the inert ARMED line already names the
  // loss; cutPasses is computed, but this rendering stays silent.
  test("a cut-only window renders the ARMED line alone", () => {
    const h = captureHealth(
      [heartbeat, start(20 * 86_400, "ses_a")],
      30,
      nowMs,
    );
    expect(h.cutPasses).toBe(1);
    const lines = captureLines(h);
    expect(lines).toEqual([
      "  auto-capture: ARMED — a pass reached the model call but recorded no verdict; the turn-end event arrived and the pass did not complete.",
    ]);
    expect(lines.join("\n")).not.toMatch(/cut pass/i);
  });

  // H4: a session's own receipts consume its starts; with no cut remaining
  // the terminal line carries no count.
  test("a terminal-consumed window claims no cut", () => {
    const h = captureHealth(
      [
        heartbeat,
        start(3_700, "ses_b"),
        lag(3_600, "ses_b"),
        finish(3_500, "ses_b", "completed"),
      ],
      30,
      nowMs,
    );
    expect(h.cutPasses).toBeUndefined();
    const lines = captureLines(h);
    expect(lines).toEqual([
      "  auto-capture: on, last outcome completed, 0 rows, 0 refused",
    ]);
    expect(lines.join("\n")).not.toMatch(/cut pass/i);
  });

  test.each([
    ["auto_capture_refused", "request_timeout", 1],
    ["auto_capture_finish", "completed", 0],
  ])(
    "%s closes a started pass without a lag receipt",
    (ev, reason, refused) => {
      const h = captureHealth(
        [
          heartbeat,
          start(3_700, "ses_b"),
          formatLine({ ev, ts: at(3_500), session: "ses_b", reason }),
        ],
        30,
        nowMs,
      );
      expect(h.cutPasses).toBeUndefined();
      expect(captureLines(h)).toEqual([
        `  auto-capture: on, last outcome ${reason}, 0 rows, ${refused} refused`,
      ]);
    },
  );

  test("an arrival without a start does not add to the cut count", () => {
    const h = captureHealth(
      [
        heartbeat,
        start(20 * 86_400, "ses_a"),
        start(3_700, "ses_b"),
        lag(3_630, "ses_b"),
        formatLine({
          ev: "auto_capture_seen",
          ts: at(600),
          sid: "ses_c",
          discard: "none",
        }),
      ],
      30,
      nowMs,
    );
    expect(h.arrivedWithoutStart).toBe(true);
    expect(h.cutPasses).toBe(1);
    expect(captureLines(h)).toEqual([
      "  auto-capture: on, last fired 1h ago, 0 rows, 0 refused — 1 cut pass in the window (started, no completion)",
    ]);
  });

  test.each([
    [
      "exactly at the cutoff",
      30 * 86_400,
      1,
      " — 1 cut pass in the window (started, no completion)",
    ],
    ["one millisecond before the cutoff", 30 * 86_400 + 0.001, undefined, ""],
  ])(
    "a start %s follows the inclusive window",
    (_label, age, count, suffix) => {
      const h = captureHealth(
        [
          heartbeat,
          start(age, "ses_a"),
          start(3_700, "ses_b"),
          lag(3_630, "ses_b"),
        ],
        30,
        nowMs,
      );
      expect(h.cutPasses).toBe(count);
      expect(captureLines(h)).toEqual([
        `  auto-capture: on, last fired 1h ago, 0 rows, 0 refused${suffix}`,
      ]);
    },
  );

  // P1: the ticket's scenario — a cut at −20d behind a healthy hour must
  // still be named on the alive line.
  test("a completed pass does not mask an earlier cut (last-fired branch)", () => {
    const h = captureHealth(
      [
        heartbeat,
        start(20 * 86_400, "ses_a"),
        start(3_700, "ses_b"),
        lag(3_600, "ses_b"),
      ],
      30,
      nowMs,
    );
    expect(h.cutPasses).toBe(1);
    expect(captureLines(h)).toEqual([
      "  auto-capture: on, last fired 1h ago, 0 rows, 0 refused — 1 cut pass in the window (started, no completion)",
    ]);
  });

  // P2: the same window read through the terminal branch.
  test("a completed pass does not mask an earlier cut (terminal branch)", () => {
    const h = captureHealth(
      [
        heartbeat,
        start(20 * 86_400, "ses_a"),
        start(3_700, "ses_b"),
        lag(3_600, "ses_b"),
        finish(3_500, "ses_b", "completed"),
      ],
      30,
      nowMs,
    );
    expect(h.cutPasses).toBe(1);
    expect(captureLines(h)).toEqual([
      "  auto-capture: on, last outcome completed, 0 rows, 0 refused — 1 cut pass in the window (started, no completion)",
    ]);
  });

  // P3: the per-session clamp. Session A's surplus completion must not buy
  // off session B's cut — window-wide subtraction would count 0 and drop
  // the clause.
  test("a surplus completion never buys off another session's cut", () => {
    const h = captureHealth(
      [
        heartbeat,
        start(7_200, "ses_a"),
        lag(7_100, "ses_a"),
        lag(7_050, "ses_a"),
        start(6_000, "ses_b"),
      ],
      30,
      nowMs,
    );
    expect(h.cutPasses).toBe(1);
    expect(captureLines(h)).toEqual([
      "  auto-capture: on, last fired 1h ago, 0 rows, 0 refused — 1 cut pass in the window (started, no completion)",
    ]);
  });

  // P4: the clause counts passes, not sessions — two cuts render the plural.
  test("two cuts render the plural clause", () => {
    const h = captureHealth(
      [
        heartbeat,
        start(20 * 86_400, "ses_a"),
        start(10 * 86_400, "ses_d"),
        start(3_700, "ses_b"),
        lag(3_600, "ses_b"),
      ],
      30,
      nowMs,
    );
    expect(h.cutPasses).toBe(2);
    expect(captureLines(h)).toEqual([
      "  auto-capture: on, last fired 1h ago, 0 rows, 0 refused — 2 cut passes in the window (started, no completion)",
    ]);
  });

  // Placement: loss first, cap note last — one ` — ` separator each, and a
  // cap-only line is untouched.
  test("the cut clause rides before the cap note", () => {
    const h = captureHealth(
      [
        heartbeat,
        start(20 * 86_400, "ses_a"),
        start(3_700, "ses_b"),
        lag(3_600, "ses_b"),
        formatLine({
          ev: "auto_capture_scan",
          ts: at(7_200),
          tracked: "true",
          capped: "true",
        }),
      ],
      30,
      nowMs,
    );
    expect(captureLines(h)).toEqual([
      "  auto-capture: on, last fired 2h ago, 0 rows, 0 refused — 1 cut pass in the window (started, no completion) — corpus truncated on 1/1 scan passes; scan restatements are a floor and rows an upper bound over a partial corpus",
    ]);
  });

  const refused = (sec: number, session: string, reason: string) =>
    formatLine({ ev: "auto_capture_refused", ts: at(sec), session, reason });

  // A completed pass writes its completion receipt twice — the lag row and
  // the runner's `finally` finish — for ONE pass. The surplus receipt must
  // not buy off a second, unfinished start in the same session.
  test("a completed pass's second receipt cannot absorb a same-session cut", () => {
    const h = captureHealth(
      [
        heartbeat,
        start(3_700, "ses_b"),
        lag(3_650, "ses_b"),
        finish(3_600, "ses_b", "completed"),
        start(3_500, "ses_b"),
      ],
      30,
      nowMs,
    );
    expect(h.cutPasses).toBe(1);
    expect(captureLines(h)).toEqual([
      "  auto-capture: on, last fired 1h ago, 0 rows, 0 refused — 1 cut pass in the window (started, no completion)",
    ]);
    const control = captureHealth(
      [
        heartbeat,
        start(3_700, "ses_b"),
        lag(3_650, "ses_b"),
        finish(3_600, "ses_b", "completed"),
      ],
      30,
      nowMs,
    );
    expect(control.cutPasses).toBeUndefined();
    expect(captureLines(control).join("\n")).not.toMatch(/cut pass/i);
    expect(captureLines(control).join("\n")).not.toMatch(/no completion/i);
  });

  // A host-grant refusal is written before any start can exist, so it
  // closes nothing; its channels are the refusal count and the terminal
  // display, never a cut offset.
  test("a pre-start grant refusal cannot absorb a same-session cut", () => {
    const h = captureHealth(
      [
        heartbeat,
        start(3_600, "ses_a"),
        refused(3_500, "ses_a", "insufficient_host_grant"),
      ],
      30,
      nowMs,
    );
    expect(h.cutPasses).toBe(1);
    expect(captureLines(h)).toEqual([
      "  auto-capture: on, last outcome insufficient_host_grant, 0 rows, 1 refused — 1 cut pass in the window (started, no completion)",
    ]);
    const control = captureHealth(
      [heartbeat, start(3_600, "ses_a")],
      30,
      nowMs,
    );
    expect(control.cutPasses).toBe(1);
    expect(captureLines(control).join("\n")).not.toMatch(/cut pass/i);
    expect(captureLines(control).join("\n")).not.toMatch(/no completion/i);
  });

  // A store whose window straddles the finish receipt's introduction
  // carries both completed-pass shapes in one session: the older-log
  // pass (start + lag, no finish) and the current-writer pass (start +
  // lag + finish). The legacy lag row is the one surplus close this
  // shape holds; a rule that counted finishes alone would drop it and
  // print a lost pass that never happened, so the healthy line must
  // survive this fixture byte-for-byte.
  test("a window straddling the finish receipt's introduction fabricates no cut", () => {
    const h = captureHealth(
      [
        heartbeat,
        start(5_000, "ses_b"),
        lag(4_999, "ses_b"),
        start(3_000, "ses_b"),
        lag(2_999, "ses_b"),
        finish(2_998, "ses_b", "completed"),
      ],
      30,
      nowMs,
    );
    expect(h.cutPasses).toBeUndefined();
    const lines = captureLines(h);
    expect(lines).toEqual([
      "  auto-capture: on, last outcome completed, 0 rows, 0 refused",
    ]);
    expect(lines.join("\n")).not.toMatch(/cut pass/i);
    expect(lines.join("\n")).not.toMatch(/no completion/i);
  });

  // Boundary of the surplus term: when a session's lag rows exactly
  // equal its finish rows, max(0, lag − finish) is zero and every finish
  // closes only its own pass. A fully accounted modern session claims
  // nothing at the very point the surplus expression is evaluated.
  test("lag rows equal to finish rows add no surplus close", () => {
    const h = captureHealth(
      [
        heartbeat,
        start(3_700, "ses_b"),
        lag(3_650, "ses_b"),
        finish(3_600, "ses_b", "completed"),
        start(2_500, "ses_b"),
        lag(2_450, "ses_b"),
        finish(2_400, "ses_b", "completed"),
      ],
      30,
      nowMs,
    );
    expect(h.cutPasses).toBeUndefined();
    const lines = captureLines(h);
    expect(lines).toEqual([
      "  auto-capture: on, last outcome completed, 0 rows, 0 refused",
    ]);
    expect(lines.join("\n")).not.toMatch(/cut pass/i);
    expect(lines.join("\n")).not.toMatch(/no completion/i);
  });

  // One lag row in surplus of finishes — the older-log completed pass
  // inside a straddling window — closes the pass it belongs to, so the
  // unfinished start left over is exactly one cut. A finish-only count
  // would print two here: this is the first boundary where the surplus
  // term and the per-session cap disagree with a bare finishes count.
  test("one surplus lag row closes the older-log pass it belongs to", () => {
    const h = captureHealth(
      [
        heartbeat,
        start(5_000, "ses_b"),
        lag(4_999, "ses_b"),
        start(3_000, "ses_b"),
        lag(2_999, "ses_b"),
        finish(2_998, "ses_b", "completed"),
        start(2_000, "ses_b"),
      ],
      30,
      nowMs,
    );
    expect(h.cutPasses).toBe(1);
    expect(captureLines(h)).toEqual([
      expect.stringMatching(
        /^  auto-capture: on, last fired [^,]+, 0 rows, 0 refused — 1 cut pass in the window \(started, no completion\)$/,
      ),
    ]);
  });

  // More lag rows than starts must not push closes past the session's
  // own starts: the per-session `min` holds, the window claims nothing,
  // and the negative the uncapped term would produce never surfaces.
  // The control shows what the cap protects — a lag-heavy session may
  // not spend its surplus against another session's cut.
  test("lag rows beyond a session's starts close nothing extra", () => {
    const h = captureHealth(
      [
        heartbeat,
        start(3_000, "ses_b"),
        lag(2_999, "ses_b"),
        lag(2_950, "ses_b"),
        lag(2_900, "ses_b"),
        finish(2_800, "ses_b", "completed"),
      ],
      30,
      nowMs,
    );
    expect(h.cutPasses).toBeUndefined();
    const lines = captureLines(h);
    expect(lines).toEqual([
      "  auto-capture: on, last outcome completed, 0 rows, 0 refused",
    ]);
    expect(lines.join("\n")).not.toMatch(/cut pass/i);
    expect(lines.join("\n")).not.toMatch(/no completion/i);
    const control = captureHealth(
      [
        heartbeat,
        start(3_000, "ses_b"),
        lag(2_999, "ses_b"),
        lag(2_950, "ses_b"),
        lag(2_900, "ses_b"),
        finish(2_800, "ses_b", "completed"),
        start(2_100, "ses_c"),
      ],
      30,
      nowMs,
    );
    expect(control.cutPasses).toBe(1);
    expect(captureLines(control).join("\n")).toMatch(
      /1 cut pass in the window/,
    );
  });

  // The reproduced fabrication: a legacy completed pair (`start` + lag row,
  // synthetic — the current writer's `finally` always lands a finish, so a
  // lag with no finish only exists in pre-finish-receipt logs) sharing one
  // session with a modern refused triple. Each pass holds its own close —
  // the lag row closes the legacy pass, the finish closes the refused one —
  // so the window claims nothing. A rule that nets lag rows against ALL
  // finishes instead of COMPLETED ones makes the refusal's finish consume
  // the lag's surplus and prints a lost pass that never happened: killing
  // the lag term back to `lag − finishes` dies on the first assertion. The
  // control adds the bare start that IS a cut: exactly one, never two.
  test("a legacy lag row and a refusal finish close different passes", () => {
    const h = captureHealth(
      [
        heartbeat,
        start(5_000, "ses_b"),
        lag(4_999, "ses_b"),
        start(3_000, "ses_b"),
        refused(2_950, "ses_b", "request_timeout"),
        finish(2_900, "ses_b", "request_timeout"),
      ],
      30,
      nowMs,
    );
    expect(h.cutPasses).toBeUndefined();
    expect(captureLines(h)).toEqual([
      "  auto-capture: on, last outcome request_timeout, 0 rows, 1 refused",
    ]);
    const control = captureHealth(
      [
        heartbeat,
        start(5_000, "ses_b"),
        lag(4_999, "ses_b"),
        start(3_000, "ses_b"),
        refused(2_950, "ses_b", "request_timeout"),
        finish(2_900, "ses_b", "request_timeout"),
        start(2_000, "ses_b"),
      ],
      30,
      nowMs,
    );
    expect(control.cutPasses).toBe(1);
    expect(captureLines(control)).toEqual([
      "  auto-capture: on, last fired 48m ago, 0 rows, 1 refused — 1 cut pass in the window (started, no completion)",
    ]);
  });

  // The missed class: a pre-finish-receipt started-and-threw pair (`start` +
  // refused, no finish — the finish receipt did not exist yet; synthetic via
  // the row builders above) plus one modern completed triple, in ONE
  // session. The refusal rode no finish, so refusals in surplus of
  // non-completed finishes must close too; a rule premising "every refusal
  // rides a finish or has no start" — any surplus-of-refusals term dropped,
  // or option (a) as sketched — counts one fabricated cut here. Green while
  // its split twin below is green in every reading is the point: the two
  // fixtures together pin session-boundary agreement.
  test("a legacy refusal and a modern completion in one session claim no cut", () => {
    const h = captureHealth(
      [
        heartbeat,
        start(5_000, "ses_b"),
        refused(4_999, "ses_b", "capture_threw"),
        start(3_000, "ses_b"),
        lag(2_999, "ses_b"),
        finish(2_900, "ses_b", "completed"),
      ],
      30,
      nowMs,
    );
    expect(h.cutPasses).toBeUndefined();
    expect(captureLines(h)).toEqual([
      "  auto-capture: on, last outcome completed, 0 rows, 1 refused",
    ]);
  });

  // Internal consistency: the same passes as the fixture above, split into
  // two sessions — each session's own evidence already closes its start, so
  // the split store claims nothing under any rule. If the co-located shape
  // claims a cut while this one does not, the count depends on session
  // boundaries it must not depend on.
  test("the same passes split across two sessions claim the same cut as together", () => {
    const h = captureHealth(
      [
        heartbeat,
        start(5_000, "ses_a"),
        refused(4_999, "ses_a", "capture_threw"),
        start(3_000, "ses_b"),
        lag(2_999, "ses_b"),
        finish(2_900, "ses_b", "completed"),
      ],
      30,
      nowMs,
    );
    expect(h.cutPasses).toBeUndefined();
    expect(captureLines(h)).toEqual([
      "  auto-capture: on, last outcome completed, 0 rows, 1 refused",
    ]);
  });

  // Boundary: a modern refused triple plus a bare start — the refusal is
  // closed by its own finish, the bare start is the one cut. Under every
  // rule under review this is 1; it pins that the surplus terms never
  // credit a refusal twice.
  test("a refused triple and a bare start claim one cut", () => {
    const h = captureHealth(
      [
        heartbeat,
        start(3_000, "ses_b"),
        refused(2_950, "ses_b", "request_timeout"),
        finish(2_900, "ses_b", "request_timeout"),
        start(2_000, "ses_b"),
      ],
      30,
      nowMs,
    );
    expect(h.cutPasses).toBe(1);
    expect(captureLines(h)).toEqual([
      "  auto-capture: on, last fired 48m ago, 0 rows, 1 refused — 1 cut pass in the window (started, no completion)",
    ]);
  });

  // Two modern thrown triples plus one legacy started-and-threw pair
  // (synthetic pair, as above): three starts, two finishes, three refusals,
  // no completion. Every start is closed — two by their finishes, one by
  // the refusal in surplus of non-completed finishes — so the window claims
  // nothing. Dropping the refusal-surplus term (or the completed-kind
  // split) leaves one fabricated cut; this fixture dies on either mutation.
  test("two thrown finishes and a legacy refusal pair claim no cut", () => {
    const h = captureHealth(
      [
        heartbeat,
        start(5_000, "ses_b"),
        refused(4_990, "ses_b", "capture_threw"),
        start(3_000, "ses_b"),
        refused(2_990, "ses_b", "request_timeout"),
        finish(2_980, "ses_b", "request_timeout"),
        start(2_000, "ses_b"),
        refused(1_990, "ses_b", "request_timeout"),
        finish(1_980, "ses_b", "request_timeout"),
      ],
      30,
      nowMs,
    );
    expect(h.cutPasses).toBeUndefined();
    expect(captureLines(h)).toEqual([
      "  auto-capture: on, last outcome request_timeout, 0 rows, 3 refused",
    ]);
  });
});

// A capture the plugin disabled itself must reach the human report as the
// plugin's own decision. The heartbeat is the channel the reader treats as
// authoritative for configured state, so the cause rides there — a
// report-side guess would have to contradict it.
describe("captureHealth self-disabled state", () => {
  const now = new Date().toISOString();
  const disabled = formatLine({
    ev: "plugin_load",
    ts: now,
    capture: "unverified_host_lifetime",
  });

  test("the reader keeps the plugin's own cause", () => {
    expect(captureHealth([disabled]).state).toBe("unverified_host_lifetime");
  });

  test("the report names the cause and never blames the switch", () => {
    const lines = captureLines(captureHealth([disabled]));
    expect(lines).toEqual([
      "  auto-capture: unverified_host_lifetime — the plugin disabled capture because the host shutdown contract could not be verified; this is not your autoCapture setting, and tools, recall and injection remain available",
    ]);
    expect(lines.join("\n")).not.toContain("captureOnCompact");
    expect(lines.join("\n")).not.toContain("(autoCapture: false)");
  });

  test("every declared self-disable cause has its own rendering", () => {
    // Enumeration over the shared list, the way the drop codes are checked:
    // a cause added without a rendering falls through to the `unknown` rung
    // and accuses another plugin version of writing a state this build
    // defines, or silently reuses a sibling cause's line. Heartbeat in, state
    // parsed, line rendered — the whole round trip must name the cause.
    const anotherVersion =
      "  auto-capture: unknown — the newest plugin_load heartbeat names a capture state this build cannot recognize (another plugin version wrote it)";
    const rendered = CAPTURE_DISABLED_REASONS.map((reason) => {
      const h = captureHealth([
        formatLine({ ev: "plugin_load", ts: now, capture: reason }),
      ]);
      expect(h.state).toBe(reason);
      const lines = captureLines(h);
      expect(lines).toHaveLength(1);
      const line = lines[0] ?? "";
      expect(line).toContain(reason);
      expect(line).not.toBe(anotherVersion);
      return line;
    });
    expect(new Set(rendered).size).toBe(CAPTURE_DISABLED_REASONS.length);
  });

  test("a heartbeat naming an unrecognized state admits it loaded", () => {
    // Old and new copies share evidence files: an unrecognized state must
    // not claim the plugin never loaded here.
    expect(
      captureLines(
        captureHealth([
          formatLine({ ev: "plugin_load", ts: now, capture: "on_fuse" }),
        ]),
      ),
    ).toEqual([
      "  auto-capture: unknown — the newest plugin_load heartbeat names a capture state this build cannot recognize (another plugin version wrote it)",
    ]);
    expect(captureLines(captureHealth([]))).toEqual([
      "  auto-capture: unknown — no plugin_load heartbeat in the evidence files (plugin never loaded here?)",
    ]);
    // The converse: a heartbeat that wrote NO capture value names no state,
    // so it must not be reported as a state another version wrote. Absence of
    // a name keeps the honest claim, whether the key is empty or missing
    // (the two shapes a truncated or older writer leaves behind).
    expect(
      captureLines(
        captureHealth([
          formatLine({ ev: "plugin_load", ts: now, capture: "" }),
        ]),
      ),
    ).toEqual([
      "  auto-capture: unknown — no plugin_load heartbeat in the evidence files (plugin never loaded here?)",
    ]);
    expect(captureLines(captureHealth([`ev=plugin_load ts=${now}`]))).toEqual([
      "  auto-capture: unknown — no plugin_load heartbeat in the evidence files (plugin never loaded here?)",
    ]);
  });
});

// A host-queue loss answers "what was lost": the reader keeps the newest
// drop's CODE (not just its timestamp), and every code in the shared list
// renders its own line, riding alongside the alive line rather than joining
// the inertness ladder.
describe("captureHealth host drop reasons", () => {
  const nowMs = Date.now();
  const at = (min: number) => new Date(nowMs - min * 60_000).toISOString();
  const heartbeat = formatLine({
    ev: "plugin_load",
    ts: at(120),
    capture: "on",
  });
  const drop = (ts: string, reason: string) =>
    formatLine({ ev: "auto_capture_skipped", ts, session: "ses_a", reason });
  const lag = (ts: string) =>
    formatLine({
      ev: "capture_lag",
      ts,
      session: "ses_a",
      outcome: "empty",
      model: "fake/model",
    });

  test("every declared drop reason has its own rendering", () => {
    // Enumeration over the shared list: a code added without a rendering
    // fails here instead of borrowing a stranger's line.
    const rendered = CAPTURE_DROP_REASONS.map((reason) => {
      const lines = captureLines(
        captureHealth([heartbeat, drop(at(10), reason)], 30, nowMs),
      );
      const line = lines.at(-1) ?? "";
      expect(line).toContain(reason);
      return line;
    });
    expect(new Set(rendered).size).toBe(CAPTURE_DROP_REASONS.length);
  });

  test("an ordinary skip is never an overflow", () => {
    // `auto_capture_skipped` is shared with the core's ordinary skips;
    // one of them is what the quietest healthy turn writes.
    const h = captureHealth(
      [heartbeat, drop(at(10), "transcript_too_thin")],
      30,
      nowMs,
    );
    expect(h.lastDropped).toBeUndefined();
    expect(captureLines(h)).toEqual([
      "  auto-capture: ARMED BUT NEVER FIRED — capture is on, no capture pass or completion evidence in the last 30d",
    ]);
  });

  test("the newest drop wins and rides alongside the alive line", () => {
    const h = captureHealth(
      [
        heartbeat,
        drop(at(20), "queue_full"),
        lag(at(15)),
        drop(at(10), "host_shutdown"),
      ],
      30,
      nowMs,
    );
    expect(h.lastDropped).toEqual({ at: at(10), reason: "host_shutdown" });
    const lines = captureLines(h);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("on, last fired");
    expect(lines[1]).toBe(
      "  auto-capture: host_shutdown — host shutdown dropped queued turns before a pass began; last lost 10m ago",
    );
  });

  test("a host_shutdown finish receipt stays a terminal outcome, not a drop", () => {
    // The same code means a cancelled request on `auto_capture_finish`;
    // keying renderings by event and code is what keeps one from lying.
    const h = captureHealth(
      [
        heartbeat,
        formatLine({
          ev: "auto_capture_finish",
          ts: at(5),
          session: "ses_a",
          reason: "host_shutdown",
        }),
      ],
      30,
      nowMs,
    );
    expect(h.lastDropped).toBeUndefined();
    const lines = captureLines(h);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("last outcome host_shutdown");
  });

  test("a quiet saturation names the loss beside the inert verdict", () => {
    expect(
      captureLines(
        captureHealth([heartbeat, drop(at(10), "queue_full")], 30, nowMs),
      ),
    ).toEqual([
      "  auto-capture: ARMED BUT NEVER FIRED — capture is on, no capture pass or completion evidence in the last 30d",
      "  auto-capture: queue_full — the capture queue was full, so a delivered turn was dropped before a pass began; last lost 10m ago",
    ]);
  });

  // The loss line is appended once, AFTER the ladder, so no rung can swallow
  // it. These are the two rungs that used to print nothing about a real loss:
  // a heartbeat blaming the user's switch, and a window with no heartbeat at
  // all — both reachable when the saturated session and the reporting one are
  // different sessions sharing one evidence file.
  test("a loss outranks a switch-blaming rung", () => {
    const off = formatLine({ ev: "plugin_load", ts: at(120), capture: "off" });
    expect(
      captureLines(captureHealth([off, drop(at(10), "queue_full")], 30, nowMs)),
    ).toEqual([
      "  auto-capture: off (autoCapture: false)",
      "  auto-capture: queue_full — the capture queue was full, so a delivered turn was dropped before a pass began; last lost 10m ago",
    ]);
  });

  test("a skip-only window keeps its verdict and names the loss", () => {
    expect(
      captureLines(captureHealth([drop(at(10), "queue_full")], 30, nowMs)),
    ).toEqual([
      "  auto-capture: unknown — no plugin_load heartbeat in the evidence files (plugin never loaded here?)",
      "  auto-capture: queue_full — the capture queue was full, so a delivered turn was dropped before a pass began; last lost 10m ago",
    ]);
  });
});

describe("captureHealth provider-refusal terminals", () => {
  const nowMs = Date.now();
  const at = (sec: number) => new Date(nowMs - sec * 1000).toISOString();
  const heartbeat = formatLine({
    ev: "plugin_load",
    ts: at(120),
    capture: "on",
  });
  const refused = (sec: number, session: string, reason: string) =>
    formatLine({ ev: "auto_capture_refused", ts: at(sec), session, reason });
  const start = (sec: number, sid: string) =>
    formatLine({
      ev: "auto_capture_start",
      ts: at(sec),
      sid,
      trigger: "turn",
    });

  test("every declared refusal reason has its own rendering", () => {
    // Enumeration over the shared list: a code added without a rendering
    // fails here instead of borrowing a stranger's line.
    const rendered = CAPTURE_REFUSAL_REASONS.map((reason) => {
      const lines = captureLines(
        captureHealth([heartbeat, refused(10, "ses_a", reason)], 30, nowMs),
      );
      const line = lines.at(-1) ?? "";
      expect(line).toContain(reason);
      return line;
    });
    expect(new Set(rendered).size).toBe(CAPTURE_REFUSAL_REASONS.length);
  });

  for (const reason of CAPTURE_REFUSAL_REASONS) {
    test(`${reason} keeps earlier cut passes alongside the provider advice`, () => {
      const render = (...cuts: string[]) =>
        captureLines(
          captureHealth(
            [
              heartbeat,
              ...cuts,
              start(20, "refused"),
              refused(10, "refused", reason),
            ],
            30,
            nowMs,
          ),
        );
      const [advice] = render();
      expect(advice).toContain(reason);
      expect(advice).not.toContain("cut pass");
      expect(render(start(40, "a"))).toEqual([
        `${advice} — 1 cut pass in the window (started, no completion)`,
      ]);
      expect(render(start(40, "a"), start(30, "b"))).toEqual([
        `${advice} — 2 cut passes in the window (started, no completion)`,
      ]);
    });
  }

  test("a queue loss stays separate from a refusal and its cut count", () => {
    const health = captureHealth(
      [
        heartbeat,
        start(30, "a"),
        refused(20, "b", "rate_limited"),
        formatLine({
          ev: "auto_capture_skipped",
          ts: at(10),
          session: "c",
          reason: "queue_full",
        }),
      ],
      30,
      nowMs,
    );
    const lines = captureLines(health);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("rate_limited");
    expect(lines[0]).toContain("1 cut pass in the window");
    expect(lines[1]).toContain("queue_full");
    expect(lines[1]).not.toContain("cut pass");
  });

  const permanentCauses = {
    quota_exhausted: "the model's quota is exhausted",
    auth_failed: "the provider would not accept the credentials",
    model_unavailable: "the model is not available",
  };

  test("permanent refusal reasons match the suspension cases", () => {
    expect(Object.keys(permanentCauses).sort()).toEqual(
      [...PERMANENT_REFUSAL_REASONS].sort(),
    );
  });

  for (const [reason, cause] of Object.entries(permanentCauses)) {
    test(`${reason} stops attempts until the session model changes`, () => {
      const lines = captureLines(
        captureHealth([heartbeat, refused(10, "ses_a", reason)], 30, nowMs),
      );
      expect(lines).toEqual([
        `  auto-capture: ${reason} — capture is off for this session because the provider refused the call: ${cause}; attempts stop until the session's model changes`,
      ]);
      expect(lines[0]).not.toMatch(
        /back(s|ing)? off|retr(y|ies)|permanent|never/i,
      );
    });
  }

  test("rate_limited promises a retry after backoff", () => {
    const lines = captureLines(
      captureHealth(
        [heartbeat, refused(10, "ses_a", "rate_limited")],
        30,
        nowMs,
      ),
    );
    expect(lines).toEqual([
      "  auto-capture: rate_limited — the provider rate-limited the capture call; capture backs off for a window and retries rather than suspending for the session",
    ]);
    expect(lines[0]).not.toMatch(
      /attempts stop|capture is off|suspended|never|not retry/i,
    );
  });

  test("a refusal terminal replaces the outcome line with the suspension", () => {
    const h = captureHealth(
      [heartbeat, refused(10, "ses_a", "quota_exhausted")],
      30,
      nowMs,
    );
    expect(h.lastTerminal).toEqual({ at: at(10), reason: "quota_exhausted" });
    const lines = captureLines(h);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("capture is off for this session");
    expect(lines[0]).not.toContain("last outcome");
  });

  test("a refusal older than a newer start does not suspend the display", () => {
    // The recency guard the generic terminal line uses: a pass that started
    // after the refusal — a resumed model, or another session's healthy
    // pass — outranks the suspension.
    const h = captureHealth(
      [heartbeat, refused(20, "ses_a", "quota_exhausted"), start(5, "ses_a")],
      30,
      nowMs,
    );
    const lines = captureLines(h);
    expect(lines.join("\n")).not.toContain("capture is off");
    expect(lines.join("\n")).toContain("1 refused");
  });
});

// Counts restated from a scan that hit the corpus cap describe a partial
// corpus, so the status line must carry that fact beside the counts.
describe("auto-capture corpus caveat", () => {
  const now = new Date().toISOString();
  const heartbeat = formatLine({ ev: "plugin_load", ts: now, capture: "on" });
  const scan = (capped: boolean, candidates: number, tracked = true) =>
    formatLine({
      ev: "auto_capture_scan",
      ts: now,
      session: "s1",
      trigger: "idle",
      candidates,
      files: tracked ? 242 : 0,
      bytes: tracked ? 2111445 : 0,
      ms: tracked ? 97 : 0,
      tracked,
      capped,
      verdicts: 0,
      restatements: 0,
    });
  const activity = [
    formatLine({
      ev: "auto_capture_promoted",
      ts: now,
      session: "s1",
      row: "t1",
    }),
    formatLine({
      ev: "auto_capture_promoted",
      ts: now,
      session: "s1",
      row: "t2",
    }),
    formatLine({
      ev: "auto_capture_promoted",
      ts: now,
      session: "s1",
      row: "t3",
    }),
    formatLine({
      ev: "auto_capture_refused",
      ts: now,
      session: "s1",
      reason: "gate",
    }),
  ];
  const render = (scanLines: string[]) =>
    captureLines(captureHealth([heartbeat, ...scanLines, ...activity])).join(
      "\n",
    );

  test("a capped scan pass appends the caveat; every corpus-reading scan pass counts in the denominator", () => {
    const text = render([scan(true, 2), scan(false, 2)]);
    expect(text).toContain("auto-capture: on");
    expect(text).toContain(
      "— corpus truncated on 1/2 scan passes; scan restatements are a floor and rows an upper bound over a partial corpus",
    );
  });

  test("an all-uncapped scan window renders no caveat", () => {
    const text = render([scan(false, 2)]);
    expect(text).toContain("auto-capture: on");
    expect(text).not.toContain("corpus truncated");
  });

  test("a window with no scan line renders no caveat and claims no truncation", () => {
    const text = render([]);
    expect(text).toContain("auto-capture: on");
    expect(text).not.toContain("corpus truncated");
  });

  test("a window of tracked=false passes renders no truncation claim", () => {
    const text = render([scan(false, 3, false)]);
    expect(text).toContain("auto-capture: on");
    expect(text).not.toContain("corpus truncated");
  });

  test("a pass that read no corpus enters neither pass count", () => {
    const h = captureHealth([
      heartbeat,
      scan(true, 2),
      scan(false, 3, false),
      ...activity,
    ]);
    expect(h.passes).toBe(1);
    expect(h.cappedPasses).toBe(1);
  });
});

describe("windowLines / attributionLines", () => {
  test("memory slice is bounded and shown against the budget", () => {
    const lines = windowLines(payload()).join("\n");
    expect(lines).toContain("70c ≈ 18 tok");
    expect(lines).toContain("6% of the 1200c inject budget");
    // 42900 prompt tok sent, 96% from cache
    expect(lines).toContain("≈ 42.9k prompt tok");
    expect(lines).toContain("96% of that prompt from cache");
    expect(lines).toContain("epochs whose bytes moved  1 this session");
  });

  test("no measurement yet degrades honestly, never 0%", () => {
    const lines = windowLines(payload({ measured: null })).join("\n");
    expect(lines).toContain("not measured yet");
    expect(lines).not.toContain("0% of it");
  });

  test("zero byte changes does not claim provider cache success", () => {
    const noBust = payload();
    noBust.stats = { ...noBust.stats!, invalidations: 0 };
    expect(windowLines(noBust).join("\n")).toContain(
      "memory-section bytes have not moved",
    );
  });

  test("cache wording distinguishes byte-moving epochs from provider cost", () => {
    const text = cacheLines(payload()).join("\n");
    expect(text).toContain("epochs whose bytes moved  1 this session");
    expect(text).toContain("not provider cache misses");
    expect(text).not.toContain("cache busts");
    expect(text).not.toContain("re-bills the whole history");
    expect(cacheLines(payload({ measured: null })).join("\n")).toContain(
      "byte history only",
    );
  });

  test("attributionLines with no refs explains there is nothing to attribute", () => {
    const lines = attributionLines(
      payload({
        attribution: {
          commandSaves: 0,
          commandsMatched: 0,
          pathsCited: 0,
          pathsReRead: 0,
          pathsSkipped: 0,
          readsTotal: 0,
          readsNotCovered: 0,
        },
      }),
    ).join("\n");
    expect(lines).toContain("cited no file paths or commands yet");
  });
});

function seedEvidence(
  day: string,
  rows: { ts: string; sid: string; reason: string; noise?: boolean }[],
) {
  mkdirSync(evidenceDir(), { recursive: true });
  const lines = rows.map((r) =>
    formatLine(
      r.noise
        ? { ev: "write_promoted", ts: r.ts, sid: r.sid }
        : {
            ev: "write_blocked",
            ts: r.ts,
            sid: r.sid,
            gate: 4,
            reason: r.reason,
            chain: "c",
          },
    ),
  );
  writeFileSync(join(evidenceDir(), `${day}.logfmt`), lines.join("\n") + "\n");
}

async function poll<T>(
  fn: () => Promise<T | null>,
  tries = 100,
): Promise<T | null> {
  for (let i = 0; i < tries; i++) {
    const v = await fn();
    if (v) return v;
    await Bun.sleep(10);
  }
  return null;
}

describe("memory_status tool + epoch wiring", () => {
  test("the session panel counts skipped rows and missing content separately", async () => {
    writeFileSync(
      join(memoryRoot(), `${dateStr()}.logfmt`),
      "ts=2026-01-01T00:00:00Z type=learning scope=build\ntype=learning scope=build\n",
    );
    const epochs = createInjectionEpochs({
      budget: 1200,
      frontierBudget: 3600,
      measuredTurns: new Map(),
      noteHits: async () => {},
    });
    await epochs.prompt("damaged", "build command");
    expect((await epochs.buildPayload("damaged"))?.store).toMatchObject({
      malformed: 1,
      missingContent: 1,
    });
  });

  test("chat and epoch summaries retain the same mixed-repository totals", async () => {
    const repoA = join(root, "repo-a"),
      repoB = join(root, "repo-b");
    mkdirSync(repoA);
    mkdirSync(repoB);
    const ids = [
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:01.000Z",
      "2026-01-01T00:00:02.000Z",
      "2026-01-01T00:00:03.000Z",
    ];
    const rows = [
      {
        ts: ids[0],
        scope: "build",
        status: "open",
        repo: resolveRepo(repoA).key,
      },
      {
        ts: ids[1],
        scope: "deploy",
        status: "settled",
        repo: resolveRepo(repoB).key,
      },
      {
        ts: ids[2],
        scope: "retired",
        superseded_by: ids[0],
        repo: resolveRepo(repoA).key,
      },
      { ts: ids[3], scope: "blocked", repo: resolveRepo(repoB).key },
    ];
    writeFileSync(
      join(memoryRoot(), `${dateStr()}.logfmt`),
      rows
        .map((r) =>
          formatLine({
            type: "learning",
            content: "remember the build command",
            ...r,
          }),
        )
        .join("\n") + "\n",
    );
    await addBlock(ids[3], "fixture block");
    const usedAt = new Date().toISOString();
    const bothRows = [ids[0], ids[1]].join(",");
    writeFileSync(
      hitsFile(),
      formatLine({
        ev: "memory_used",
        ts: usedAt,
        src: "recall",
        sid: "summary",
        mem: `[${bothRows}]`,
        turn: 1,
        turnKey: "turn-1",
      }) +
        "\n" +
        formatLine({
          ev: "gate_outcome",
          ts: new Date(Date.parse(usedAt) + 1).toISOString(),
          sid: "summary",
          turn: 1,
          turnKey: "turn-1",
          outcome: "clean",
          cmd: "test",
        }) +
        "\n",
    );
    const p = await loadPlugin(repoA);
    try {
      bindSessionProvisional("summary", repoA);
      const epochs = createInjectionEpochs({
        budget: 1200,
        frontierBudget: 3600,
        measuredTurns: new Map(),
        noteHits: async () => {}, // keep the fixture's recorded-use history fixed
      });
      await epochs.prompt("summary", "build command");
      const status = await epochs.buildPayload("summary");
      expect(status?.store).toEqual({
        active: 2,
        superseded: 1,
        open: 1,
        scopes: 2,
        malformed: 0,
        neverRetrieved: 0,
        ledgerSince: usedAt,
      });
      const report = await p.tools.memory_status.execute(
        {},
        { sessionID: "summary" },
      );
      expect(report.content).toContain(
        "2 active · 1 superseded · 1 open · 2 scopes",
      );
      expect(report.content).toContain("never retrieved 0 (0%)");
      expect(report.content).toContain("outcome-linked 2 rides over 2 rows");
      expect(report.content).toContain(`${ids[0]} used=1 clean=1`);
      expect(report.content).not.toContain(ids[1]!);
      expect(report.content).toContain(
        "outcome writes dropped for this store by this process: 0",
      );
    } finally {
      await p.cleanup();
      resetSessionScopes();
    }
  });

  test("reports an outcome write lost in this store", async () => {
    const plugin = await loadPlugin(root);
    try {
      mkdirSync(hitsFile());
      expect(await recordOutcome("drop", 1, "FAIL", "test")).toBe(false);
      rmdirSync(hitsFile());
      const report = await plugin.tools.memory_status.execute({});
      expect(report.content).toContain(
        "outcome writes dropped for this store by this process: 1",
      );
    } finally {
      await plugin.cleanup();
    }
  });

  test("memory_status counts consolidation clusters and mutates no store bytes", async () => {
    const plugin = await loadPlugin(root);
    try {
      await appendMemory({
        type: "learning",
        scope: "build",
        status: "settled",
        content:
          "the arm64 build box compiles the flimflam pipeline with bun build and no extra flags",
      });
      await appendMemory({
        type: "learning",
        scope: "build",
        status: "settled",
        content:
          "the arm64 build box compiles the flimflam pipeline with bun build without extra flags at all",
      });
      const storedBytes = async () =>
        (await memoryFiles()).map((path) => [path, readFileSync(path)]);
      const before = await storedBytes();
      expect(before.length).toBeGreaterThan(0);
      const report = await plugin.tools.memory_status.execute({});
      expect(report.content).toContain(
        "consolidation  1 cluster · 0 provable · 1 unmeasured",
      );
      expect(await storedBytes()).toEqual(before);
    } finally {
      await plugin.cleanup();
    }
  });

  test("a reopened store reports a ride followed by two checks on the same turn", async () => {
    const sessionID = "outcome-integration";
    const plugin = await loadPlugin(process.cwd());
    try {
      await appendMemory({
        type: "pattern",
        scope: "build",
        content: "run bun test from the repo root to execute the suite",
        status: "settled",
      });
      await plugin.sessionHooks.prompt!({
        sessionID,
        prompt: { text: "how do I run bun test" },
      });
      for (const output of ["test failed", "passed"]) {
        await plugin["tool.execute.after"](
          {
            sessionID,
            tool: "bash",
            callID: output,
            args: { command: "bun test" },
          },
          { output },
        );
      }
    } finally {
      await plugin.cleanup();
    }
    const reopened = await loadPlugin(process.cwd());
    try {
      const report = await reopened.tools.memory_status.execute(
        {},
        { sessionID },
      );
      expect(report.content).toContain("1 failed row/turns");
      expect(report.content).toContain("used=1 clean=0 fail_after=1 unknown=0");
      const checks = readFileSync(hitsFile(), "utf8")
        .split("\n")
        .filter((line) => line.includes("ev=gate_outcome"));
      expect(checks).toHaveLength(2);
      expect(checks[0]).toContain("outcome=fail");
      expect(checks[1]).toContain("outcome=clean");
    } finally {
      await reopened.cleanup();
    }
  });

  test("fresh process: reports no epoch; a prompt creates the epoch AND status.json", async () => {
    const p = await loadPlugin(process.cwd());
    const first = await p.tools.memory_status!.execute({});
    expect(first.content).toContain("no epoch yet");

    await appendMemory({
      type: "pattern",
      scope: "build",
      content: "run bun test from the repo root to execute the suite",
      status: "settled",
    });
    // Drive the real prompt hook: this is what recomputes the frozen epoch.
    await p.sessionHooks["prompt"]!({
      sessionID: "ses_status",
      prompt: { text: "how do I run bun test" },
    });

    // per-session hand-off exists with the injected block
    const s = await readStatus("ses_status");
    expect(s?.sessionID).toBe("ses_status");
    expect(s?.block).toContain("run bun test");
    expect(s?.recomputes).toBeGreaterThanOrEqual(1);

    // second prompt with unchanged store AND unchanged text: NO recompute
    // (cache-safe epoch: the pre-check matches version and prompt).
    const before = (await readStatus())!.recomputes;
    await p.sessionHooks["prompt"]!({
      sessionID: "ses_status",
      prompt: { text: "how do I run bun test" },
    });
    expect((await readStatus())!.recomputes).toBe(before);

    // A new prompt that matches nothing re-scores and MOVES the block
    // a recompute with reason=prompt_reveal is recorded, because the
    // bytes the provider caches actually changed.
    await p.sessionHooks["prompt"]!({
      sessionID: "ses_status",
      prompt: { text: "and again" },
    });
    const after = await readStatus();
    expect(after!.recomputes).toBe(before + 1);
    expect(after!.reason).toBe("prompt_reveal");
    expect(after!.block).toBe("");
  });

  test("injections count at the decision; message.updated lands measured + flush", async () => {
    const p = await loadPlugin(process.cwd());
    await appendMemory({
      type: "pattern",
      scope: "build",
      content: "run bun test from the repo root to execute the suite",
      status: "settled",
    });
    await p.sessionHooks["prompt"]!({
      sessionID: "ses_m",
      prompt: { text: "how do I run bun test" },
    });
    // Two provider requests through the injection decision.
    const delivered = [{ system: [] as string[] }, { system: [] as string[] }];
    for (const output of delivered) {
      await p["experimental.chat.system.transform"](
        { sessionID: "ses_m" },
        output,
      );
    }
    const knowledge = delivered.map((output, request) => {
      const block = output.system.find((part) =>
        part.startsWith("## Relevant durable memory"),
      );
      if (block === undefined)
        throw new Error(
          `provider request ${request + 1} did not receive its durable memory block`,
        );
      return block;
    });
    for (const block of knowledge)
      expect(block).toContain(
        "run bun test from the repo root to execute the suite",
      );
    const expectedChars = knowledge.reduce(
      (sum, block) => sum + block.length,
      0,
    );
    // Measured usage arrives on the event bus (measured listener is default-on).
    p.capture.events.push({
      type: "message.updated",
      properties: {
        info: {
          id: "msg_1",
          role: "assistant",
          sessionID: "ses_m",
          tokens: {
            input: 300,
            output: 50,
            reasoning: 0,
            cache: { read: 41200, write: 1400 },
          },
        },
      },
    });
    const s = await poll(() =>
      readStatus("ses_m").then((r) => (r?.measured ? r : null)),
    );
    expect(s?.measured?.read).toBe(41200);
    expect(s?.stats?.requests).toBe(2);
    expect(s?.stats?.cumChars).toBe(expectedChars);
    expect(s?.stats?.epochRequests).toBe(2);

    // The tool (in-process truth) renders the same receipts for this session.
    await p["tool.execute.before"]({
      sessionID: "ses_m",
      callID: "C1",
      tool: "memory_status",
    });
    const rep = await p.tools.memory_status!.execute({});
    expect(rep.content).toContain(
      "41.2k/42.9k prompt tok served from cache (96%)",
    );
    expect(rep.content).toContain("2 request(s)");

    p.capture.events.close();
    await p.cleanup();
  });

  test("2.x message.updated data envelope lands measured usage", async () => {
    const p = await loadPlugin(process.cwd());
    await appendMemory({
      type: "pattern",
      scope: "build",
      content: "run bun test from the repo root to execute the suite",
      status: "settled",
    });
    const promptHook = p.sessionHooks.prompt;
    if (!promptHook) throw new Error("prompt hook not registered");
    await promptHook({
      sessionID: "ses_data",
      prompt: { text: "how do I run bun test" },
    });
    p.capture.events.push({
      type: "message.updated",
      data: {
        info: {
          id: "msg_data",
          role: "assistant",
          sessionID: "ses_data",
          tokens: {
            input: 250,
            output: 40,
            reasoning: 0,
            cache: { read: 9000, write: 750 },
          },
        },
      },
    });

    const s = await poll(() =>
      readStatus("ses_data").then((r) => (r?.measured ? r : null)),
    );
    expect(s?.measured).toEqual(
      expect.objectContaining({ input: 250, read: 9000, write: 750 }),
    );
    await p.cleanup();
  });

  test("session.usage.updated (v2 host) lands measured usage", async () => {
    const p = await loadPlugin(process.cwd());
    await appendMemory({
      type: "pattern",
      scope: "build",
      content: "run bun test from the repo root to execute the suite",
      status: "settled",
    });
    await p.sessionHooks.prompt!({
      sessionID: "ses_usage",
      prompt: { text: "how do I run bun test" },
    });
    // Real v2.0.26 shape: usage on session.usage.updated, no message.updated.
    p.capture.events.push({
      type: "session.usage.updated",
      data: {
        sessionID: "ses_usage",
        cost: 0,
        tokens: {
          input: 5,
          output: 15,
          reasoning: 0,
          cache: { read: 8507, write: 0 },
        },
      },
    });
    const s = await poll(() =>
      readStatus("ses_usage").then((r) => (r?.measured ? r : null)),
    );
    expect(s?.measured).toEqual(
      expect.objectContaining({ input: 5, read: 8507, write: 0 }),
    );
    await p.cleanup();
  });

  test("a non-assistant message.updated is ignored", async () => {
    const p = await loadPlugin(process.cwd());
    await appendMemory({
      type: "pattern",
      scope: "build",
      content: "run bun test from the repo root to execute the suite",
      status: "settled",
    });
    await p.sessionHooks["prompt"]!({
      sessionID: "ses_u",
      prompt: { text: "how do I run bun test" },
    });
    p.capture.events.push({
      type: "message.updated",
      properties: { info: { id: "msg_u", role: "user", sessionID: "ses_u" } },
    });
    await Bun.sleep(60);
    const s = await readStatus("ses_u");
    expect(s?.measured ?? null).toBeNull();
    await p.cleanup();
  });

  test("/memory-report command installs beside /repo-init", async () => {
    await loadPlugin(process.cwd());
    const text = readFileSync(
      join(process.env.OPENCODE_COMMANDS_DIR!, "memory-report.md"),
      "utf8",
    );
    expect(text).toContain("memory_status");
  });
});
