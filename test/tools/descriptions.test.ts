// Tool-level description strings are delivered to every model on every request.
// The argument half of that wire is pinned by boundaries.test.ts; this file pins
// the promise text itself at the shipped surface — the registered strings — against
// literals held in this file. Expected values are NEVER imported from src or
// generated at runtime, so rewriting a shipped description must land here to pass.
// When a description moves deliberately, re-record its value and say so in the PR
// the way boundaries.test.ts records wire re-captures; never relax the equality.
// A re-record is not a done deal until the negative halves are re-proved as
// mutations: clone one pinned value into another key — the distinctness test
// must go red — and swap two confusable values — the blur test must go red.
// A green that survives both never watched the re-record happen.
//
// Negative halves: all pinned strings are pairwise distinct, and the confusable
// pair memory_status / memory_consolidate (both claim read-only reporting) never
// absorb each other's pinned promise fragments: the absence guards match in any
// letter case, so borrowing a fragment as a capitalised quote is caught — and
// these hold even if a bulk re-record carried a swapped or cloned string into the
// map above. Paraphrase that reuses no pinned fragment is prose; it stays
// review-as-text.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPlugin } from "../harness.ts";

const EXPECTED_DESCRIPTIONS: Record<string, string> = {
  memory_consolidate:
    "Propose consolidations of near-duplicate settled rows — read-only, nothing is written. Clusters same-scope same-type rows by jaccard under the read path's duplicate guards — rows under the content floor, pairs where exactly one side carries a negation the other lacks, pairs whose prose matches but whose numeric facts differ, and pairs where one side's tokens are wholly contained in the other's never cluster — picks the most recently used member as canonical (#42's rule: the row retrieval keeps landing on), and proposes it ONLY when replaying the cluster's own logged reads proves the merged row catches at least as many reads as the best single member did. A cluster with no recorded reads is listed as unmeasured and never merged on resemblance. Resolve a proposal with memory_merge_review; absorbed rows stay recoverable. The merge is deterministic — the canonical row is the survivor's prose plus the absorbed rows' aliases — because this plugin ships no model and a rewritten row cannot be diffed or audited.",
  memory_decay:
    "Retire stale open threads (status=open older than olderThanDays) by superseding them — never deleting; rows stay recoverable via memory_undo. DRY RUN BY DEFAULT: without an explicit dryRun=false this only LISTS what would retire and mutates nothing (fail-closed). A real run snapshots every affected file before the first mutation.",
  memory_evidence:
    "Read captured evidence (data only) for a date, optionally filtered by event.",
  memory_export:
    'Export active memories as a JSONL file for backup or transfer to another machine — scoped to what this session can read: its own repository plus global rows (full-store breadth belongs to a session-less call made outside the plugin, the library route; the viewer has no export route). The first line is a metadata header ({_export,version,exportedAt,count}); each later line is one JSON object {ts,type,scope,content,status,tags,issue}. The header is what lets memory_import keep repo-scoped status:"open" frontier rows — a hand-written file without it imports such rows as settled, as does an imported open row claiming repo:"global". Defaults to a unique <memory-root>/exports/<timestamp>-<unique>.jsonl (each default export gets its own file; two exports in the same second never share a path); `file` must name a path inside <memory-root>/exports (a relative path resolves against it), `scope` exports one scope. Superseded rows are not exported (history stays in the store).',
  memory_forget:
    "Delete memories by scope and type. Snapshots first, logs the reason for audit, never touches a repo.",
  memory_import:
    'Import memories from a JSONL export (see memory_export). Every row goes through the same 4-gate write pipeline as memory_remember (tagged `import`, original tags preserved), so duplicates collapse and ungrounded rows are blocked exactly as usual — those are normal tallied outcomes, not errors. Malformed lines are skipped and counted. `file` must be inside the memory root — copy the export there first. Frontier policy: status:"open" exempts a row from ref grounding, so it requires a memory_export header and cannot claim global scope; imported repo stamps are kept only when they match the importing session\'s repo, otherwise the importing repo is stamped. A stamped open row is downgraded when there is no current repo scope to verify it. Imported content is unverified by construction: injected rows surface a `[via import]` provenance marker.',
  memory_init:
    "Initialize repository memory: re-derives build/lint/test/typecheck command memories through the write gate and records an init stamp keyed on git HEAD. The stamp is plugin bookkeeping under <memory-root>/init-stamps/, not a memory row, so no session can forge it (#374). Idempotent: a no-op when the stamp matches HEAD, unless force=true (refresh after a refactor).",
  memory_list: "List memory scopes and types for discovery.",
  memory_merge_review:
    "Resolve an open merge/review gate non-destructively: mark the loser as superseded_by the survivor, and clear any supersession the survivor itself carries so the canonical row stays recallable. Both rows stay active data (the loser is recoverable via memory_undo); nothing is deleted. A session may merge exactly the rows it may read: global rows are mergeable from anywhere, but a row belonging to another repository is refused in either seat. Refuses before writing when the reason or the survivor id is missing, either id names a missing or blocklisted row, the loser is already superseded or is the survivor itself, either seat names a foreign repository's row, or the survivor's supersession was written by a row other than this review's loser (a later update's marker is never erased). A consolidation command also refuses before writing if its expected digest is missing or no longer matches the store. Later lock or I/O failures can leave partial changes; the reply names the completed retirement and failure.",
  memory_recall:
    "Look up durable project knowledge — build/test/lint commands, decisions, patterns, preferences, blockers — BEFORE searching the repo or reading files. Use for 'how do I run X', conventions, and past decisions. By scope, type, or free-text query; with no filters it returns the most recent memories. Returns at most 5 rows by default, best match first — pass `limit` when you genuinely need a wider sweep.",
  memory_remember:
    "Store a memory after the 4-gate write pipeline validates it (canonical graph, stale refs, dupes). An explicit save carries what must outlive the session: decisions made, working commands, user preferences, blockers hit, durable context, conventions. Skip anything derivable from the code or git history, small talk, and details that only mattered inside this conversation; a fact true only for the current session belongs in `session: true`, which stores no durable row. Blocked writes record evidence instead of persisting. Add `kw` — 3-5 aliases, synonyms, verb forms or the literal command a FUTURE session would search with — to make a row findable when the wording differs; keywords are indexed, never injected.",
  memory_status:
    "Read-only memory report: CONTEXT (this session's injected block, budget use, cumulative ride and abstentions), CACHE (changed epochs and provider-reported cache receipts; byte changes are not a cache-miss estimate), the block verbatim, recent blocked writes visible to this reader, STORE stats including consolidation cluster counts (clusters, provable, unmeasured — an unmeasured cluster is never merged without proven reads), and HARNESS ACTIVITY (combined and per-harness retrievals, reported session tokens, and capture estimates). Aggregate counts cover the shared store across repositories; memory ownership stays project/global. No model call.",
  memory_undo:
    "List memory snapshots, or restore one (rollback). Only snapshots inside this store's snapshots directory are accepted: pass a bare name from the list or its full path. Non-standard files in snapshots/ are not listed or restorable. SAFE BY DEFAULT: restore refuses if the current file has rows added or edited since the snapshot, and audited human/tool deletions stay deleted. Re-run with merge=true to restore AND keep divergent rows, or force=true for an explicit exact rollback. Blocklisted rows remain inactive in every mode. Rejection is absolute: no mode resurrects a row whose content a human rejected — every mode omits such rows and reports them; recovery is human-only (lift the tombstone, then restore). Rows belonging to other repositories are never restored, rewound, or dropped in any mode — their lines survive verbatim, though a restore may place them later in the shared file. Global rows are visible to every repository, so they are in every repository's rollback scope.",
  memory_update:
    "Update an existing memory (gated like remember; the prior entry is superseded, not erased). `query` selects which row to update: its exact id (ts), a clock fragment (e.g. HH:MM:SS.mmm), or a unique substring of its content. Omitting `query` targets the most recent active row of scope+type. An unmatched or ambiguous `query` fails closed and writes nothing. A prose edit carries over everything the call does not name — ordinary tags, issue, keywords, status, and the row's repository. Capture-only guidance provenance is removed from replacements. Naming a row that was already updated to exactly this content (metadata included) reports the duplicate; if its live successor holds the prose and only the metadata you name differs, the successor is updated. A failure after the write is reported as PARTIAL: the replacement is durable and memory_undo merge/force restores the old row.",
};

let root: string;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "descriptions-"));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("shipped description contract — every tool promise is pinned as a literal", () => {
  test("the registered description set is exactly the pinned set", async () => {
    const { tools } = await loadPlugin(root);
    expect(Object.keys(tools).sort()).toEqual(
      Object.keys(EXPECTED_DESCRIPTIONS).sort(),
    );
  });

  test("every shipped description is byte-identical to its pinned promise", async () => {
    const { tools } = await loadPlugin(root);
    for (const [name, expected] of Object.entries(EXPECTED_DESCRIPTIONS)) {
      expect(tools[name]?.description, name).toBe(expected);
    }
  });

  test("no two tools ship the same description", () => {
    const values = Object.values(EXPECTED_DESCRIPTIONS);
    expect(new Set(values).size).toBe(values.length);
  });

  test("status and consolidate cannot blur: each keeps its own promise vocabulary", () => {
    expect(EXPECTED_DESCRIPTIONS.memory_consolidate).not.toMatch(
      /no model call/i,
    );
    expect(EXPECTED_DESCRIPTIONS.memory_status).not.toMatch(
      /nothing is written/i,
    );
  });
});
