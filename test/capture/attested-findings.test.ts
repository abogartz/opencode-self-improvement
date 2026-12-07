// Attested findings — the write-side lever for empirical findings.
//
// The measured correction this test bank carries: neither run29's nor run30's
// distiller captured the exception taxonomy. The mechanism is deterministic
// NON-SUPPLY plus stochastic agent initiative, not stochastic distillation of
// visible material: run29's probe outputs never reached any capture prompt
// (decodeTranscript keeps only part.text and drops tool parts; session
// narration totals 1850 chars vs prompts of 6277-6288), and run30's taxonomy
// row was the agent's own memory write (ev=write_promoted, absent from every
// auto_capture_start). The findings channel fixes the supply: exception
// observations are extracted at record time from the FULL redacted tool
// output, assembled into a window-filtered prompt block, and a learning row
// citing a finding the tools did not print is refused — the same monotone
// contract the blocker citation gate carries.
//
// Pin groups follow the design record: extractor, window, prompt shape, parse,
// citation gate, and the write-boundary measurement of the skip rule (the
// rule is measured, not changed).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { availabilityIndex } from "../../src/capture/available.ts";
import { parseCandidates } from "../../src/capture/candidates.ts";
import { attestedFindings } from "../../src/capture/policy.ts";
import {
  buildCapturePrompt,
  MAX_FINDING_CITATION_CHARS,
  MAX_FINDING_COMMAND_CHARS,
} from "../../src/capture/prompt.ts";
import {
  afterTool,
  callsFor,
  extractFindings,
  FINDINGS_PER_CALL,
  FINDINGS_SESSION_BUDGET,
  FINDING_MSG_CHARS,
} from "../../src/capture/triggers.ts";
import { resetState, session, setCurrent } from "../../src/core/state.ts";
import { resetCaptureCooldowns, resetSessionModels } from "../../src/index.ts";
import { loadAll } from "../../src/store/files/load.ts";
import { loadPlugin, withTempStore, type LoadedPlugin } from "../harness.ts";
import { removeStore } from "../helpers/remove-store.ts";
import { readEvidenceLog } from "../helpers/logfmt.ts";

// Verbatim run29 probe outputs (run29-t2patch3/django__django-13023.jsonl).
const PROBE1 =
  "{'a': 1} TypeError conversion from dict to Decimal is not supported\n" +
  "[1] ValueError argument must be a sequence of length 3\n" +
  "(1,) ValueError argument must be a sequence of length 3\n" +
  "True 1\n" +
  "b'1' TypeError conversion from bytes to Decimal is not supported\n" +
  "3 3\n";
const PROBE2 =
  "[1] ValueError argument must be a sequence of length 3\n" +
  "[0, 1, 2] ValueError coefficient must be a tuple of digits\n" +
  "{'a': 1} TypeError conversion from dict to Decimal is not supported\n" +
  "<object object at 0xffffb0d102d0> TypeError conversion from object to Decimal is not supported\n" +
  "(1+2j) TypeError conversion from complex to Decimal is not supported\n";
const TRACEBACK =
  'Traceback (most recent call last):\n  File "<string>", line 7, in <module>\n' +
  "ImportError: cannot import name 'DecimalModel' from 'tests.model_fields.models' (/repo/tests/model_fields/models.py)\n";
const PRECEDENT_GREP =
  "1504:        except (decimal.InvalidOperation, TypeError, ValueError):\n" +
  "1620:    except TypeError:\n";

describe("the extractor — record-time exception observations", () => {
  test("probe output records the observations, deduped by type + message prefix", () => {
    // PROBE1 carries the sequence ValueError twice; the key is type + message
    // prefix, so the duplicate collapses but the two TypeErrors (dict, bytes)
    // both survive. A broken dedupe that compares a rendered entry against a
    // keyed string lets duplicates through — measured in the scratch repro.
    expect(extractFindings(PROBE1)).toEqual([
      {
        type: "TypeError",
        msg: "conversion from dict to Decimal is not supported",
      },
      {
        type: "ValueError",
        msg: "argument must be a sequence of length 3",
      },
      {
        type: "TypeError",
        msg: "conversion from bytes to Decimal is not supported",
      },
    ]);
  });

  test("the traceback shape is recorded — the exception at the END of output", () => {
    // The pin that kills any "read it from the stored summary" shortcut: the
    // ledger's 80-char summary truncates this to "ImportEr…" (measured, P3b).
    expect(extractFindings(TRACEBACK)).toEqual([
      {
        type: "ImportError",
        msg: "cannot import name 'DecimalModel' from 'tests.model_fields.models' (/repo/tests/model_fields/models.py)",
      },
    ]);
  });

  test("empty-message findings are refused — the measured grep-quotes-source class", () => {
    // `except TypeError:` yields an empty message run (repro P3). So does a
    // punctuation-only message. Neither is an observation; both are source.
    expect(extractFindings(PRECEDENT_GREP)).toEqual([]);
    expect(extractFindings("TypeError: .")).toEqual([]);
    expect(extractFindings("1620:    except TypeError:\n")).toEqual([]);
  });

  test("distinct messages under one type all survive dedupe", () => {
    // A type-only dedupe collapses these into one; the design's dict/bytes/
    // object/complex pins depend on the message being part of the key.
    const text =
      "TypeError conversion from dict to Decimal is not supported\n" +
      "TypeError conversion from bytes to Decimal is not supported\n" +
      "TypeError conversion from object to Decimal is not supported\n";
    const found = extractFindings(text);
    expect(found.length).toBe(3);
    expect(found.every((f) => f.type === "TypeError")).toBe(true);
    expect(new Set(found.map((f) => f.msg)).size).toBe(3);
  });

  test("the per-call cap is first-N-wins", () => {
    // PROBE2 carries five distinct observations; the cap keeps the first three
    // in output order. The bound is the design's, and it is pinned.
    const found = extractFindings(PROBE2);
    expect(found.length).toBe(FINDINGS_PER_CALL);
    expect(found[0].msg).toBe("argument must be a sequence of length 3");
    expect(found[1].msg).toBe("coefficient must be a tuple of digits");
    expect(found[2].msg).toBe(
      "conversion from dict to Decimal is not supported",
    );
  });

  test("the message run is capped at FINDING_MSG_CHARS", () => {
    const long = `TypeError ${"y".repeat(400)}\n`;
    const found = extractFindings(long);
    expect(found.length).toBe(1);
    expect(found[0].msg.length).toBeLessThanOrEqual(FINDING_MSG_CHARS);
  });

  test("TOTAL: empty text yields no findings", () => {
    expect(extractFindings("")).toEqual([]);
    expect(extractFindings("all done\n3 3\nTrue 1\n")).toEqual([]);
  });
});

describe("afterTool records findings on the ledger", () => {
  let root: string;
  let old: string | undefined;
  beforeEach(() => {
    old = process.env.OPENCODE_MEMORY_DIR;
    root = mkdtempSync(join(tmpdir(), "osi-findings-"));
    process.env.OPENCODE_MEMORY_DIR = root;
    resetState();
  });
  afterEach(() => {
    resetState();
    if (old === undefined) delete process.env.OPENCODE_MEMORY_DIR;
    else process.env.OPENCODE_MEMORY_DIR = old;
    if (dirname(resolve(root)) !== resolve(tmpdir()))
      throw new Error("Unexpected fixture root");
    removeStore(root);
  });

  async function tool(
    sid: string,
    callID: string,
    toolName: string,
    command: string,
    output: string,
    exit = 0,
  ) {
    setCurrent({ sessionID: sid, callID, tool: toolName });
    await afterTool(
      { sessionID: sid, callID, tool: toolName, args: { command } },
      { output, metadata: { exitCode: exit } },
    );
  }

  test("recorded on the full text, not the truncated summary", async () => {
    // The summary the ledger stores is an 80-char head slice; the finding is
    // the full traceback fact. One call, two representations, and only the
    // second carries the fact.
    await tool(
      "f-trace",
      "c1",
      "bash",
      "python -c 'import django ...'",
      TRACEBACK,
      1,
    );
    const rec = callsFor("f-trace")[0];
    expect(rec.summary).toInclude("ImportEr…");
    expect(rec.findings?.length).toBe(1);
    expect(rec.findings?.[0].msg).toInclude(
      "cannot import name 'DecimalModel'",
    );
  });

  test("any tool's output is mined, not a bash/shell whitelist", async () => {
    // Run29's ledger already carried an "execute" probe tool. A whitelist
    // lets a host rename silently escape extraction with no test failing;
    // extraction from any tool output under the bounds closes the class.
    await tool("f-execute", "c1", "execute", "python -c ...", PROBE1);
    const rec = callsFor("f-execute")[0];
    expect(rec.findings?.length).toBe(FINDINGS_PER_CALL);
  });

  test("secrets are redacted before extraction", async () => {
    // Extraction runs on the redacted text only (ADR 0006): the token never
    // rides the finding, and the [redacted] marker does.
    await tool(
      "f-secret",
      "c1",
      "bash",
      "python -c ...",
      "TypeError: token sk-abcdefghij0123456789 is invalid\n",
    );
    const rec = callsFor("f-secret")[0];
    expect(rec.findings?.length).toBe(1);
    expect(rec.findings?.[0].msg).toInclude("[redacted]");
    expect(rec.findings?.[0].msg).not.toInclude("sk-abcdefghij0123456789");
  });

  test("the session budget is first-N-wins", async () => {
    // A pathological resident session cannot grow the findings ledger: ten
    // calls of three distinct findings each stop at the session budget.
    for (let i = 0; i < 10; i++) {
      await tool(
        "f-budget",
        `c${i}`,
        "bash",
        "python -c ...",
        `TypeError exception number ${i} alpha\nTypeError exception number ${i} beta\nTypeError exception number ${i} gamma\n`,
      );
    }
    const s = session("f-budget");
    expect(s.findingsTotal).toBe(FINDINGS_SESSION_BUDGET);
    const recorded = callsFor("f-budget").reduce(
      (n, c) => n + (c.findings?.length ?? 0),
      0,
    );
    expect(recorded).toBe(FINDINGS_SESSION_BUDGET);
  });

  test("clean output records no findings", async () => {
    await tool("f-clean", "c1", "bash", "echo done", "done\n3 3\nTrue 1\n");
    expect(callsFor("f-clean")[0].findings).toBeUndefined();
  });
});

describe("attestedFindings — window and contract", () => {
  const call = (over: Record<string, unknown>) =>
    ({
      call: String(over.call ?? "?"),
      tool: "bash",
      summary: "",
      ts: "2026-01-01T00:00:00.000Z",
      status: "PASS",
      ...over,
    }) as ReturnType<typeof session>["calls"][number];

  const state = (
    calls: ReturnType<typeof session>["calls"],
    turns = 5,
  ): ReturnType<typeof session> =>
    ({
      sid: "ses-findings",
      calls,
      callsTotal: calls.length,
      reDerives: 0,
      findingsTotal: calls.reduce((n, c) => n + (c.findings?.length ?? 0), 0),
      sawEngagement: true,
      sawGateCheck: false,
      lastByTool: new Map(),
      pendingGate: null,
      turns,
      finalized: false,
    }) as ReturnType<typeof session>;

  const finding = (type: string, msg: string) => ({ type, msg });

  test("the window filters by turn, so delta passes do not re-mine", () => {
    const s = state([
      call({
        call: "c1",
        arg: "python -c ...",
        turn: 2,
        findings: [
          finding("TypeError", "conversion from dict is not supported"),
        ],
      }),
    ]);
    expect(attestedFindings(s, 3)).toEqual([]);
    expect(attestedFindings(s, 1)).toHaveLength(1);
  });

  test("an untracked session reports findings — meaningless rather than empty", () => {
    // The turns===0 contract from attestedGateFailures: with no turn tracking
    // the window is meaningless rather than empty, and a policy that quietly
    // stops reporting is the failure mode this file exists to avoid.
    const s = state(
      [
        call({
          call: "c1",
          arg: "python -c ...",
          turn: 0,
          findings: [finding("ValueError", "sequence length mismatch")],
        }),
      ],
      0,
    );
    expect(attestedFindings(s, 0)).toHaveLength(1);
  });

  test("the same finding across calls is mined once per window", () => {
    const s = state([
      call({
        call: "c1",
        turn: 1,
        findings: [
          finding("TypeError", "conversion from dict is not supported"),
        ],
      }),
      call({
        call: "c2",
        turn: 3,
        findings: [
          finding("TypeError", "conversion from dict is not supported"),
        ],
      }),
    ]);
    expect(attestedFindings(s, 0)).toHaveLength(1);
  });

  test("the list is bounded and in ledger order", () => {
    const s = state([
      call({
        call: "c1",
        turn: 1,
        findings: Array.from({ length: 5 }, (_, i) =>
          finding("TypeError", `distinct message number ${i} alpha`),
        ),
      }),
      call({
        call: "c2",
        turn: 2,
        findings: Array.from({ length: 5 }, (_, i) =>
          finding("ValueError", `another distinct message ${i} beta`),
        ),
      }),
    ]);
    const list = attestedFindings(s, 0);
    expect(list.length).toBe(8);
    expect(list[0].finding).toBe("TypeError: distinct message number 0 alpha");
  });

  test("the shape carries the rendered observation and the observing command", () => {
    const s = state([
      call({
        call: "c1",
        arg: "python -c 'from decimal import Decimal'",
        turn: 1,
        findings: [finding("ImportError", "cannot import name 'DecimalModel'")],
      }),
    ]);
    expect(attestedFindings(s, 0)).toEqual([
      {
        finding: "ImportError: cannot import name 'DecimalModel'",
        arg: "python -c 'from decimal import Decimal'",
      },
    ]);
  });
});

describe("the prompt block", () => {
  const RENDERED = [
    {
      observation:
        "TypeError: conversion from dict to Decimal is not supported",
      command: "python -c 'from decimal import Decimal'",
    },
  ];

  test("omitted leaves the prompt byte-identical", () => {
    // The pin: callers that do not know about findings keep today's bytes.
    // Both sides of each pair carry the SAME attested argument — the
    // attested []-vs-omitted difference is that parameter's own contract.
    expect(buildCapturePrompt("transcript body here", 3, "", "", [])).toBe(
      buildCapturePrompt("transcript body here", 3, "", "", [], undefined),
    );
    expect(buildCapturePrompt("t", 3)).toBe(
      buildCapturePrompt("t", 3, "", "", undefined, undefined),
    );
    expect(buildCapturePrompt("t", 3, "", "", ["test — bun test"])).toBe(
      buildCapturePrompt("t", 3, "", "", ["test — bun test"], undefined),
    );
  });

  test("the empty array renders the explicit statement", () => {
    const p = buildCapturePrompt("t", 3, "", "", [], []);
    expect(p).not.toContain("ATTESTED FINDINGS");
    expect(p).toInclude(
      "No exception observations were recorded from this session's tool output",
    );
  });

  test("entries render with the header and the citation rule", () => {
    const p = buildCapturePrompt("t", 3, "", "", [], RENDERED);
    expect(p).toContain("ATTESTED FINDINGS");
    expect(p).toContain("Finding: " + RENDERED[0]!.observation);
    expect(p).toContain("Command excerpt: " + RENDERED[0]!.command);
    expect(p).toContain('"finding"');
    expect(p).toContain("Use only observations from this list.");
  });

  test("containment — the probe needle rides the assembled prompt", () => {
    // Unit-level half of the supply bank's probe pin: the run29 fact is in
    // the prompt bytes when the finding is rendered.
    const p = buildCapturePrompt("t", 3, "", "", [], RENDERED);
    expect(p).toContain("conversion from dict to Decimal is not supported");
  });

  test("worst-case size: 8 max-length entries cannot balloon the block", () => {
    const entries = Array.from({ length: 8 }, () => ({
      observation: "x".repeat(MAX_FINDING_CITATION_CHARS),
      command: "y".repeat(MAX_FINDING_COMMAND_CHARS),
    }));
    const base = buildCapturePrompt("transcript", 3, "", "", []);
    const withBlock = buildCapturePrompt("transcript", 3, "", "", [], entries);
    expect(withBlock.length - base.length).toBeLessThan(3000);
  });
});

describe("parseCandidates carries a finding citation", () => {
  const ROW = {
    type: "learning",
    scope: "decimal",
    content:
      "When a Decimal probe prints a conversion TypeError, avoid passing dict inputs — Decimal() converts from int, float, str and tuples only.",
  };

  test("a learning row with a string finding keeps it", () => {
    const full = {
      ...ROW,
      finding: "TypeError: conversion from dict to Decimal is not supported",
    };
    expect(parseCandidates(JSON.stringify([full]), 3)).toEqual([full]);
  });

  test("invalid explicit citations remain distinguishable from omitted citations", () => {
    for (const finding of [
      42,
      true,
      null,
      {},
      [],
      "",
      "   ",
      "x".repeat(201),
      "TypeError: first line\nsecond line",
    ]) {
      expect(parseCandidates(JSON.stringify([{ ...ROW, finding }]), 3)).toEqual(
        [{ ...ROW, finding: null }],
      );
    }
    expect(parseCandidates(JSON.stringify([ROW]), 3)).toEqual([ROW]);
  });

  test("a non-learning row cannot cite a finding", () => {
    // The two gates stay monotone and independent: `failure` stays
    // blocker-only, `finding` stays learning-only.
    expect(
      parseCandidates(
        JSON.stringify([
          { ...ROW, type: "blocker", finding: "TypeError: x is bad" },
        ]),
        3,
      ),
    ).toEqual([{ ...ROW, type: "blocker" }]);
  });
});

describe("an unattested finding citation is refused, not stored", () => {
  const fixture = withTempStore({ prefix: "osi-finding-" });
  let plugin: LoadedPlugin | undefined;

  beforeEach(() => {
    resetCaptureCooldowns();
    resetSessionModels();
  });
  afterEach(async () => {
    await plugin?.cleanup();
    plugin = undefined;
  });

  /** One session: an edit, the run29 probe output, then the scripted reply. */
  async function capture(
    sid: string,
    lesson: Record<string, unknown>,
    output = PROBE1,
  ) {
    const repo = join(fixture.root, `repo-${sid}`);
    mkdirSync(repo, { recursive: true });
    plugin = await loadPlugin(repo, {
      autoCapture: true,
      captureModel: "fake/model",
    });
    await plugin["tool.execute.after"](
      {
        tool: "edit",
        sessionID: sid,
        callID: `${sid}-edit`,
        args: { filePath: "src/cart.ts" },
      },
      { output: "edited", metadata: {} },
    );
    await plugin["tool.execute.after"](
      {
        tool: "bash",
        sessionID: sid,
        callID: `${sid}-probe`,
        args: { command: "python -c 'from decimal import Decimal ...'" },
      },
      { output, metadata: { exit: 0 } },
    );
    plugin.capture.context.messages = [
      {
        role: "user",
        content:
          "Fix the decimal field so probes of Decimal() behave like the sibling fields.".repeat(
            2,
          ),
      },
      {
        role: "assistant",
        content: "I probed Decimal's behavior with a few inputs.",
      },
    ];
    plugin.capture.generate.response = JSON.stringify([lesson]);
    plugin.capture.events.push({
      type: "session.execution.succeeded",
      data: { sessionID: sid },
    });
    const deadline = Date.now() + 6000;
    while (
      !readEvidenceLog().some(
        (event) => event.ev === "capture_lag" && event.session === sid,
      )
    ) {
      if (Date.now() >= deadline) throw new Error("capture did not complete");
      await Bun.sleep(5);
    }
  }

  const row = (scope: string, finding?: string) => ({
    type: "learning",
    scope,
    content:
      "When a Decimal probe prints a conversion TypeError, avoid passing dict inputs to Decimal() — it converts from int, float, str and tuples only.",
    ...(finding === undefined ? {} : { finding }),
  });

  const receipt = (sid: string) =>
    readEvidenceLog().find(
      (e) => e.ev === "auto_capture_findings" && e.session === sid,
    );

  test("a learning row citing an attested finding is stored", async () => {
    await capture(
      "finding-attested",
      row(
        "decimal",
        "TypeError: conversion from dict to Decimal is not supported",
      ),
    );
    const rows = await loadAll();
    const stored = rows.find((r) => r.scope === "decimal");
    expect(stored?.type).toBe("learning");
    expect(stored?.tags).toContain("auto-capture");
    expect(receipt("finding-attested")).toMatchObject({
      kept: "1",
      refused: "0",
      attested: "3",
    });
  });

  const longObservation =
    "DecimalBranchInputNormalizationTypeError: " + "x".repeat(160);

  test("a displayed observation at the citation limit is accepted", async () => {
    const citation = longObservation.slice(0, MAX_FINDING_CITATION_CHARS);
    await capture(
      "finding-at-limit",
      row("decimal-at-limit", citation),
      longObservation,
    );
    expect(String(plugin?.capture.generate.calls[0]?.prompt)).toContain(
      "Finding: " + citation + "\n",
    );
    expect(
      (await loadAll()).find((r) => r.scope === "decimal-at-limit"),
    ).toBeDefined();
    expect(receipt("finding-at-limit")).toMatchObject({
      kept: "1",
      refused: "0",
    });
  });

  test("an over-limit explicit citation is refused", async () => {
    await capture(
      "finding-over-limit",
      row("decimal-over-limit", longObservation),
      longObservation,
    );
    expect(
      (await loadAll()).find((r) => r.scope === "decimal-over-limit"),
    ).toBeUndefined();
    expect(receipt("finding-over-limit")).toMatchObject({
      kept: "0",
      refused: "1",
    });
  });

  test("the command alone is refused as a finding citation", async () => {
    await capture(
      "finding-command",
      row("decimal-command", "python -c 'from decimal import Decimal ...'"),
    );
    expect(
      (await loadAll()).find((r) => r.scope === "decimal-command"),
    ).toBeUndefined();
    expect(receipt("finding-command")).toMatchObject({
      kept: "0",
      refused: "1",
    });
  });

  test("a citation the tools did not print is refused", async () => {
    await capture(
      "finding-invented",
      row(
        "decimal-invented",
        "TypeError: conversion from list to Decimal is not supported",
      ),
    );
    expect(
      (await loadAll()).find((r) => r.scope === "decimal-invented"),
    ).toBeUndefined();
    expect(receipt("finding-invented")).toMatchObject({
      kept: "0",
      refused: "1",
      attested: "3",
    });
  });

  test("a substring of an observation is not the observation", async () => {
    // The whole-field contract from the lessons gate: membership is tested
    // against complete displayed fields, never fragments.
    await capture(
      "finding-substring",
      row("decimal-substring", "conversion from dict"),
    );
    expect(
      (await loadAll()).find((r) => r.scope === "decimal-substring"),
    ).toBeUndefined();
    expect(receipt("finding-substring")).toMatchObject({
      kept: "0",
      refused: "1",
    });
  });

  test("a learning row without the field is untouched — no recall loss", async () => {
    // The monotonicity contract: only a row carrying `finding` makes the
    // claim. An ordinary learning row is today's row.
    await capture("finding-plain", row("decimal-plain"));
    expect(
      (await loadAll()).find((r) => r.scope === "decimal-plain"),
    ).toBeDefined();
    expect(receipt("finding-plain")).toBeUndefined();
  });
});

describe("write-boundary measurement — the skip rule is measured, not changed", () => {
  test("a precedent-shaped candidate against a tree carrying the pattern", () => {
    // The design's write-boundary layer: feed the precedent-shaped candidate
    // through the availability matcher against a fixture tree carrying the
    // pattern, and record the verdict. This attributes a miss between the
    // prompt rule (skip: anything derivable from the code) and the refusal
    // layer. The verdict below is what the shipped matcher does today; the
    // rule and the matcher are NOT changed here — any skip-rule change is
    // a follow-up carrying the A/B numbers.
    const dir = mkdtempSync(join(tmpdir(), "osi-precedent-"));
    try {
      execFileSync("git", ["-C", dir, "init", "-q", "--template="]);
      mkdirSync(join(dir, "django/db/models/fields"), { recursive: true });
      writeFileSync(
        join(dir, "django/db/models/fields/__init__.py"),
        PRECEDENT_GREP,
      );
      execFileSync("git", ["-C", dir, "add", "."]);
      const idx = availabilityIndex(dir);
      const verdict = idx.check(
        "IntegerField catches (TypeError, ValueError), and the sibling Decimal field uses the same pattern; new fields should mirror it.",
      );
      // Verdict recorded 2026-12-06: the hardened matcher KEEPS the
      // precedent-shaped generalization — the tree carries the pattern at two
      // sites, not the claim that new fields should mirror it. The refusal
      // layer is not what suppresses precedent knowledge; run29's evidence
      // lines agree (auto_capture_scan verdicts=0 restatements=0 — nothing
      // was emitted to refuse, so the run29 miss was supply, not suppression).
      expect(verdict).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
