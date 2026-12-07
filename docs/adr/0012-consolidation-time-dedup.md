# ADR 0012 — Deduplication at consolidation time

Status: accepted (2026-12). Code: `src/consolidate/propose.ts`. Guards: `src/recall/dedupe.ts`.

## Decision

Near-duplicate consolidation happens at consolidation time, on the
`memory_consolidate` path — never at write time. The clustering edge in
`clustersFor` carries the read path's guard family (ADR 0002's predicates,
imported from `src/recall/dedupe.ts`, one predicate family two consumers):
a row under the content floor never clusters, a pair whose negation polarity
differs never clusters, a pair whose prose chunks match but whose numeric
facts differ never clusters, and an additive pair — one side's tokens wholly
contained in the other's — never clusters. Every pair in a connected group
must pass these guards before the group can become a proposal. A group with
an incompatible pair is left intact. The similarity metric is the
content-only tokenizer, with a default floor of 0.55. A cluster the ledger has
never read is reported as unmeasured — listed in the report and counted in
`memory_status` — and is never merged on resemblance.

## Why not write time

The triage is measured, not argued. Over every duplicate-family pair the
live store sits at Jaccard 0.092-0.846 depending on the metric and which
rows are compared: the recipe triple (three restatements of one DecimalField
fix) at 0.687/0.619/0.761, the 17:23/17:43 taxonomy pair at 0.826, the
17:34/17:40 restatements at 0.227-0.255 against the rest of the taxonomy
series — five taxonomy-internal pairs, 0.2273, 0.2292, 0.2340, 0.2476 and
0.2547, the band maximum on 17:34-17:43 — and at 0.0917-0.1553 against the
recipe rows, and the two BabylonDocs build commands — two different commands,
not duplicates — at 0.846 on the consolidate tokenizer and 0.8235 on the
read tokenizer.

A write-time floor that catches the target shape (0.6 or lower) starts
eating topically related coexisting rows, the exact class the write gate
protects. And the false-positive band is not hypothetical: the BabylonDocs
pair scores over every floor that could reach the duplicate pairs. A
write-time false positive is silent knowledge loss — the blocked row is not
stored, and the block hint tells the model to `memory_update`, which
auto-capture does not do. The ticket's own evidence says repetition of
observation rows was harmless while the write gate was exact; the harm
lives in retrieval crowding, which the recall window and its dedup pass
(ADR 0002) already answer.

The consolidation path is the safe surface: it proposes, a human resolves
through `memory_merge_review`, absorbed rows stay recoverable, and the
merge is deterministic — the survivor's prose plus the absorbed rows'
aliases — because a rewritten row cannot be diffed or audited.

## The guards

The guards are imported, not rebuilt. The read path compares the full
dropped-chunk multiset because `words()` is blind to every chunk of two
characters or fewer; this pass's tokenizer keeps them, so a full comparison
would read stopword drift as a fact change and split clusters whose prose
genuinely differs — measured on the recipe rows, whose chunk multisets
differ on stopword count alone. The consolidate-side guard is therefore
scoped: identical prose chunks with different numeric facts ("redis db 3"
vs "redis db 4"). It speaks only where this metric cannot.

The additive guard is the #448 non-regression, pinned first: the two
BabylonDocs build rows must not cluster and must not be proposed under any
ledger state. Containment means one row names something the partner does
not restate — the rows name different things, so both hold.

## Unmeasured clusters

Visibility without mergeability is the bound. A cluster with no recorded
reads has nothing to replay: the pass lists it (id, scope, row count,
weakest pair) and stops. `memory_status` counts clusters, provable plans,
and unmeasured clusters from the same read-only scan — counts only, no
store bytes mutated. Resolution stays a human decision on the rows
themselves.

## Reach bound

The 0.227-0.255 restatements stay separate at any honest floor, pinned so a
later floor change cannot silently eat them. No token metric reaches that
shape without entering the band ADR 0002 records as false-positive
territory; the lever for it is the generation side, plus — if the owner
wants store-side reach later — a model-assisted proposal verb as its own
ticket. This pass ships no model, and `propose.ts` records the settled
refusal of model rewrites for merges.

## History

- Triage and design record: the #667 T3 overview (issue comment 7475680095).
- Measured with the repo's own metrics over the live store rows named above;
  the consolidate tokenizer and the gate tokenizer give the same values on
  these rows.
- Eight pins: the #448 non-regression (first), the substitution-class
  replay, the recipe triple reported unmeasured, the 17:23/17:43 proposal
  with the ledger-credited survivor, the 0.23-band reach bound, the
  polarity/dropped-chunks/content-floor guard pins, the `memory_status`
  read-only count, and the tool-description record.
- Mutation-checked: dropping the additive guard kills the #448 pin; flipping
  the polarity guard kills the polarity pin and every same-polarity cluster
  pin; dropping the content floor kills the floor pin.
- The "overlapping proposals" scenario in the consolidate tool test was
  re-vectored off the additive edge (which the guard now blocks) onto a
  one-word substitution, preserving its purpose: a stale projection cannot
  retire a row.
