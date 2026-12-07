// Supply containment bank — capture rate per exploration type,
// deterministic layer. One fixture session per exploration type; each drives a
// full capture pass the way capture-brief-echo.test.ts does and asserts the
// type's material needle appears in the ASSEMBLED prompt. The metric is supply
// containment, not retrieval: does the material reach the distiller at all.
//
// The probe pin is the ticket's repro turned into a test: RED at 5feadc4 (the
// recorded repro's P1c verdict — "prompt contains 'sequence of length 3':
// false" while the prompt affirmatively said "No command failed in this
// session"), GREEN with the attested-findings channel. The probe outputs are
// verbatim from run29-t2patch3 (django__django-13023), the session the ticket
// measured.
//
// This file deliberately imports only APIs that exist at 5feadc4, so the probe
// pin can be run against a base checkout: the red half of the red-green pair.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { resetCaptureCooldowns, resetSessionModels } from "../../src/index.ts";
import { loadPlugin, withTempStore, type LoadedPlugin } from "../harness.ts";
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
const PRECEDENT_GREP =
  "1504:        except (decimal.InvalidOperation, TypeError, ValueError):\n" +
  "1620:    except TypeError:\n";

const BRIEF =
  "Fix the decimal field so probes of Decimal() behave like the sibling " +
  "fields. Read the source, run the probes yourself, and work it out.".repeat(
    2,
  );

interface ToolCall {
  call: string;
  tool: string;
  args: object;
  output: string;
  metadata?: object;
}

describe("supply bank — containment per exploration type", () => {
  const fixture = withTempStore({ prefix: "osi-supply-" });
  let plugin: LoadedPlugin | undefined;

  beforeEach(() => {
    resetCaptureCooldowns();
    resetSessionModels();
  });
  afterEach(async () => {
    await plugin?.cleanup();
    plugin = undefined;
  });

  /** One full capture pass; returns the prompt the model was given. */
  async function session(
    sid: string,
    tools: ToolCall[],
    messages: Array<{ role: string; content: string }>,
    response: unknown,
  ): Promise<string> {
    const repo = join(fixture.root, `repo-${sid}`);
    mkdirSync(repo, { recursive: true });
    plugin = await loadPlugin(repo, {
      autoCapture: true,
      captureModel: "fake/model",
    });
    for (const t of tools) {
      await plugin["tool.execute.after"](
        { tool: t.tool, sessionID: sid, callID: t.call, args: t.args },
        { output: t.output, metadata: t.metadata ?? {} },
      );
    }
    plugin.capture.context.messages = messages;
    plugin.capture.generate.response = JSON.stringify(response);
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
    return String(plugin.capture.generate.calls[0]?.prompt ?? "");
  }

  const EDIT: ToolCall = {
    call: "edit-1",
    tool: "edit",
    args: { filePath: "src/cart.ts" },
    output: "edited",
  };

  test("probe — exception observations reach the prompt without narration", async () => {
    // run29's narration restated no facts (one sentence, 1850 chars total);
    // the probe outputs are the only place the material exists. The findings
    // block is the only channel that carries it. RED at base, GREEN with the
    // fix — the ticket's repro.
    const prompt = await session(
      "supply-probe",
      [
        EDIT,
        {
          call: "probe-1",
          tool: "bash",
          args: { command: "python -c 'from decimal import Decimal ...'" },
          output: PROBE1,
          metadata: { exit: 0 },
        },
        {
          call: "probe-2",
          tool: "bash",
          args: { command: "python -c 'tests = [[1], [0,1,2], ...]'" },
          output: PROBE2,
          metadata: { exit: 0 },
        },
      ],
      [
        { role: "user", content: BRIEF },
        {
          role: "assistant",
          content:
            "Let me probe Decimal's behavior with a few inputs and see what it accepts.",
        },
      ],
      [],
    );
    expect(prompt).toContain("ATTESTED FINDINGS");
    expect(prompt).toContain("sequence of length 3");
    expect(prompt).toContain("conversion from dict to Decimal");
    // The failure channel is still blind to this session — every probe exited
    // 0 — which is exactly the supply gap the findings block closes.
    expect(prompt).toContain("No command failed in this session");
  });

  test("long probe commands fit the real capture prompt's findings budget", async () => {
    const command =
      "python -c 'from decimal import Decimal; print(" + "x".repeat(850) + ")'";
    const tools = Array.from({ length: 8 }, (_, i) => ({
      call: "long-probe-" + i,
      tool: "bash",
      args: { command },
      output: "TypeError: observed fixture " + i + " " + "y".repeat(160),
      metadata: { exit: 0 },
    }));
    const prompt = await session(
      "bounded-findings",
      [EDIT, ...tools],
      [
        { role: "user", content: BRIEF },
        {
          role: "assistant",
          content: "I checked how Decimal handles the fixtures.",
        },
      ],
      [],
    );
    const start = prompt.indexOf("ATTESTED FINDINGS");
    expect(start).toBeGreaterThanOrEqual(0);
    const block = prompt.slice(start, prompt.indexOf("- Few is better", start));
    expect(block.length).toBeLessThan(3000);
    expect(block.match(/  - Finding:/g)).toHaveLength(8);
    expect(block.match(/Command excerpt:/g)).toHaveLength(8);
    expect(block).not.toContain(command);
  });

  test("precedent — a grep result quoted in narration rides the transcript", async () => {
    // The precedent control: in-repo precedent reaches the prompt through the
    // narration that quotes it, not through the ledger. What could break this
    // is the transcript channel, so the pin is a containment check.
    const prompt = await session(
      "supply-precedent",
      [
        EDIT,
        {
          call: "grep-1",
          tool: "grep",
          args: {
            pattern: "except (TypeError",
            path: "django/db/models/fields/__init__.py",
          },
          output: PRECEDENT_GREP,
        },
      ],
      [
        { role: "user", content: BRIEF },
        {
          role: "assistant",
          content:
            "The sibling fields already use except (TypeError, ValueError): " +
            "grep shows the pattern at two sites in the field module.",
        },
      ],
      [],
    );
    expect(prompt).toContain("except (TypeError, ValueError)");
  });

  test("preference — a user-stated workflow rule rides the transcript", async () => {
    const prompt = await session(
      "supply-preference",
      [EDIT],
      [
        {
          role: "user",
          content:
            BRIEF +
            " One convention: we always run migrations before tests in this repo.",
        },
        { role: "assistant", content: "Noted — migrations first, then tests." },
      ],
      [],
    );
    expect(prompt).toContain("run migrations before tests");
  });

  test("gate-failure — an unrecovered FAIL rides the attested block", async () => {
    const prompt = await session(
      "supply-gate",
      [
        EDIT,
        {
          call: "test-1",
          tool: "bash",
          args: { command: "bun test ./src/cart.test.ts" },
          output: "(fail) cart > total [2ms]\n1 fail\n0 pass",
          metadata: { exit: 1 },
        },
      ],
      [
        { role: "user", content: BRIEF },
        { role: "assistant", content: "The cart test is still red." },
      ],
      [],
    );
    expect(prompt).toContain("ATTESTED FAILURES");
    expect(prompt).toContain("bun test ./src/cart.test.ts");
  });

  test("command-result — a first-pass result rides when narration restates it", async () => {
    // The benign-command control: a command that exits 0 and prints no
    // exception has no ledger channel of its own. The pin records that its
    // material reaches the prompt through the narration that restates it —
    // and the probe row above pins that it reaches the prompt even when the
    // narration does not, when the output carries an exception.
    const prompt = await session(
      "supply-command",
      [
        EDIT,
        {
          call: "cmd-1",
          tool: "bash",
          args: { command: "python -c \"print('RESULT_42')\"" },
          output: "RESULT_42\n",
          metadata: { exit: 0 },
        },
      ],
      [
        { role: "user", content: BRIEF },
        {
          role: "assistant",
          content: "The probe printed RESULT_42, so the constant is live.",
        },
      ],
      [],
    );
    expect(prompt).toContain("RESULT_42");
  });

  test("control — a session with no exception material says so explicitly", async () => {
    // Negative control: silence would read as "no empirical material was
    // observed", which is a different claim. The block states it.
    const prompt = await session(
      "supply-empty",
      [
        EDIT,
        {
          call: "cmd-1",
          tool: "bash",
          args: { command: "echo done" },
          output: "done\n",
          metadata: { exit: 0 },
        },
      ],
      [
        { role: "user", content: BRIEF },
        { role: "assistant", content: "The command printed done." },
      ],
      [],
    );
    expect(prompt).toContain(
      "No exception observations were recorded from this session's tool output",
    );
    expect(prompt).not.toContain("ATTESTED FINDINGS");
  });

  test("control — source-quoted exceptions are not findings", async () => {
    // The measured false-positive class (repro P3): grep output quoting
    // source yields an empty message run, and the message floor refuses it.
    // A session whose ONLY tool material quotes source gets the explicit
    // empty statement, not a findings block.
    const prompt = await session(
      "supply-grepquote",
      [
        EDIT,
        {
          call: "grep-1",
          tool: "grep",
          args: {
            pattern: "except (TypeError",
            path: "django/db/models/fields/__init__.py",
          },
          output: PRECEDENT_GREP,
        },
      ],
      [
        { role: "user", content: BRIEF },
        {
          role: "assistant",
          content: "Let me look at how the sibling fields handle it.",
        },
      ],
      [],
    );
    expect(prompt).toContain(
      "No exception observations were recorded from this session's tool output",
    );
    expect(prompt).not.toContain("ATTESTED FINDINGS");
  });
});
