# Notes, not orders: what the memory benchmark proved

This page is for people running opencode with the self-improvement memory plugin — the
plugin that writes down what your agent learns and reads it back on the next task. One
question drove it: does the memory actually help you? Short answer: yes, and here are the
numbers. But only if the rows it writes read like notes from a coworker, not orders from a
manager. The difference between the two is one rule about what gets written down, and it
is the difference between an agent that gets faster every week and an agent that gets
stuck.

## The experiment, in plain units

We gave a small local model — Qwen4-35B, the low-thinking variant, on a llama.cpp box on
the local network — a real Django bug (SWE-bench Verified's django__django-13023: a field
that leaks a raw TypeError where a proper validation error belongs) and let it keep memory
across attempts. Twenty-four runs on that one bug, counted as of 2026-12-06: thirteen with
the plugin as it shipped (0.42.7), ten after a one-rule change to what the plugin records,
and one with the plugin turned off entirely, as a control. A run is one full attempt at the
bug, start to finish. Fix rate means the fraction of runs whose patch passes both failing
tests. Everything below is counted from the run records.

| Condition | Fix rate | Speed |
|---|---|---|
| Memory off (control) | 1/1 | 848 s |
| Memory on, note-style rows | 8/10 | 128–535 s |
| Memory on, order-style rows | 0/13 | — |

## The good news first

The model alone can fix the bug. In the control run — plugin off, nothing read, nothing
written — it solved it. It took 848 seconds and 34 shell commands, because it had to derive
everything from scratch. But it got there.

With clean memory, it gets there faster. The ten note-style runs solved 8 of 10, and the
last seven in a row. The four quickest finished in 128 to 243 seconds — 3.5 to 6.6 times
faster than the control — because each run left behind useful rows (how to run the tests,
which tool is broken in this workspace, which exceptions the code actually raises) and the
next run picked them up instead of rediscovering them. Run 30 wrote down the exception
taxonomy; the six runs after it resolved 6/6, and the last four finished in under four
minutes. The memory compounds.

## The failure we found, and the one rule that fixed it

Here is the part worth knowing, because it is the difference between a plugin that helps
and a plugin that hurts.

In the original series, run 15 wrote a row that read like an order: the fix "must stay
scoped" to the values the bug report mentioned. Run 16 read that row and obeyed it. So did
runs 17 through 26. Thirteen runs, zero fixes. The row was not wrong about the facts. It
was wrong to be a rule. Eight times an agent was exposed to that row's guidance and eight
times it followed it, even when its own experiments pointed somewhere broader.

The fix was one rule about what the plugin writes down: when it distills a row from the
agent's own experiments, it records what was observed and where — never a verdict about
what the fix must or must not do. Working commands and environment facts are exempt. That
is the whole change. Same model, same task, same settings, same starting memory file. The
next ten runs went 8/10, last seven straight, and the rows that accumulated read like a lab
notebook: "list values raise ValueError, dict values raise TypeError, and a three-element
tuple is actually valid input." No row tells a later run what to conclude. Run 30 read run
28's narrower recipe row and broadened the fix anyway — a note informs; an order obeys.

## What this means for you

Your agent's memory is an amplifier. With rows that read like notes, it amplifies what the
model already does well: the same fix, several times faster, and the knowledge survives
from run to run. With rows that read like orders, it amplifies the first wrong conclusion
the agent ever writes, and thirteen runs is how long that takes to become a wall. The
plugin now writes notes by default: since #679 the shape is decided at the write gate,
not only prompted — an auto-captured row that reads as an order is refused at the
boundary. If you write your own rows by hand with the remember tool, write them the same
way: state what you observed, and leave the conclusion to the reader.

## What this does not prove

One task, not many: this is a 24-run cell on django__django-13023, so the 8/10 and the
0/13 are one task's numbers, not a law. The control is a single run. The speedup is an
efficiency claim — the control also reached the correct fix. And near-duplicate rows still
slip past the dedup check (four near-copies of the same taxonomy row accumulated in the
note-style series); for observation rows that repetition did no harm, unlike the order
rows.