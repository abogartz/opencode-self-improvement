# ADR 0013 — Attested findings: record-time extraction and the monotone citation gate

Status: accepted (2026-12). Code: `src/capture/triggers.ts` (extraction, `afterTool`), `src/capture/policy.ts` (`attestedFindings`), `src/capture/prompt.ts` (the ATTESTED FINDINGS block), `src/runtime/capture.ts` (the refusal gate and the `auto_capture_findings` receipt).

## Decision

Empirical findings — what a probe printed, what exception a command surfaced — are extracted at RECORD TIME, from the FULL redacted tool output, and ride into the capture prompt as a ledger-measured block. A `learning` row that cites a finding must copy it exactly from that block; a row citing a finding the tools did not print is refused. A malformed explicit citation is refused. The gate is monotone: a row without the `finding` field is untouched.

## Why

The measured gap is the whole argument, and it is a supply gap, not a judgment gap. Run29 (535 s, 32 shell calls) empirically probed `decimal.Decimal()` — `[1] ValueError argument must be a sequence of length 3` and four distinct TypeErrors — and captured none of it; its only row was a workflow preference. Run30's equivalent exploration WAS captured, but the taxonomy row was the agent's own memory write (`ev=write_promoted`, a call id absent from every `auto_capture_start`) — initiative, not process. The capture prompt renders conversation text only (`decodeTranscript` keeps `part.text` and drops tool parts), the only ledger-measured channel covered gate failures, and run29's session narration totals 1850 chars against prompts of 6277-6288: the probe facts never reached either distiller. The same material landed in the store in one session and was absent in the next because the supply was deterministic and the capture was not.

The attested-failures pattern already proves the shape this channel needs: the material is read from the tool ledger, not from the model's impression, and an uncited lesson is refused. Findings extend that pattern from failures to observations.

Extraction runs on the full redacted text, not the stored 80-char summary: the summary truncates traceback-shaped exceptions ("ImportEr…", measured), so a summary-shaped shortcut loses the fact the channel exists to carry. Extraction runs after `redactSecrets` (ADR 0006): the token-in-output pin holds the boundary, and the rendered command excerpt is redacted at construction, the same rule the ATTESTED FAILURES block follows.

## Consequences

- Bounds: at most 3 findings per call; a session recording budget of 24, first-N-wins, so a pathological resident session cannot grow the ledger; a window cap of 8 mirroring the failures block; messages capped at 160 chars, displayed observations at 200, and command excerpts at 80; dedupe by type + message prefix, so dict/bytes/object/complex TypeErrors from one probe output all survive while a re-run probe does not ride twice.
- The extractor mines ANY tool's output under those bounds, not a bash/shell whitelist: run29's ledger already carried an "execute" probe tool, and a whitelist lets a host rename silently escape extraction with no test failing.
- The message floor (a finding needs a message with at least one alphanumeric character) kills the measured false-positive class — shell output quoting source (`except TypeError:`) yields an empty message run and is not recorded. Stated residual, not a blocker: source-quoted output can still produce findings with non-empty messages (the predicate's whitespace run may cross a newline); the block frames observations for model judgment, and the availability layer refuses pure restatements at the write boundary.
- The refusal gate is monotone and independent of the blocker citation gate: `failure` stays blocker-only, `finding` stays learning-only, and rows carrying neither are exactly today's rows. A provenance fix does not buy a recall loss.
- The receipt is `auto_capture_findings` with attested/kept/refused counts, written only when a finding citation was made — mirroring `auto_capture_lessons`.
- The "skip: anything derivable from the code" rule is MEASURED, NOT CHANGED: a precedent-shaped candidate ("IntegerField catches (TypeError, ValueError)") is kept by the hardened matcher against a tree carrying the pattern, so the refusal layer is not what suppresses precedent knowledge. Any skip-rule change is a follow-up carrying the bench A/B numbers.
- Measurement ships in two layers: a deterministic supply containment bank per exploration type (`test/capture/findings-supply-bank.test.ts`; the probe pin was RED at 5feadc4 — the recorded repro — and is GREEN with the fix), and a stochastic yield re-run (capture rate per exploration type on a patched build, agent self-writes counted separately from `auto_capture_promoted`) which is an owner-step: the bench container runtime did not answer at design time, so no bench record ships with the fix.
- Evidence: issue #668.
