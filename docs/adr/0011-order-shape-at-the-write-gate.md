# ADR 0011 — Order-shape enforcement at the write gate for auto-captured rows

Status: accepted (2026-12). Code: GATE region of `src/gate/gate.ts` (`orderRuleEnabled`, `orderShapeOf`, next to `symptomRuleEnabled`). Flag: `OPENCODE_MEMORY_ORDER`.

## Decision

A row auto-captured by the plugin must record what was observed, not what to do: a candidate tagged `auto-capture` — and not `user-guided` — whose content carries a verdict about how work should be fixed, scoped, or designed is refused at the write gate with reason `auto_capture_order` and a rephrase hint. ON by default; `OPENCODE_MEMORY_ORDER=off` is the escape hatch.

## Why

The measured failure is the whole argument: one order-shaped row was obeyed by thirteen consecutive runs producing zero fixes, where observation-shaped rows went 8/10 (`docs/what-this-proved.md`). The companion prompt rule (#674, pending — unmerged as of this ADR) shapes the distillation model's output once it merges; a model that ignores the line still ships the row, and later sessions obey what the store renders. The prompt shapes output; the gate decides storage — and this gate does not depend on #674 landing.

## Consequences

- Provenance-scoped: the gate reads the row's tags, not the writer. Manual writers stay unenforced only when they do not claim the tag — `RememberArgs` exposes `tags`, so a manual `memory_remember` that asserts `auto-capture` does face the predicate, and an order-shaped manual row claiming the tag is refused. Humans write directives on purpose through `preference`/`decision`; widening enforcement to manual rows is an owner policy call, not a gate call. A `user-guided` row is exempt because the user stated the rule.
- The predicate is three narrow subject-keyed patterns, not mood matching: observations carry modals about the code all the time ("the tuple must have exactly three elements"). Completeness is a ratchet — verdicts rephrased outside the patterns still store. The case bank (`test/gate/gate-order.test.ts`) is append-only: rows grow from real `auto_capture_blocked` evidence and none is removed, so a narrowed pattern fails the suite by flipping a bank row's verdict.
- The repair carve-out mirrors the symptom rule: a rewrite carrying the supersede target's content byte-identical is a metadata repair, not a new order. Legacy order-shaped rows stay editable; new prose against a `supersedesTs` is still refused.
- Portable round-trip: import keeps the `auto-capture` tag (`nonCaptureTags` strips only `user-guided`/`restatable`), so enforcement follows a row across machines. The converse is pinned too: import cannot attest user guidance, so a directive-shaped row that was user-guided loses its exemption on import and is refused — re-add such a rule by hand.
- Evidence: issue #679.
