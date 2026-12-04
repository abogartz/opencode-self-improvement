# Recall quality: what the keyword matcher gives up

A keyword matcher finds a memory when the words overlap. That is its whole
trick, and its whole weakness: "how we deploy" and "ship to staging" are the
same fact with no word in common. This file is what that costs, measured, and
what you can do about it at write time.

The headline table, full methodology and all store sizes live in
`bench/recall-results.md`, reproduced with `bun run bench:recall`.

## Write-time keywords are the answer to paraphrase

`memory_remember` asks each row for 3–5 `kw` aliases: other names for the same
thing, other verb forms, the literal command. Keywords are indexed and never
rendered into the prompt, so they cost nothing to store and nothing to inject.

**Bench** — the same matcher over the same store, with the only changed
variable being the index:

- strict (zero shared words) R@1 0% → 26%
- near (one overlap) R@1 28% → 67%

A permutation control — every row given someone else's aliases — scores
29%/35%, so the gain is meaning rather than extra tokens. Auto-capture asks for
the same list, so these numbers are measured through the tool path rather than
through capture. The limit is narrowed, not removed.

## Abstaining is a feature

Free-text prompts that share one concept with a memory abstain rather than
force a guess. Wrong top-memory fell to 6%. The cost is silence in cases where
a lucky guess would have been right; `memory_recall` still covers them when you
ask on purpose.

### Explicit exact-keyword lookup

See the [transport lookup benchmark](https://github.com/abogartz/opencode-self-improvement/blob/main/bench/transport-lookup-results.md) for explicit recall and automatic injection on the same queries.

## Why the default window is 5 rows

A live audit joined 1,090 recall events to their session transcripts. A
returned row at rank 1 shows up in a later tool call at 3.4x the rate of a
random store row, ranks 2–3 at 2.4x, and ranks 11–20 at 1.16x — noise against a
0.129 null. The old default returned 17.7 rows per call, so most of the window
was context nobody read.

The corrected historical evaluation in [#416](https://github.com/abogartz/opencode-self-improvement/pull/416)
used 404 recorded queries with adjudicated full-text relevance labels. At limit
20, 231 queries returned an answer; at limit 5, 216 did: 15 lost answers and none
gained. The smaller window returned 69% fewer rows and 74% fewer non-answering
rows. These are row counts, not character or token savings. In the held-out
227-query subset, answer-containing windows fell from 131 to 125.

The earlier precision headline was withdrawn because shrinking the denominator
hid this loss of answers. The default trades context size against recall; pass
`limit` for a wider sweep. These measurements describe the window-size change
alone, not the current combination of filtering and deduplication, which needs
its own evaluation.

## Caveats on the eval

The keyword-matcher benchmark above uses a synthetic dataset — 52 memories and 105 queries about a fictional
project — its class mix is deliberately adversarial, and scoring is
single-gold. Read the numbers as a comparison between matchers on one fixed
set, not as a prediction about your repository.
