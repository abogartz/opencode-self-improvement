# Architecture decision records

One row per decision. `supersedes` and `superseded by` keep the chain
readable: a reader can tell an accepted decision from a retired one without
opening the file.

| ID   | Title                                                                                     | Status           | Supersedes | Superseded by |
| ---- | ----------------------------------------------------------------------------------------- | ---------------- | ---------- | ------------- |
| 0001 | [Two-concept admission for the recall tool](0001-two-concept-recall-admission.md)         | accepted (2026-11) | —          | —             |
| 0002 | [Near-duplicate suppression inside the recall window](0002-window-dedup.md)               | accepted (2026-11) | —          | —             |
| 0003 | [Identifier-aware tokenizer at two granularities](0003-identifier-tokenizer.md)           | accepted (2026-11) | —          | —             |
| 0004 | [Viewer startup token on non-loopback binds](0004-viewer-startup-token.md)                | accepted (2026-11) | —          | —             |
| 0005 | [Two-phase teardown for capture passes](0005-capture-teardown-phases.md)                  | superseded (2026-11) | —          | [#578](https://github.com/abogartz/opencode-self-improvement/issues/578) |
| 0006 | [Capture prompt integrity: redaction order and faithful citation](0006-capture-prompt-integrity.md) | accepted (2026-11) | —      | —             |
| 0007 | [Symptom-first opening for learning and blocker rows](0007-symptom-first-capture.md)      | accepted (2026-11) | —          | —             |
| 0008 | [Availability verdicts tag rows; they never refuse them](0008-availability-tags-not-refusals.md) | superseded (2026-11) | —      | [0009](0009-availability-refusals-under-the-hardened-matcher.md) |
| 0009 | [Availability verdicts refuse capture candidates, under the hardened matcher](0009-availability-refusals-under-the-hardened-matcher.md) | accepted (2026-11) | [0008](0008-availability-tags-not-refusals.md) | —             |
| 0010 | [The store locks through `node:sqlite`; the engine loads on Node and on Bun](0010-node-store-lock-node-and-bun-runtimes.md) | accepted (2026-11) | —          | —             |
| 0011 | [Order-shape enforcement at the write gate for auto-captured rows](0011-order-shape-at-the-write-gate.md) | accepted (2026-12) | —          | —             |
| 0012 | [Deduplication at consolidation time](0012-consolidation-time-dedup.md) | accepted (2026-12) | — | — |
| 0013 | [Attested findings: record-time extraction and the monotone citation gate](0013-attested-findings.md) | accepted (2026-12) | —          | —             |
