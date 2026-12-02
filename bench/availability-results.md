# Availability: tag vs delete — measured on one capture pass

16 rows written by the shipped capture path over 16 scripted candidates, 180 seeded background rows in EVERY arm, 21 dataset queries +6 doc queries. Verdicts from the shipped availabilityIndex over captured and background rows alike; selection by the shipped selectRelevant with its real byte budget. `delete-original` replays the pinned `362655c` module, not an approximation of it. Budgets are fractions of the unbudgeted block (5109 bytes).

## What each policy leaves in the store

| arm | rows | transport facts kept | restatable facts kept | model calls |
| --- | ---: | ---: | ---: | ---: |
| off | 203 | 10/10 | 6/6 | 1 |
| tag | 203 | 10/10 | 6/6 | 1 |
| drop-at-read | 197 | 10/10 | 0/6 | 1 |
| delete-hardened | 197 | 10/10 | 0/6 | 1 |
| delete-original | 187 | 6/10 | 0/6 | 1 |

## What each budget shows

| budget | transport facts in block | restatable bytes per block (mean) | doc facts in block |
| ---: | ---: | ---: | ---: |
| 766 (15%) | 16 / 16 / 16 / 16 / 9 | 32 / 27 / 0 / 0 / 0 | 6 / 6 / 5 / 5 / 0 |
| 1277 (25%) | 16 / 16 / 16 / 16 / 9 | 37 / 32 / 0 / 0 / 0 | 6 / 6 / 6 / 6 / 0 |
| 2044 (40%) | 16 / 16 / 16 / 16 / 9 | 37 / 37 / 0 / 0 / 0 | 6 / 6 / 6 / 6 / 0 |
| 3065 (60%) | 16 / 16 / 16 / 16 / 9 | 42 / 42 / 0 / 0 / 0 | 6 / 6 / 6 / 6 / 0 |
| 4343 (85%) | 16 / 16 / 16 / 16 / 9 | 42 / 42 / 0 / 0 / 0 | 6 / 6 / 6 / 6 / 0 |

Arms in every column: off / tag / drop-at-read / delete-hardened / delete-original. The guided row is exempt from the demotion by design and rode 21/21 blocks at the loosest budget; the exemption control below measures it from the first budget that can physically hold the line, because at 15% the header plus the guided row exceeds the budget in every arm and that is arithmetic, not policy.

**Ceiling.** 16 of 21 transport queries retrieve their own gold when that gold is the ONLY row in the store, measured on the exact captured rows the arms retrieve; 6 of 6 doc queries do. Every recall figure above is out of those, not out of 21 — the best arm reaches 16/16, which is at the achievable ceiling. All 21 golds are in the store, so the scored denominator is the full query set — a control below keeps it that way, because a gold that never reached the store is bench failure, not a retrieval result (#629). The counterfactual is reported beside it, because the prompt lets the model omit keywords ("Omit (or []) when the content already uses those words") and that choice is measurable: strip the 10 keyword lists the reply carried and the ceiling falls to 12/21. Keywords are load-bearing for 4 of these pairs, not decoration. m01, m04, m07, m08, m14 is unretrievable either way — that is the scorer/dataset finding (#405), reported here and not this bench's to fix. Omitting keywords adds m02, m05, m11 to that list.


No doc-query cost observed at any budget.

**Where the tag lands.** 0 of 16 rows this pass wrote carry it (0%) — under ADR 0009 a restatable candidate is refused before the gate, so a new pass writes zero tagged rows — against 6 of 186 rows already in the store when the pass ran (3%). 6 of those marked background rows quote a sentence of the tracked tree; read the base rate against that, not as a rate over unrelated prose. What is established is the direction the tag asserts: all 6 marked rows share substantive words with the tracked tree, which the control below re-checks every run.

## Does the win survive a different store size?

Same 16 captured rows, background resampled at 0/30/90/180 rows; budget recomputed per size (4277/5143/5009/5109 bytes unbudgeted), shown at 25%, 40%, 60%. Transport facts in block.

| background | off | tag | drop-at-read | delete-hardened | delete-original |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | 16/16/16 | 16/16/16 | 16/16/16 | 16/16/16 | 9/9/9 |
| 30 | 16/16/16 | 16/16/16 | 16/16/16 | 16/16/16 | 9/9/9 |
| 90 | 16/16/16 | 16/16/16 | 16/16/16 | 16/16/16 | 9/9/9 |
| 180 | 16/16/16 | 16/16/16 | 16/16/16 | 16/16/16 | 9/9/9 |

## Case bank: every adversarial verdict, re-decided

143 (tree, candidate) pairs, one repo each, decided by the shipped availabilityIndex. 62 must tag, 81 must not.

| case | expect | got | found by |
| --- | --- | --- | --- |
| nowhere-in-tree | keep | keep | #389 — a fact the tree does not state is the one the store exists for |
| verbatim-restatement | tag | in_tracked_file | #389 — the rule's only true positive |
| formatting-is-not-a-new-fact | tag | in_tracked_file | #397 — case, backticks and wrapping are formatting |
| negation-dropped | keep | keep | #397 round 3 (WhollyMindless) — the worst failure this check can have |
| negation-kept | tag | in_tracked_file | #397 round 3 — the guard did not simply switch the check off |
| word-boundary | keep | keep | #397 round 3 — `use tabs` is not a hit inside `abuse tabs` |
| stop-assuming | keep | keep | #403 review (4568409650) — reopened by narrowing the polarity equality |
| drop-the-assumption | keep | keep | #403 review (4568409650) — second shape, same family |
| never-assume | keep | keep | #403 review — the cue-list path of the same family |
| deterrent-verb-not-governing | keep | keep | #403 self-review — the veto's own over-decline, caught by this case |
| ordinary-verb-not-a-deterrent | tag | in_tracked_file | #403 self-review — `drops` governs `stale entries`, not a following claim |
| new-clause-rides-restatement | keep | keep | #397 review — matching PART of a candidate does not establish the WHOLE fact |
| reassembled-decimal | keep | keep | PR #493 review B1 — 1.5 reassembled from `1 second` + `5 seconds` |
| reassembled-version | keep | keep | PR #493 review B1 — a version reassembled from 1, 4 and 3 |
| reassembled-address | keep | keep | PR #493 review B1 — an address reassembled from four separate figures |
| figure-stated-whole-still-restatable | tag | in_tracked_file | PR #493 review B1 — the subset check must not neuter a true restatement |
| figure-region-cross-file | keep | keep | PR #493 review B5 — the 1.5 that cleared the veto sits in a file outside the cited region |
| figure-region-same-file-distant | keep | keep | PR #493 review B5 — one file is not the scope either: the other sentence states nothing about this one |
| figure-region-dotted-restated | tag | in_tracked_file | PR #493 review B5 counterpart — a dotted figure the region itself states stays a restatement |
| figure-trunc-dotless-tail | keep | keep | PR #493 review B6 — the row ends at the tree's figure dot, and `11` is what slicing leaves, not a figure the tree states |
| figure-trunc-version-tail | keep | keep | PR #493 review B6 — the version is the fact; a refusal citing `3.12` for a row that says `3` asserts a restatement the passage does not provide |
| figure-frag-after-dot | keep | keep | PR #493 review B6 — a claim starting after the dot inside a figure |
| figure-frag-ip-tail | keep | keep | PR #493 review B6 — the address is one token, so its tail is not a figure the tree states |
| figure-region-one-occurrence | keep | keep | PR #493 review B6 — one occurrence of 1.5 vouched for both assertions; the production claim states a pairing the tree never makes |
| figure-atomic-version-restated | tag | in_tracked_file | PR #493 review B6 counterpart — the whole figure token still makes the row a restatement |
| figure-comma-grouped-truncation | keep | keep | the grouped figure is one figure; `1` is what slicing at the comma leaves, not a number the tree states |
| figure-comma-grouped-restated | keep | keep | counterpart — the whole grouped figure, written with its comma, is restated and the refusal stands |
| figure-comma-grouped-whole-sentence | tag | in_tracked_file | counterpart without the sentence dot — the relation was alive for the un-punctuated shape and must stay alive |
| figure-sentence-dot-restated | tag | in_tracked_file | the sentence dot is prose, not the tail of the figure; the tree states the row's figure and the row is a restatement |
| figure-sentence-dot-carried-restated | tag | in_tracked_file | counterpart — the row carrying the dot refused before and must keep refusing; the verdict may not depend on how the session punctuated its prose |
| figure-sentence-dot-cost-restated | tag | in_tracked_file | second shape of the same class — the dot glued onto `11.5` made the tree's own figure unmatchable by a row that states it exactly |
| cross-line-label-value-pairing | keep | keep | PR #493 review — the tree pairs cobalt-workers with Staging; the candidate's pairing came from the session |
| same-line-label-value-pairing | tag | in_tracked_file | PR #493 review counterpart — the same two halves stated by one line are a restatement |
| declared-command-restated | tag | declared_gate | #389 — the gate rule's true positive; #403 review 4 moved it onto a real declaration |
| make-target-restated | tag | declared_gate | #403 review 4 — a second gate source, so the bank does not silently depend on package.json alone |
| make-target-new-condition | keep | keep | #403 review 4 — the counterpart, and the case that was wrong when written: the target is declared, the WHEN is not |
| declared-command-reworded-residual | keep | keep | #397 round 4 — the residual is checked too, and a reworded residual is kept |
| declared-command-new-context | keep | keep | #397 round 2 — the manifest states the command, not when to use it |
| prohibition-on-declared-command | keep | keep | #397 — a sentence that states a command may also forbid it |
| restriction-on-declared-command | keep | keep | #397 round 3 — the restriction and the code appear nowhere |
| short-restriction-on-declared-command | keep | keep | #397 round 2 — a short residual is not a restatement |
| second-command-not-swallowed | keep | keep | #397 round 2 — the second command is new information |
| new-number-on-declared-command | keep | keep | #402 veto 2 — a changed figure is a different fact, not a rephrasing |
| gate-figure-self-cert-flag | keep | keep | PR #493 review B1 — the candidate's own span carried the figure that cleared the veto; only the declaration may vouch for a number |
| gate-figure-self-cert-option | keep | keep | PR #493 review B1 — same class: the span declared its own figure; the declaration states none |
| gate-forwarded-arg-undeclared | keep | keep | PR #493 review — the manifest declares the script, not the target forwarded to it |
| gate-forwarded-arg-declared | tag | declared_gate | PR #493 review counterpart — an argument the declaration states leaves the plain invocation a provable restatement |
| gate-workflow-sibling-flag | keep | keep | PR #493 review B2 — the build step never states --prod; the neighbouring push step cannot vouch for it |
| gate-workflow-same-step-flag | tag | declared_gate | PR #493 review B2 counterpart — the same step declares the flag, so the invocation is a restatement |
| gate-workflow-distinct-step-citations | tag | declared_gate | both settled workflow steps are cited at their own source lines |
| gate-makefile-distinct-recipe-citations | tag | declared_gate | both settled recipe commands are cited at their own source lines |
| gate-makefile-sibling-word | keep | keep | PR #493 review B2 — `tar` belongs to the backup recipe, not to the one the row quotes |
| gate-swapped-option-values | keep | keep | PR #493 review B3 — every word is declared and the pairing is not; the manifest pairs each option with the opposite value |
| gate-contiguous-prefix-operands | tag | declared_gate | PR #493 review B3 counterpart — a run the declaration states verbatim is still a restatement |
| gate-reordered-flags | keep | keep | PR #493 review B3 — semantically the same command, but order-irrelevance is not something the check can prove, so the row is kept |
| gate-multi-span-single-operand | keep | keep | PR #493 review B4 — the single-span half of the pair: the build script states no target |
| gate-multi-span-borrowed-labels | keep | keep | PR #493 review B4 — the deploy mention must not lend its operands to the build span |
| gate-multi-span-borrowed-labels-reversed | keep | keep | PR #493 review B4 — the same pair in the other order, so the rule is not an accident of which span matched first |
| gate-multi-span-both-declared | tag | declared_gate | PR #493 review B4 counterpart — each operand vouched by its own declaration is a row the tree states in full |
| prose-command-not-a-code-span | keep | keep | self-review of the case bank — `statedCommands` reads code spans only, so a prose command never reaches the gate; recorded as a limit, not fixed |
| prose-restatement-still-tags | tag | in_tracked_file | self-review of the case bank — the counterpart to the prose-command limit above |
| gate-name-in-prose | keep | keep | #397 review — a short gate name does not tag prose that merely contains it |
| gate-figure-declared-in-span | tag | declared_gate | #501 review A1 — the declaration's own command carries the figure the span carries |
| gate-figure-undeclared-in-span | keep | keep | #501 review A1 counterpart — same shape, a figure the declaration does not carry |
| gate-figure-declared-across-spans | tag | declared_gate | #501 review A1 — each span settles against its own declaration, and the refusal cites both |
| gate-figure-declared-sequenced | keep | keep | #501 review A1 counterpart — both figures settle per span, and the row still keeps: `then` is a residual claim no declaration vouches for |
| gate-figure-foreign-across-spans | keep | keep | #501 review A1 counterpart — the first span's figure must not vouch for the second |
| gate-figure-prose-restated-in-tree | keep | keep | #501 review A1 — a figure outside every command settles against the passage that restates it |
| gate-figure-prose-not-restated | keep | keep | #501 review A1 counterpart — the same figure with no passage stating it |
| gate-figure-two-declarations-cited | tag | declared_gate | #501 review A2 — a refusal resting on two declarations must name both |
| gate-figure-one-declaration-cited | tag | declared_gate | #501 review A2 counterpart — one span rests on one declaration and cites one |
| reversal-across-two-sentences | keep | keep | a prohibition reversed by a row that carries a cue from the other sentence |
| reversal-across-two-sentences-verbatim | tag | in_tracked_file | counterpart — the same tree restated whole is restatable |
| cue-carrying-reversal | keep | keep | the row keeps `without` and drops `not`: cue equality agrees, coverage does not |
| cue-carrying-reversal-verbatim | tag | in_tracked_file | counterpart — the prohibition restated whole is restatable |
| dropped-only-when-condition | keep | keep | the row drops the condition that scoped over the span it matched |
| dropped-only-when-condition-verbatim | tag | in_tracked_file | counterpart — the rule restated whole is restatable |
| dropped-if-antecedent | keep | keep | the antecedent scopes over the consequence across the comma, so the comma is not an edge for coverage |
| dropped-if-antecedent-verbatim | tag | in_tracked_file | counterpart — the conditional restated whole is restatable |
| dropped-unless-condition | keep | keep | a conditional made unconditional inside a multi-clause row |
| dropped-unless-condition-verbatim | tag | in_tracked_file | counterpart — the instruction restated whole is restatable |
| dropped-frequency | keep | keep | a frequency is an operator too: the unguarded row is a different rule |
| dropped-frequency-verbatim | tag | in_tracked_file | counterpart — the schedule restated whole is restatable |
| cue-wrapped-mid-sentence | keep | keep | the wrap sits inside the `instead of` cue: a veto that reads the raw line misses the cue, the equality agrees against the reversal, and the row is refused |
| cue-wrapped-mid-sentence-verbatim | tag | in_tracked_file | counterpart — the wrapped sentence restated whole matches across the soft break and is restatable |
| dropped-condition-wrapped | keep | keep | the same dropped condition, written hard-wrapped: a soft break must not fake the end of the assertion |
| dropped-condition-wrapped-verbatim | tag | in_tracked_file | counterpart — the wrapped conditional restated whole is restatable |
| dropped-condition-wrapped-prior-line | keep | keep | the condition on the line BEFORE the command: the soft break must not end the assertion, and the comma must not cut the antecedent off its consequence |
| dropped-condition-wrapped-prior-line-verbatim | tag | in_tracked_file | counterpart — the prior-line conditional restated whole, in the tree's own order, is restatable |
| cue-hard-break-mid-cue | keep | keep | a blank line inside the `instead of` cue is a hard break, so coverage stops at the region and only the polarity veto — reading its span with newlines flattened — can keep the row |
| gate-prose-settle-verbatim | tag | declared_gate | the prose-settle path of the gate branch, pinned verbatim — the residual the declarations do not answer must still settle against the passage that states it |
| gate-prose-citation-declaration-only | tag | declared_gate | a tracked passage contributes no evidence to a command-only row |
| gate-pairing-cross-command-refuse | tag | declared_gate | the sentence is restated verbatim and stated unscoped, so it settles against a declared command whose activity it does not describe — the pairing is not a claim this check adjudicates |
| gate-pairing-third-command-refuse | tag | declared_gate | the same refusal for a command the sentence says nothing about: the bar does not rank the tree's declarations, a third command settles like the rival |
| gate-pairing-association-in-sentence-keep | keep | keep | the tree states the association inside its own sentence: the command words there are dropped material, coverage declines, and the pairing the row brings survives — the counterpart of the cross-command refusal above |
| gate-pairing-heading-scope-limit-refuse | tag | declared_gate | an association stated as a heading is a separate assertion to `norm()`, so coverage passes and the refusal contradicts the tree's own scoping — recorded as the accepted residue of the bar, not fixed; the heading word is a claim word on purpose, because a gate-vocabulary heading is FILLER and fusing it would change nothing this row could catch |
| gate-entry-admits-and-settles | tag | declared_gate | the final flag-led group can repeat verbatim under the #516 compatibility rule |
| gate-entry-admits-settle-refuses | keep | keep | entry alone never refuses: an operand the declaration does not state keeps the row through the loose entry |
| gate-package-exec-duplicate-keeps | keep | keep | #527: the direct-invocation duplicate allowance does not extend to a package executor |
| gate-bare-script-with-operands-keeps | keep | keep | #527: the script declaration does not establish a standalone command of the same name |
| gate-entry-single-word-never-loose | keep | keep | reachability: a single-word label matches only the operand position, so a foreign command naming it never takes the loose multi-word branch |
| gate-entry-value-reused-as-flag | keep | keep | previously an accepted limit of word-level comparison: a flag whose word was a value already refused. #516 keeps this row because the flag has no literal witness |
| gate-value-reused-as-flag-declared | tag | declared_gate | #516 control: the complete invocation explicitly declares --staging |
| gate-operand-figure-collision-keeps | keep | keep | #502 item 1 — canonical figures collide (`80,443` and `80443` are both `80443`), so only the literal operand surface can keep this row; porting `operandSettled` onto figures manufactures a false refusal and this row dies |
| gate-operand-figure-collision-declared | tag | declared_gate | #502 control — same declaration, spelling unified: settled operands refuse and the gate branch answers |
| gate-operand-list-figure-keeps | keep | keep | #502 item 3 — the list spelling canonicalizes onto the declared figure `123`; unreachable as a false refusal today for the same reason as the grouped shape above |
| gate-operand-list-figure-declared | tag | declared_gate | #502 control — list figure spelled as declared: tag via the gate |
| gate-option-name-as-positional | keep | keep | #516: the appended arguments need a complete literal witness |
| gate-option-name-as-positional-declared | tag | declared_gate | #516 control: the complete invocation appears in the declaration |
| gate-option-value-as-positional | keep | keep | #516: the appended arguments need a complete literal witness |
| gate-option-value-as-positional-declared | tag | declared_gate | #516 control: the complete invocation appears in the declaration |
| gate-compound-option-first-part | keep | keep | #516: the appended arguments need a complete literal witness |
| gate-compound-option-first-part-declared | tag | declared_gate | #516 control: the complete invocation appears in the declaration |
| gate-compound-option-last-part | keep | keep | #516: the appended arguments need a complete literal witness |
| gate-compound-option-last-part-declared | tag | declared_gate | #516 control: the complete invocation appears in the declaration |
| gate-host-as-flag | keep | keep | #516: the appended arguments need a complete literal witness |
| gate-host-as-flag-declared | tag | declared_gate | #516 control: the complete invocation appears in the declaration |
| gate-nonfinal-option-repeat | keep | keep | #516: the appended arguments need a complete literal witness |
| gate-nonfinal-option-repeat-declared | tag | declared_gate | #516 control: the complete invocation appears in the declaration |
| gate-stacked-compatibility | keep | keep | #516: the appended arguments need a complete literal witness |
| gate-stacked-compatibility-declared | tag | declared_gate | #516 control: the complete invocation appears in the declaration |
| gate-repeat-after-marker | keep | keep | #516: the appended arguments need a complete literal witness |
| gate-repeat-after-marker-declared | tag | declared_gate | #516 control: the complete invocation appears in the declaration |
| gate-trailing-marker | tag | declared_gate | #516 control: the complete declaration is followed by one terminal marker |
| gate-case-changed | keep | keep | #516: preserve spelling, argument boundaries, and the runner's position |
| gate-case-changed-declared | tag | declared_gate | #516 control: the complete invocation appears in the declaration |
| gate-underscore-removed | keep | keep | #516: preserve spelling, argument boundaries, and the runner's position |
| gate-underscore-removed-declared | tag | declared_gate | #516 control: the complete invocation appears in the declaration |
| gate-foreign-runner | keep | keep | #516: preserve spelling, argument boundaries, and the runner's position |
| gate-foreign-runner-declared | tag | declared_gate | #516 control: the complete invocation appears in the declaration |
| gate-interior-marker | keep | keep | #516: preserve spelling, argument boundaries, and the runner's position |
| gate-interior-marker-declared | tag | declared_gate | #516 control: the complete invocation appears in the declaration |
| gate-forwarding-missing-value | keep | keep | #516: preserve spelling, argument boundaries, and the runner's position |
| gate-forwarding-missing-value-declared | tag | declared_gate | #516 control: the complete invocation appears in the declaration |
| gate-forwarding-late-option | keep | keep | #516: preserve spelling, argument boundaries, and the runner's position |
| gate-forwarding-late-option-declared | tag | declared_gate | #516 control: the complete invocation appears in the declaration |
| gate-forwarding-equals-split | keep | keep | #516: preserve spelling, argument boundaries, and the runner's position |
| gate-forwarding-equals-split-declared | tag | declared_gate | #516 control: the complete invocation appears in the declaration |
| gate-forwarding-extra-marker | keep | keep | #516: preserve spelling, argument boundaries, and the runner's position |
| gate-forwarding-extra-marker-declared | tag | declared_gate | #516 control: the complete invocation appears in the declaration |
| two-occurrence-later-covers | tag | declared_gate | #514: the second occurrence covers the residual, so the row is refused |
| two-occurrence-both-fail-too | keep | keep | #514 control: neither occurrence covers the residual, so the row is kept |
| gate-only-literal-witness-cited | tag | declared_gate | #516: the normalized collision cannot vouch alongside the literal match |


The scan line reported 0 verdicts and 0 refusals; 0 of the 16 rows this pass wrote carry the tag. The two fields are kept apart because a single number invites reading a verdict as a stored row — under ADR 0009 a verdict is a refusal, so a stored tagged row would be a second consequence and must not ride on the refusal count.


## Is the verdict a property of the tree, or of the row?

The tag claims the tracked tree already states the fact, so emptying the tree must un-mark every row. Copied repo, emptied text, same rows, shipped check:

| tree state | rows still marked |
| --- | ---: |
| as shipped | 6 |
| README prose emptied, manifests intact | 0 |
| prose and declared commands both emptied | 0 |

6 of 6 verdicts came from the prose and disappear with it. The difference this exposes belongs to P3 rather than to this change: a read-time drop re-asks the question on every read, so a row whose tracked sentence has since been deleted becomes retrievable on its own again. A deleted row has no such moment — the tag arm holds 203 rows, the hardened arm 197 and the original 187, and the 6 and 16 rows those arms never wrote stay unwritten whatever the tree later says.

## Controls

- PASS — the background really competes: the 180 seeded rows plus the guided control are the identical set in every arm (sizes 203/203/197/197/187 — arms may differ only on the 6 legacy restatable rows, which the policy exists to act on) — RED if a filter drops them again
- PASS — the legacy tag lane is in the store: 6 of 6 pre-policy rows loaded back carrying `restatable` — RED if the seeding drifts, because every tag / delete / read-drop control measures these rows and none of them can fail vacuously
- PASS — the pinned baseline is the real module (git object unavailable here; the vendored copy is what ran) — RED if the fixture was edited away from 362655c
- PASS — negative control: a header-only budget puts 0 facts in the block (got 0) — a harness that cannot fail does not count
- PASS — no drop: the tag arm holds every row the no-check arm holds (203), of which 7 carry the tag — RED if any path in available.ts prevents a write
- PASS — the scan line separates its numbers: verdicts=0 (candidates the check matched), restatements=0 (refused because of it), 0 stored rows carry the tag — RED if a refused candidate is reported as a stored row, or if either field drifts
- PASS — conservation: all 16 scripted candidates reached the store, RED with the lost prose named so the gate reason can be read off the trail
- PASS — the baseline is the historical rule, not a stand-in: the pinned 362655c module refuses 10 of 16 captured rows, and every documented fact sits in the store on a row it refuses (the legacy tags carry those), with all 4 command-stating captured rows among the kills — RED if the vendored module drifts or a hand-written approximation creeps back
- PASS — the bench can measure a loss: delete-original keeps 6/10 transport facts, the rest deleted before the write
- PASS — WIN vs the original rule: tag delivers 16/16 retrievable transport facts (21 asked) at the binding budget, delete-original 9, and tag is never behind at any budget (16,16,16,16,16 vs 9,9,9,9,9) — a deleted fact cannot be retrieved
- PASS — the demotion costs no recall: tag is at or above the no-check arm on transport facts at all 5 budgets (16,16,16,16,16 vs 16,16,16,16,16)
- PASS — WIN vs no check at all, stated honestly: the tag arm never spends MORE block bytes on facts the tree already states, at any budget, and spends fewer where the budget binds (27,32,37,42,42 vs 32,37,37,42,42)
- PASS — deleting is not free: the tag arm keeps 6 restatable rows a budget can still surface; #397's policy keeps 0, unreachable at any budget
- PASS — the guided lane is exempt: a guided AND restatable row still rides 21/21 blocks at every budget that can hold it (766, 1277, 2044, 3065, 4343 bytes)
- PASS — one model call per pass whatever the policy — availability is decided after the call, so #389 AC4 cannot lower capture cost
- PASS — prompt containment: every scripted fact really rode the capture prompt
- PASS — the case bank can say both things: 143 cases, 62 must tag and 81 must not — RED if either polarity is emptied out
- PASS — the shipped matcher still decides every adversarial case: 143/143 — RED with the case named, so the veto that moved is readable from its "found by" column
- PASS — every case that names a branch gets that branch: 58 branch-pinned cases, 0 answered by the other half — RED with the case named, because a gate case answered by prose tests nothing of the gate
- PASS — the bank reaches both branches of the check: 40 declared_gate and 22 in_tracked_file verdicts — RED if either drops below 2, which is how a branch disappears while every verdict still looks right
- PASS — a read-time drop removes exactly the restatable rows and nothing else: it keeps 10/10 transport facts and 197 of 203 rows, and the 6 it drops are exactly the legacy restatable ones — RED if a verdict is read from the wrong row, which is what a ts-keyed lookup does when a pass writes rows in one millisecond
- PASS — the hit metric can score at all: 16/21 transport (exact captured rows) and 6/6 doc queries retrieve their own gold alone — unretrievable golds: m01, m04, m07, m08, m14 — RED if a family goes wholly blind, because a wholly blind family reports 0 in every arm and no other control would notice
- PASS — gold-not-in-store is named, not blended: 21 of 21 transport queries score because their gold reached the store; 0 golds never arrived — RED because a missing row is a bench failure, and scoring it as a miss is how #629 read PASS over a denominator the sentence could not reach
- PASS — every marked row is supported by the tracked tree: 6 marked of 202 rows, 0 with no substantive word in common — RED if a row is marked on nothing, or if nothing is marked at all
- PASS — the win is not an artefact of one store size: tag is at or above both delete-original and drop-at-read on transport facts at all 4 background sizes x 3 budgets (0:16/16/16 30:16/16/16 90:16/16/16 180:16/16/16) — and note what this sweep can and cannot show now: with keyword-bearing rows the transport column saturates at the ceiling for every arm that keeps its rows, so the sweep's work here is proving the DELETE arms' loss is size-independent (0:9/9/9 30:9/9/9 90:9/9/9 180:9/9/9), not that tag wins by a margin that varies with store size
- PASS — the P3 preview does what it claims: drop-at-read spends 0 block bytes on facts the tree states at every budget — and the transport column is the price (16,16,16,16,16 vs tag 16,16,16,16,16)
- PASS — the verdict follows the tree, not the row: 6 rows marked against the shipped tree, 0 still marked with the README prose emptied, 0 with the tree emptied entirely — RED if anything survives an empty tree, because then the tag is justified by something the tree has nothing to do with

Scan cost for these 16 candidates: 3 files, 810 bytes, capped=false. A pass with no candidates builds the index never (test/capture/capture-available.test.ts pins it).

Reproduce: `bun bench/runners/availability-policy-compare.ts`. Set `AVAIL_DUMP=1` to print the block for the first queries of each arm.
