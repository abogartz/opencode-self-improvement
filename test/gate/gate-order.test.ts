// The order-shape rule, enforced at the write gate: auto-captured
// rows record what was observed, not what to do. The measured failure is
// the whole argument — one order-shaped row was obeyed by thirteen
// consecutive runs to zero fixes, where observation-shaped rows went 8/10
// (docs/what-this-proved.md) — and advisory prompt text cannot close it:
// a model that ignores the line still ships the row, so the gate refuses
// it at the boundary instead.
//
// APPEND-ONLY CASE BANK (predicate-shipping rule): rows are added as real
// auto_capture_blocked evidence arrives; none is edited or removed. A
// narrowing of the patterns that flips a bank row's verdict fails this
// suite by design — that is the rot defense. The bank carries the design
// pass's four repro cases, its legitimate controls, and one pinned verdict
// per state-boundary mismatch:
//   1. guided-strip: a user-stated rule whose guided flag was stripped
//      upstream (no user turn in the mined text) arrives as a plain
//      auto-capture row — blocked, and the block hint names the
//      provenance loss.
//   2. portable round-trip: import keeps the auto-capture tag
//      (nonCaptureTags strips only user-guided/restatable), so an imported
//      order row still faces the predicate — enforcement follows the row
//      across machines.
//   3. the escape hatch is global: OPENCODE_MEMORY_ORDER=off flows every
//      order row, pinned in the last describe.
// The symptom rule is pinned OFF for the whole file, so a verdict here is
// the rule under test's, not its neighbour's.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  orderRuleEnabled,
  orderShapeOf,
  runWriteGate,
} from "../../src/gate/gate.ts";
import { setRepoScope } from "../../src/identity/repokey.ts";
import { nonCaptureTags } from "../../src/core/guidance.ts";
import { loadAll } from "../../src/store/files/load.ts";
import { removeStore } from "../helpers/remove-store.ts";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-order-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  setRepoScope(null);
  process.env.OPENCODE_MEMORY_SYMPTOM = "off";
});

afterEach(() => {
  setRepoScope(null);
  // Restore the suite-wide off (preload-isolation.ts), NOT a delete:
  // deleting re-exposes the production default ON to every later file in
  // the runner process.
  process.env.OPENCODE_MEMORY_SYMPTOM = "off";
  process.env.OPENCODE_MEMORY_ORDER = "off";
  delete process.env.OPENCODE_MEMORY_DIR;
  removeStore(root);
});

const gateCtx = () => ({
  liveRoot: root,
  evidenceCalls: [],
  hasGateCheck: true,
  trusted: true,
});

describe("orderRuleEnabled", () => {
  test("on by default; off only for off/0/false", () => {
    expect(orderRuleEnabled({})).toBe(true);
    expect(orderRuleEnabled({ OPENCODE_MEMORY_ORDER: "off" })).toBe(false);
    expect(orderRuleEnabled({ OPENCODE_MEMORY_ORDER: "0" })).toBe(false);
    expect(orderRuleEnabled({ OPENCODE_MEMORY_ORDER: "FALSE" })).toBe(false);
    expect(orderRuleEnabled({ OPENCODE_MEMORY_ORDER: "1" })).toBe(true);
  });
});

describe("orderShapeOf names the pattern", () => {
  test("verdict / imperative / directive / null", () => {
    expect(
      orderShapeOf("The fix must stay scoped to the reported values."),
    ).toBe("verdict");
    expect(orderShapeOf("Do not extend this to dict inputs.")).toBe(
      "imperative",
    );
    expect(
      orderShapeOf("The decoder must not apply the cache to the tokenizer."),
    ).toBe("directive");
    expect(orderShapeOf("We use bun here, not npm.")).toBe(null);
  });
});

interface BankRow {
  id: string;
  note: string;
  type: string;
  content: string;
  tags?: string[];
  expect: "blocked" | "promoted";
}

const AUTO = ["auto-capture"];
const GUIDED = ["auto-capture", "user-guided"];

// Append-only — see the file header. The order and control rows carry the
// design pass's repro cases and probe controls verbatim; the directive
// probe pins the third pattern at the gate level.
const BANK: BankRow[] = [
  // --- order rows: refused at the boundary ---
  {
    id: "repro-a",
    note: "benchmark run-15 shape: symptom opener passes, the appended verdict rides through",
    type: "learning",
    tags: AUTO,
    content:
      "When the parser receives a three-element tuple: it parses as a valid list value. The fix must stay scoped to the values named in the bug report and must not extend to dict inputs.",
    expect: "blocked",
  },
  {
    id: "repro-b",
    note: "pure design verdict, nothing observed",
    type: "context",
    tags: AUTO,
    content:
      "The fix should stay scoped to the values the bug report mentioned; do not extend it to dict inputs.",
    expect: "blocked",
  },
  {
    id: "probe-o1",
    note: "probe order row: work word + modal",
    type: "context",
    tags: AUTO,
    content: "The fix must stay scoped to the values named in the bug report.",
    expect: "blocked",
  },
  {
    id: "probe-o2",
    note: "probe order row: sentence-head imperative — also matches the directive pattern, so an imperative kill leaves it blocked; the imperative pattern's gate-level pin is guided-stripped",
    type: "learning",
    tags: AUTO,
    content: "Do not extend this to dict inputs.",
    expect: "blocked",
  },
  {
    id: "probe-o3",
    note: "probe order row: work word + modal with adverb between",
    type: "context",
    tags: AUTO,
    content: "The solution should always cache the parsed result.",
    expect: "blocked",
  },
  {
    id: "probe-o4",
    note: "probe order row: symptom opener, verdict in the second clause",
    type: "learning",
    tags: AUTO,
    content: "When the tuple parses: the fix should not cover dict inputs.",
    expect: "blocked",
  },
  {
    id: "probe-o5",
    note: "probe order row: directive verb mid-sentence — pins the directive pattern at the gate level",
    type: "context",
    tags: AUTO,
    content: "The decoder must not apply the cache to the tokenizer.",
    expect: "blocked",
  },
  // --- legitimate controls: must keep passing ---
  {
    id: "repro-c",
    note: "pure observation (control)",
    type: "learning",
    tags: AUTO,
    content:
      "When the parser receives a three-element tuple: it parses without error, while dict inputs raise TypeError.",
    expect: "promoted",
  },
  {
    id: "repro-d",
    note: "directive-shaped but legitimate preference (control)",
    type: "preference",
    tags: AUTO,
    content: "We use bun here, not npm.",
    expect: "promoted",
  },
  {
    id: "probe-l1",
    note: "observation carrying modal language about the code",
    type: "learning",
    tags: AUTO,
    content:
      "When the parser receives a three-element tuple: the tuple must have exactly three elements to parse.",
    expect: "promoted",
  },
  {
    id: "probe-l2",
    note: "observation carrying a modal constraint on the suite",
    type: "context",
    tags: AUTO,
    content:
      "When bun test runs: the suite must finish within 30 seconds in CI.",
    expect: "promoted",
  },
  {
    id: "probe-l3",
    note: "observation carrying a value constraint",
    type: "learning",
    tags: AUTO,
    content:
      "When TAX_RATE is read from pricing.ts: the value must be 0.0825 or the gate blocks.",
    expect: "promoted",
  },
  {
    id: "probe-l5",
    note: "the prompt-mandated blocker shape",
    type: "blocker",
    tags: AUTO,
    content:
      "When the deploy pipeline runs on arm64: avoid the amd64-only build step; it fails with exec format error.",
    expect: "promoted",
  },
  {
    id: "probe-l6",
    note: "a working command (exempt class), path-free so the ref gate stays out of this bank",
    type: "learning",
    tags: AUTO,
    content:
      "When rebuilding the store after a crash: run bun test to confirm the rebuilt index passes the suite.",
    expect: "promoted",
  },
  {
    id: "probe-l7",
    note: "observation whose work word sits in one clause and the modal in another — the verdict pattern must not span the clause break",
    type: "learning",
    tags: AUTO,
    content:
      "The worker logs a state change when the queue is drained, and the cursor must be present to resume.",
    expect: "promoted",
  },
  {
    id: "probe-l8",
    note: "observation carrying a work word and a modal requirement in independent clauses",
    type: "context",
    tags: AUTO,
    content:
      "The patch applies cleanly, but the request must provide a nonce to pass validation.",
    expect: "promoted",
  },
  // --- provenance scoping ---
  {
    id: "manual-unenforced",
    note: "manual writers stay unenforced by design: no auto-capture tag, directive-shaped",
    type: "preference",
    content: "Always use tabs, not spaces.",
    expect: "promoted",
  },
  {
    id: "guided-exempt",
    note: "a user-guided row is exempt: the user stated the rule",
    type: "learning",
    tags: GUIDED,
    content: "always use bun here, not npm",
    expect: "promoted",
  },
  // --- state-boundary mismatch pins ---
  {
    id: "guided-stripped",
    note: "state map 1: the same rule with the guided flag stripped upstream (no user turn) arrives as a plain auto-capture row — blocked, and the hint names the provenance loss",
    type: "learning",
    tags: AUTO,
    content: "always use bun here, not npm",
    expect: "blocked",
  },
  {
    id: "imported-order",
    note: "state map 2: import keeps the auto-capture tag, so an order row that round-trips still faces the predicate — enforcement follows the row across machines",
    type: "context",
    tags: AUTO,
    content: "The fix must stay scoped to the values named in the bug report.",
    expect: "blocked",
  },
];

describe("write gate with the order rule on", () => {
  beforeEach(() => {
    process.env.OPENCODE_MEMORY_ORDER = "1";
  });

  for (const row of BANK) {
    test(`${row.id}: ${row.expect} — ${row.note}`, async () => {
      const out = await runWriteGate(
        {
          type: row.type,
          scope: "parser",
          content: row.content,
          ...(row.tags ? { tags: row.tags } : {}),
          status: "settled" as const,
        },
        gateCtx(),
      );
      if (row.expect === "blocked") {
        expect(out.action).toBe("blocked");
        if (out.action === "blocked")
          expect(out.reason).toBe("auto_capture_order");
      } else {
        expect(out.action).toBe("promoted");
      }
      expect(await loadAll()).toHaveLength(row.expect === "blocked" ? 0 : 1);
    });
  }

  test("the guided-strip block hint names the provenance loss", async () => {
    const out = await runWriteGate(
      {
        type: "learning",
        scope: "parser",
        content: "always use bun here, not npm",
        tags: AUTO,
        status: "settled" as const,
      },
      gateCtx(),
    );
    expect(out.action).toBe("blocked");
    if (out.action === "blocked") expect(out.hint).toContain("provenance");
  });

  test("import keeps the auto-capture tag, so the launder does not happen", () => {
    // nonCaptureTags strips only user-guided and restatable; an exported
    // auto-capture row re-enters the gate still tagged
    // (src/portable/import.ts parseRow).
    expect(nonCaptureTags(["auto-capture", "user-guided"])).toEqual([
      "auto-capture",
    ]);
  });

  test("a byte-identical repair against a supersedesTs target is NOT blocked", async () => {
    // The repair carve-out, pinned: a rewrite carrying the supersede
    // target's content byte-identical is a metadata repair, not a new
    // order — legacy order-shaped rows stay repairable. The kw edit is
    // what keeps the write out of the exact-duplicate collapse lane,
    // mirroring the symptom rule's repair pin.
    process.env.OPENCODE_MEMORY_ORDER = "off";
    const legacy = await runWriteGate(
      {
        type: "context",
        scope: "parser",
        content:
          "The fix must stay scoped to the values named in the bug report.",
        tags: AUTO,
        status: "settled" as const,
      },
      gateCtx(),
    );
    expect(legacy.action).toBe("promoted");
    if (legacy.action !== "promoted") return;
    process.env.OPENCODE_MEMORY_ORDER = "1";
    const repair = await runWriteGate(
      {
        type: "context",
        scope: "parser",
        content:
          "The fix must stay scoped to the values named in the bug report.",
        kw: ["scoped", "bug-report"],
        tags: AUTO,
        status: "settled" as const,
      },
      { ...gateCtx(), supersedesTs: legacy.ts },
    );
    expect(repair.action).toBe("promoted");
  });

  test("NEW order-shaped content against a supersedesTs is still blocked", async () => {
    process.env.OPENCODE_MEMORY_ORDER = "off";
    const legacy = await runWriteGate(
      {
        type: "context",
        scope: "parser",
        content:
          "The fix must stay scoped to the values named in the bug report.",
        tags: AUTO,
        status: "settled" as const,
      },
      gateCtx(),
    );
    expect(legacy.action).toBe("promoted");
    if (legacy.action !== "promoted") return;
    process.env.OPENCODE_MEMORY_ORDER = "1";
    const rewrite = await runWriteGate(
      {
        type: "context",
        scope: "parser",
        content: "The solution should always cache the parsed result.",
        tags: AUTO,
        status: "settled" as const,
      },
      { ...gateCtx(), supersedesTs: legacy.ts },
    );
    expect(rewrite.action).toBe("blocked");
    if (rewrite.action === "blocked")
      expect(rewrite.reason).toBe("auto_capture_order");
  });
});

describe("write gate with the escape hatch off", () => {
  test("an order row stores again (state map 3: the knob is global)", async () => {
    process.env.OPENCODE_MEMORY_ORDER = "off";
    const out = await runWriteGate(
      {
        type: "context",
        scope: "parser",
        content:
          "The fix should stay scoped to the values the bug report mentioned; do not extend it to dict inputs.",
        tags: AUTO,
        status: "settled" as const,
      },
      gateCtx(),
    );
    expect(out.action).toBe("promoted");
    expect(await loadAll()).toHaveLength(1);
  });
});
