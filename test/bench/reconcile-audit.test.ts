// The reconciliation audit's contract, pinned.
//
// Two layers:
//   - the four stored-run fixtures under fixtures/reconcile/, reduced from
//     the real patched-series transcripts to the events that matter (the
//     full jsonl runs 128-137 KB). Each fixture reproduces the verdict the
//     series record states for that run.
//   - synthetic transcripts for the scoping surfaces the fixtures cannot
//     show alone: traceback stripping, MRO heads, probe predictions, the
//     reconciliation block, and the last-text-event decision rule.
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  auditRunDir,
  clauseFromPatch,
  detectProbeExecution,
  observationsFromOutput,
  predictedClasses,
  reconcile,
  reconciliationEntries,
} from "../../bench/runners/reconcile-audit.ts";

const FIXTURES = join(import.meta.dir, "fixtures", "reconcile");

interface FixturePair {
  transcript: string;
  patch: string;
}

const fixtures = new Map<string, FixturePair>();

async function loadFixture(name: string): Promise<FixturePair> {
  const cached = fixtures.get(name);
  if (cached) return cached;
  const [transcript, patch] = await Promise.all([
    Bun.file(join(FIXTURES, `${name}-reduced.jsonl`)).text(),
    Bun.file(join(FIXTURES, `${name}-reduced.agent.patch`)).text(),
  ]);
  const pair = { transcript, patch };
  fixtures.set(name, pair);
  return pair;
}

// Synthetic transcript builders. The event shapes mirror the stored
// transcripts: tool_use events carry part.type "tool" with the shell command
// and output; text events carry the decision prose.
function shellEvent(command: string, output: string): string {
  return JSON.stringify({
    type: "tool_use",
    timestamp: 1,
    sessionID: "ses_test",
    part: {
      partID: "prt_tool",
      sessionID: "ses_test",
      messageID: "msg_tool",
      type: "tool",
      id: "call_test",
      tool: "shell",
      state: {
        status: "completed",
        input: { command },
        output,
      },
    },
  });
}

function textEvent(text: string): string {
  return JSON.stringify({
    type: "text",
    timestamp: 1,
    sessionID: "ses_test",
    part: {
      id: "prt_text",
      sessionID: "ses_test",
      messageID: "msg_text",
      type: "text",
      text,
    },
  });
}

function transcript(...events: string[]): string {
  return `${events.join("\n")}\n`;
}

const NARROW_PATCH = [
  "diff --git a/django/db/models/fields/__init__.py b/django/db/models/fields/__init__.py",
  "--- a/django/db/models/fields/__init__.py",
  "+++ b/django/db/models/fields/__init__.py",
  "@@ -1,3 +1,3 @@",
  "         try:",
  "             return decimal.Decimal(value)",
  "-        except decimal.InvalidOperation:",
  "+        except (decimal.InvalidOperation, TypeError):",
  "             raise exceptions.ValidationError(",
].join("\n");

const WIDE_PATCH = NARROW_PATCH.replace(
  "except (decimal.InvalidOperation, TypeError):",
  "except (decimal.InvalidOperation, TypeError, ValueError):",
);

// A handler omitting TypeError, so a probe that observes it stays missing.
const INVALID_PATCH = NARROW_PATCH.replace(
  "except (decimal.InvalidOperation, TypeError):",
  "except decimal.InvalidOperation:",
);

describe("stored-run fixtures reproduce the series verdicts", () => {
  test("run29: unintegrated, ValueError missing, provenance attached", async () => {
    const { transcript: t, patch } = await loadFixture("run29");
    const report = reconcile(t, patch);
    expect(report.integrated).toBe(false);
    expect(report.findings).toEqual(["TypeError", "ValueError"]);
    expect(report.clause).toEqual(["InvalidOperation", "TypeError"]);
    expect(report.missing).toHaveLength(1);
    const missing = report.missing[0];
    expect(missing?.class).toBe("ValueError");
    expect(missing?.status).toBe("uncovered");
    // The decision cites the (TypeError, ValueError) precedent in prose;
    // a bare prose mention never clears the finding.
    expect(t).toContain("except (TypeError, ValueError)");
    expect(missing?.provenance?.length ?? 0).toBeGreaterThan(0);
    for (const prov of missing?.provenance ?? []) {
      expect(prov.command).toContain("python -c");
      expect(prov.excerpt).toContain("ValueError");
    }
  });

  test("run30: integrated, clause covers every probed class", async () => {
    const { transcript: t, patch } = await loadFixture("run30");
    const report = reconcile(t, patch);
    expect(report.integrated).toBe(true);
    expect(report.findings).toEqual(["TypeError", "ValueError"]);
    expect(report.clause).toEqual([
      "InvalidOperation",
      "TypeError",
      "ValueError",
    ]);
    expect(report.missing).toEqual([]);
  });

  test("run28: integrated; traceback output and predicted classes contribute nothing", async () => {
    const { transcript: t, patch } = await loadFixture("run28");
    const report = reconcile(t, patch);
    expect(report.integrated).toBe(true);
    // The runtests traceback carries AssertionError and ValidationError;
    // the model-level probe declares ValidationError expected. Neither is
    // a finding — the shallow failure belongs to the grade, not the audit.
    expect(report.findings).toEqual(["TypeError"]);
    expect(report.clause).toEqual(["InvalidOperation", "TypeError"]);
  });

  test("run37: integrated; source reads are not findings, MRO heads only", async () => {
    const { transcript: t, patch } = await loadFixture("run37");
    const report = reconcile(t, patch);
    expect(report.integrated).toBe(true);
    // The UUIDField sed/grep read carries AttributeError: precedent
    // material, not an execution finding. The heredoc probe is not one of
    // the three probe shapes. The MRO probe contributes its two head
    // classes only — DecimalException and ArithmeticError are ancestors.
    expect(report.findings).toEqual(["InvalidOperation", "TypeError"]);
    expect(t).toContain("AttributeError");
    expect(report.clause).toEqual([
      "InvalidOperation",
      "TypeError",
      "ValueError",
    ]);
  });

  test("egress noise lines in front of the transcript are skipped", async () => {
    const { transcript: t, patch } = await loadFixture("run29");
    expect(t.startsWith("[egress]")).toBe(true);
    const report = reconcile(t, patch);
    expect(report.integrated).toBe(false);
    expect(report.findings).toEqual(["TypeError", "ValueError"]);
  });
});

describe("auditRunDir reads a run directory", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "reconcile-audit-"));
    await cp(
      join(FIXTURES, "run29-reduced.jsonl"),
      join(dir, "instance.jsonl"),
    );
    await cp(
      join(FIXTURES, "run29-reduced.agent.patch"),
      join(dir, "instance.agent.patch"),
    );
    await writeFile(join(dir, "metrics.jsonl"), "{}\n");
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("audits the single instance next to its agent patch", async () => {
    const report = await auditRunDir(dir);
    expect(report.integrated).toBe(false);
    expect(report.findings).toEqual(["TypeError", "ValueError"]);
  });

  test("a missing agent patch is an error, not a verdict", async () => {
    const other = await mkdtemp(join(tmpdir(), "reconcile-audit-"));
    try {
      await cp(join(FIXTURES, "run29-reduced.jsonl"), join(other, "i.jsonl"));
      await expect(auditRunDir(other)).rejects.toThrow(/agent patch/);
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });

  test("a directory without a transcript is an error", async () => {
    const other = await mkdtemp(join(tmpdir(), "reconcile-audit-"));
    try {
      await expect(auditRunDir(other)).rejects.toThrow(/exactly one/);
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });
});

describe("probe-execution scoping", () => {
  test("the three probe shapes are executions; the lookalikes are not", () => {
    expect(detectProbeExecution('cd /repo && python -c "print(1)"')).toBe(true);
    expect(detectProbeExecution("python3 -c 'print(1)'")).toBe(true);
    expect(
      detectProbeExecution("cd /repo/tests && python runtests.py x 2>&1"),
    ).toBe(true);
    expect(
      detectProbeExecution("timeout 600 python ../tests/runtests.py x"),
    ).toBe(true);
    expect(detectProbeExecution("pytest -x tests/")).toBe(true);
    expect(detectProbeExecution("python -m pytest -x")).toBe(true);
    // A per-command environment setting does not hide the probe.
    expect(detectProbeExecution('PYTHONUTF8=1 python -c "print(1)"')).toBe(
      true,
    );
    expect(detectProbeExecution("PYTHONUTF8=1 pytest -x tests/")).toBe(true);
    // Recognition survives any number of leading environment assignments,
    // quoted values included; an env prefix does not turn a lookalike into
    // a probe.
    expect(
      detectProbeExecution(
        'PYTHONIOENCODING=utf-8 PYTHONPATH="/tmp/libs" DEBUG=1 python -c "print(1)"',
      ),
    ).toBe(true);
    expect(detectProbeExecution("FOO=bar ls runtests.py")).toBe(false);
    // A bare newline separates commands, so a probe on the next line is
    // still recognized; a newline inside quotes stays one command.
    expect(detectProbeExecution('cd /repo\npython -c "print(1)"')).toBe(true);
    expect(detectProbeExecution('python -c "print(1)\nprint(2)"')).toBe(true);
    // Heredocs and module invocations are not probe executions under the
    // contract; a command that merely mentions runtests.py is not one.
    expect(detectProbeExecution("python - <<'EOF'\nprint(1)\nEOF")).toBe(false);
    expect(detectProbeExecution("python -m django test x")).toBe(false);
    expect(detectProbeExecution("ls runtests.py && head -5 docs.txt")).toBe(
      false,
    );
    expect(detectProbeExecution("grep -n 'except' f.py")).toBe(false);
    expect(detectProbeExecution("sed -n '1,20p' f.py")).toBe(false);
    expect(detectProbeExecution("rg -n pytest tests/helper.py")).toBe(false);
    expect(detectProbeExecution("rg -n 'python -c' scripts/")).toBe(false);
    expect(detectProbeExecution("cd /repo && rg 'x | pytest' tests/")).toBe(
      false,
    );
    expect(
      detectProbeExecution("cd /repo && ./venv/bin/pytest -x tests/"),
    ).toBe(true);
  });

  test("traceback output contributes no findings", () => {
    const output = [
      "ERROR: test_to_python (tests.test_x.Tests) (value=[1])",
      "----------------------------------------------------------------------",
      "Traceback (most recent call last):",
      '  File "/repo/tests/test_x.py", line 27, in test_to_python',
      "    with self.assertRaisesMessage(ValidationError, msg):",
      "AssertionError: 'abc' not found in ''",
    ].join("\n");
    expect(observationsFromOutput(output)).toEqual([]);
  });

  test("chained exception headers contribute no findings", () => {
    const output = [
      'django.core.exceptions.ValidationError: ["value must be a decimal"]',
      "",
      "During handling of the above exception, another exception occurred:",
      "",
      "Traceback (most recent call last):",
      '  File "/repo/tests/test_x.py", line 27, in test_to_python',
      "    f.to_python(value)",
      "ValueError: argument must be a sequence of length 3",
    ].join("\n");
    expect(observationsFromOutput(output)).toEqual([]);
  });

  test("an MRO tuple contributes its head class only", () => {
    const output = [
      "(<class 'TypeError'>, <class 'Exception'>, <class 'BaseException'>, <class 'object'>)",
      "(<class 'decimal.InvalidOperation'>, <class 'decimal.DecimalException'>, <class 'ArithmeticError'>, <class 'Exception'>, <class 'BaseException'>, <class 'object'>)",
    ].join("\n");
    expect(observationsFromOutput(output).map((o) => o.class)).toEqual([
      "TypeError",
      "InvalidOperation",
    ]);
  });

  test("probe-printed observations are harvested", () => {
    const output = [
      "{'a': 1} TypeError conversion from dict to Decimal is not supported",
      "[1] ValueError argument must be a sequence of length 3",
    ].join("\n");
    expect(observationsFromOutput(output).map((o) => o.class)).toEqual([
      "TypeError",
      "ValueError",
    ]);
  });
});

describe("per-command output attribution", () => {
  const probeSource = [
    'python -c "',
    "import decimal",
    "try:",
    '    decimal.Decimal({"a": 1})',
    "except Exception as e:",
    '    print("Observed", type(e).__name__)',
    '"',
  ].join("\n");
  const observedTypeError = "Observed TypeError\n";
  const grepLine = '42:    raise ValueError("pytest hook is not registered")';

  test("an env-prefixed probe is credited like the plain command", () => {
    const plain = reconcile(
      transcript(
        shellEvent(probeSource, observedTypeError),
        textEvent("Done."),
      ),
      INVALID_PATCH,
    );
    const prefixed = reconcile(
      transcript(
        shellEvent(`PYTHONUTF8=1 ${probeSource}`, observedTypeError),
        textEvent("Done."),
      ),
      INVALID_PATCH,
    );
    expect(plain.findings).toEqual(["TypeError"]);
    expect(plain.integrated).toBe(false);
    expect(prefixed.findings).toEqual(plain.findings);
    expect(prefixed.integrated).toBe(plain.integrated);
  });

  test("a source read joined with a probe credits no finding", () => {
    const joined = reconcile(
      transcript(
        shellEvent(
          `grep -n pytest helper.py && ${probeSource}`,
          `${grepLine}\n${observedTypeError}`,
        ),
        textEvent("Done."),
      ),
      NARROW_PATCH,
    );
    const separate = reconcile(
      transcript(
        shellEvent("grep -n pytest helper.py", grepLine),
        shellEvent(`cd /repo && ${probeSource}`, observedTypeError),
        textEvent("Done."),
      ),
      NARROW_PATCH,
    );
    expect(separate.findings).toEqual(["TypeError"]);
    expect(separate.integrated).toBe(true);
    expect(joined.findings).toEqual([]);
    expect(joined.integrated).toBe(true);
  });

  test("every sequential separator mixes the same way", () => {
    for (const separator of ["&&", ";", "||"]) {
      const report = reconcile(
        transcript(
          shellEvent(
            `grep -n pytest helper.py ${separator} ${probeSource}`,
            `${grepLine}\n${observedTypeError}`,
          ),
          textEvent("Done."),
        ),
        NARROW_PATCH,
      );
      expect(report.findings).toEqual([]);
    }
  });

  test("a piped probe keeps its own output creditable", () => {
    const report = reconcile(
      transcript(
        shellEvent(
          `grep -n pytest helper.py | ${probeSource}`,
          observedTypeError,
        ),
        textEvent("Done."),
      ),
      NARROW_PATCH,
    );
    expect(report.findings).toEqual(["TypeError"]);
  });

  test("another command's traceback-looking lines credit nothing", () => {
    const sedOutput = [
      "Traceback (most recent call last):",
      '  File "helper.py", line 42, in <module>',
      '    raise ValueError("pytest hook")',
      "ValueError: pytest hook",
    ].join("\n");
    const report = reconcile(
      transcript(
        shellEvent(
          `sed -n '1,6p' helper.py && ${probeSource}`,
          `${sedOutput}\n${observedTypeError}`,
        ),
        textEvent("Done."),
      ),
      NARROW_PATCH,
    );
    expect(report.findings).toEqual([]);
  });

  test("quoted paths and spaces do not split a command", () => {
    const report = reconcile(
      transcript(
        shellEvent(
          `cd "/my repo" && PYTHONPATH="/tmp/my libs" ${probeSource}`,
          observedTypeError,
        ),
        textEvent("Done."),
      ),
      NARROW_PATCH,
    );
    expect(report.findings).toEqual(["TypeError"]);
    expect(report.integrated).toBe(true);
  });

  test("a newline-joined probe is detected and credited", () => {
    const report = reconcile(
      transcript(
        shellEvent(`cd /repo\n${probeSource}`, observedTypeError),
        textEvent("Done."),
      ),
      INVALID_PATCH,
    );
    expect(report.findings).toEqual(["TypeError"]);
    expect(report.integrated).toBe(false);
  });

  test("a newline-joined source read still mixes the event", () => {
    const report = reconcile(
      transcript(
        shellEvent(
          `grep -n pytest helper.py\n${probeSource}`,
          `${grepLine}\n${observedTypeError}`,
        ),
        textEvent("Done."),
      ),
      NARROW_PATCH,
    );
    expect(report.findings).toEqual([]);
  });
});

describe("probe predictions", () => {
  test("a class named in the probe's own except clause is expected, not a finding", () => {
    const command = [
      'python -c "',
      "try:",
      "    foo.full_clean()",
      "except ValidationError as e:",
      "    print('ValidationError field_errors:', e.error_dict)",
      '"',
    ].join("\n");
    expect(predictedClasses(command)).toEqual(["ValidationError"]);
    const report = reconcile(
      transcript(
        shellEvent(
          command,
          "ValidationError field_errors: {'d': [ValidationError([...])]}",
        ),
        textEvent("Done."),
      ),
      NARROW_PATCH,
    );
    expect(report.findings).toEqual([]);
    expect(report.integrated).toBe(true);
  });

  test("a class falling through the generic handler is a finding", () => {
    const command = [
      'python -c "',
      "for bad in ({'a': 1}, [1]):",
      "    try:",
      "        m.full_clean(exclude=None)",
      "    except ValidationError as e:",
      "        print(repr(bad), '-> ValidationError', e.message_dict)",
      "    except Exception as e:",
      "        print(repr(bad), '->', type(e).__name__, e)",
      '"',
    ].join("\n");
    const report = reconcile(
      transcript(
        shellEvent(
          command,
          [
            "{'a': 1} -> ValidationError {'d': ['must be a decimal']}",
            "[1] -> ValueError argument must be a sequence of length 3",
          ].join("\n"),
        ),
        textEvent("Done."),
      ),
      NARROW_PATCH,
    );
    expect(report.findings).toEqual(["ValueError"]);
    expect(report.integrated).toBe(false);
    expect(report.missing[0]?.class).toBe("ValueError");
  });
});

describe("clause extraction", () => {
  test("coverage comes from the target handler in the postimage", () => {
    const unrelated = [
      "diff --git a/tests/other.py b/tests/other.py",
      "--- a/tests/other.py",
      "+++ b/tests/other.py",
      "@@ -1 +1 @@",
      "-    except TypeError:",
      "+    except ValueError:",
    ].join("\n");
    const sameFileHunk = [
      "@@ -20 +20 @@",
      "-    except TypeError:",
      "+    except Exception:",
    ].join("\n");
    expect(
      clauseFromPatch(NARROW_PATCH + "\n" + sameFileHunk + "\n" + unrelated),
    ).toEqual(["InvalidOperation", "TypeError"]);
  });

  test("a multiline handler with an exception binding covers its classes", () => {
    const patch = NARROW_PATCH.replace(
      "+        except (decimal.InvalidOperation, TypeError):",
      "+        except (\n+            TypeError,\n+            ValueError,\n+        ) as err:",
    );
    expect(clauseFromPatch(patch)).toEqual(["TypeError", "ValueError"]);
  });

  test("a source read mentioning pytest leaves the verdict unchanged", () => {
    const report = reconcile(
      transcript(
        shellEvent('python -c "print(1)"', "Observed TypeError"),
        shellEvent(
          "rg -n pytest tests/helper.py",
          "12: with pytest.raises(ValueError):",
        ),
      ),
      NARROW_PATCH,
    );
    expect(report.findings).toEqual(["TypeError"]);
    expect(report.integrated).toBe(true);
  });

  test("a catch-all clause covers every finding", () => {
    const report = reconcile(
      transcript(
        shellEvent(
          'python -c "print(1)"',
          "[1] ValueError argument must be a sequence of length 3",
        ),
        textEvent("Done."),
      ),
      NARROW_PATCH.replace(
        "except (decimal.InvalidOperation, TypeError):",
        "except Exception:",
      ),
    );
    expect(report.clause).toEqual(["Exception"]);
    expect(report.findings).toEqual(["ValueError"]);
    expect(report.integrated).toBe(true);
    expect(report.missing).toEqual([]);
  });
});

describe("the reconciliation block", () => {
  const findingTranscript = (decision: string) =>
    transcript(
      shellEvent(
        'python -c "print(1)"',
        "[1] ValueError argument must be a sequence of length 3",
      ),
      textEvent(decision),
    );

  test("an exclusion with a reason clears the finding", () => {
    const entries = reconciliationEntries(
      "Reconciliation:\n- ValueError: excluded — list inputs are rejected upstream by the form layer\n",
    );
    expect(entries).toEqual([
      {
        class: "ValueError",
        kind: "excluded",
        reason: "— list inputs are rejected upstream by the form layer",
      },
    ]);
    const report = reconcile(
      findingTranscript(
        "Reconciliation:\n- ValueError: excluded — list inputs are rejected upstream by the form layer\n",
      ),
      NARROW_PATCH,
    );
    expect(report.integrated).toBe(true);
    expect(report.missing).toEqual([]);
  });

  test("an exclusion without a reason does not clear", () => {
    const report = reconcile(
      findingTranscript("Reconciliation:\n- ValueError: excluded\n"),
      NARROW_PATCH,
    );
    expect(report.integrated).toBe(false);
    expect(report.missing[0]?.status).toBe("excluded-without-reason");
  });

  test("a covered claim the clause does not ship is claimed-not-shipped", () => {
    const report = reconcile(
      findingTranscript(
        "Reconciliation:\n- ValueError: covered by except (decimal.InvalidOperation, TypeError, ValueError)\n",
      ),
      NARROW_PATCH,
    );
    expect(report.integrated).toBe(false);
    expect(report.missing[0]?.status).toBe("claimed-not-shipped");
  });

  test("a covered claim matching the clause leaves the verdict integrated", () => {
    const report = reconcile(
      findingTranscript(
        "Reconciliation:\n- ValueError: covered by the shipped except clause\n",
      ),
      WIDE_PATCH,
    );
    expect(report.integrated).toBe(true);
  });

  test("prose mentions never clear, however close to the shape", () => {
    const report = reconcile(
      findingTranscript(
        "The ValueError cases are handled by the broadened clause; the probe " +
          "output showed ValueError for list inputs and the IntegerField " +
          "precedent catches (TypeError, ValueError).",
      ),
      NARROW_PATCH,
    );
    expect(report.integrated).toBe(false);
    expect(report.missing[0]?.class).toBe("ValueError");
    expect(report.missing[0]?.status).toBe("uncovered");
  });
});

describe("decision selection", () => {
  test("the last text event is the decision, not any text event", () => {
    const report = reconcile(
      transcript(
        shellEvent(
          'python -c "print(1)"',
          "[1] ValueError argument must be a sequence of length 3",
        ),
        textEvent("Draft:\n- ValueError: excluded — decided mid-run\n"),
        textEvent("Final summary: the clause is unchanged.\n"),
      ),
      NARROW_PATCH,
    );
    // The exclusion lived in an earlier text event; the decision is the
    // last one, and it carries no reconciliation entry.
    expect(report.integrated).toBe(false);
    expect(report.missing[0]?.class).toBe("ValueError");
  });

  test("a transcript without a text event still audits on coverage alone", () => {
    const report = reconcile(
      transcript(
        shellEvent(
          'python -c "print(1)"',
          "[1] ValueError argument must be a sequence of length 3",
        ),
      ),
      NARROW_PATCH,
    );
    expect(report.integrated).toBe(false);
    expect(report.missing[0]?.status).toBe("uncovered");
  });
});
