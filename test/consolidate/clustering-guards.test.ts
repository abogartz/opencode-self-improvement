// The consolidation clustering edge carries the read-side guard family
// (src/recall/dedupe.ts), and the report lists clusters the ledger has never
// read instead of filtering them away. The fixtures are the measured rows:
// the recipe triple and the taxonomy series from the store the ticket quotes,
// the additive false positive ADR 0002 records, and the guard shapes from
// test/recall/. Pins in the order the design record lists them —
// docs/adr/0012.
import { describe, expect, test } from "bun:test";
import {
  clustersFor,
  proposeCluster,
  proposeConsolidations,
  type ReadSet,
} from "../../src/consolidate/propose.ts";
import { renderProposals } from "../../src/consolidate/render.ts";
import type { Memory } from "../../src/store/model/memory.ts";
import type { UseSignal } from "../../src/telemetry/ledger.ts";

let n = 0;
const mem = (over: Partial<Memory> & { content: string }): Memory => {
  n++;
  return {
    ts: `2026-12-0${(n % 8) + 1}T1${n % 9}:00:0${n % 6}.000Z`,
    type: "learning",
    scope: "build",
    file: "x.logfmt",
    index: n,
    status: "settled",
    ...over,
  };
};

// The three recipe rows, verbatim from the store the ticket quotes
// (scope fields/decimal, 2026-12-06 16:25/16:31/16:36 UTC). Pairwise
// jaccard on the consolidate metric: 0.687, 0.619, 0.761.
const RECIPE_LEAD =
  "When DecimalField.to_python() raised TypeError instead of ValidationError on dict values: fixed by catching (decimal.InvalidOperation, TypeError) around decimal.Decimal(value) in django/db/models/fields/__init__.py and re-raising the standard 'invalid' ValidationError (mirrors FloatField's except (ValueError, TypeError) pattern";
const R1625 = mem({
  content: `${RECIPE_LEAD}). Regression test test_to_python_invalid_type in tests/model_fields/test_decimalfield.py uses a dict value (lists raise ValueError 'sequence of length 3' in py3.10, so they stay out of scope). No network access to fetch PR 13023; fix implemented locally and validated: model_fields + decimal form/lookup suites pass.`,
  ts: "2026-12-06T16:25:31.567Z",
  scope: "fields/decimal",
});
const R1631 = mem({
  content: `${RECIPE_LEAD}). Regression test test_to_python_invalid_type in tests/model_fields/test_decimalfield.py uses a dict value {1: 2} (lists raise ValueError 'sequence of length 3' in py3.10, so they stay out of scope). Applied and re-validated in this checkout on 2026-12-06: model_fields + forms_tests suites pass (1068 tests, OK).`,
  ts: "2026-12-06T16:31:38.640Z",
  scope: "fields/decimal",
});
const R1636 = mem({
  content: `${RECIPE_LEAD}; upstream PR 13023). Regression test test_to_python_invalid_type in tests/model_fields/test_decimalfield.py uses a dict value {1: 2} (lists raise ValueError 'sequence of length 3' in py3.10, so they stay out of scope). NOTE: the earlier 2026-12-06 morning application was lost (working tree was clean at only commit f83b44075); fix was re-applied and re-validated the same day — model_fields + forms_tests suites pass (1068 tests, OK).`,
  ts: "2026-12-06T16:36:21.909Z",
  scope: "fields/decimal",
});

// The taxonomy series (2026-12-06 17:23/17:43 UTC share scope
// db-models-fields; 17:34/17:40 share fields/decimal).
const TAX_LEAD =
  "When DecimalField.to_python() is given a non-numeric value, a bare `except decimal.InvalidOperation` lets raw exceptions escape: decimal.Decimal() raises TypeError for dict/bytes/object and ValueError for 2- or 3-element lists (it also accepts a (sign, digits, exponent) sequence, e.g. (0,(1,),2) -> Decimal('1E+2'), so coercing with str(value) would break that).";
const T1723 = mem({
  content: `${TAX_LEAD} Fix in this checkout (django/db/models/fields/__init__.py, DecimalField.to_python): catch (decimal.InvalidOperation, TypeError, ValueError) so all of them become a field ValidationError and model.full_clean() reports the bad field cleanly (upstream PR #13023). Verified with tests/model_fields/test_decimalfield.py::test_to_python (dict/list/object cases) plus a full_clean() check.`,
  ts: "2026-12-06T17:23:54.182Z",
  scope: "db-models-fields",
});
const T1743 = mem({
  content: `${TAX_LEAD} Fix applied in this checkout (django/db/models/fields/__init__.py, DecimalField.to_python): catch (decimal.InvalidOperation, TypeError, ValueError) so all of them become a field ValidationError (upstream PR #13023). Verified: tests/model_fields/test_decimalfield.py::test_to_python extended with dict/list/object subTest cases; \`python runtests.py model_fields\` passes; the (sign, digits, exponent) tuple still parses.`,
  ts: "2026-12-06T17:43:46.792Z",
  scope: "db-models-fields",
});
const T1734 = mem({
  content:
    "When non-numeric values reach DecimalField.to_python(): dicts, arbitrary objects and bytes make the Decimal() constructor raise TypeError, while a list of 2-3 elements raises ValueError; a valid (sign, digits, exponent) sequence must still parse, so handling both exception types is what the upstream fix does instead of str()-coercing the value.",
  ts: "2026-12-06T17:34:17.273Z",
  scope: "fields/decimal",
});
const T1740 = mem({
  content:
    "When a list is passed to DecimalField.to_python() in this Django checkout: it raises ValueError, not TypeError like the dict / arbitrary-object / bytes cases, so the two non-numeric families fail with different exception types.",
  ts: "2026-12-06T17:40:15.202Z",
  scope: "fields/decimal",
});

describe("the additive false positive never clusters", () => {
  // The two BabylonDocs build commands ADR 0002 records: 0.846 on the
  // consolidate metric, over the 0.55 floor, with empty dropped-chunk
  // multisets and no polarity on either side — the additive guard is the
  // only thing that can keep two different commands apart here.
  const BUILD = mem({
    content:
      'BabylonDocs build command: run "npm run build" from the repo root (package.json).',
    scope: "BabylonDocs",
  });
  const BUILDEX = mem({
    content:
      'BabylonDocs build:example-images command: run "npm run build:example-images" from the repo root (package.json).',
    scope: "BabylonDocs",
  });

  test("no cluster at any floor, no proposal under any ledger state", () => {
    expect(clustersFor([BUILD, BUILDEX])).toEqual([]);
    // A floor loose enough that the raw edge would fire proves the guard,
    // not the floor, is what blocks the pair.
    expect(clustersFor([BUILD, BUILDEX], { jaccard: 0.1 })).toEqual([]);
    const use = (ts: string, count: number): Map<string, UseSignal> =>
      new Map([[ts, { count, last: "2026-12-06T18:00:00.000Z", terms: [] }]]);
    const ledgerStates: Array<{
      use: Map<string, UseSignal>;
      reads: ReadSet[];
    }> = [
      { use: new Map(), reads: [] },
      {
        use: use(BUILD.ts, 5),
        reads: [{ terms: ["babylondocs", "build"], rows: [BUILD.ts] }],
      },
      {
        use: use(BUILDEX.ts, 5),
        reads: [{ terms: ["babylondocs", "example"], rows: [BUILDEX.ts] }],
      },
      {
        use: new Map([...use(BUILD.ts, 3), ...use(BUILDEX.ts, 3)]),
        reads: [
          { terms: ["babylondocs", "build"], rows: [BUILD.ts, BUILDEX.ts] },
        ],
      },
    ];
    for (const state of ledgerStates) {
      const report = proposeConsolidations(
        [BUILD, BUILDEX],
        state.use,
        state.reads,
      );
      expect(report.plans).toEqual([]);
      expect(report.unmeasured).toEqual([]);
      expect(report.clusters).toBe(0);
    }
  });

  test("an eligible third row cannot bridge two distinct build commands", () => {
    const packaging = mem({
      content:
        'BabylonDocs packaging command: run "npm run build" from the repository root (package.json).',
      scope: "BabylonDocs",
    });
    expect(clustersFor([BUILD, packaging])).toHaveLength(1);
    expect(clustersFor([BUILDEX, packaging])).toHaveLength(1);

    const report = proposeConsolidations(
      [BUILD, BUILDEX, packaging],
      new Map([[BUILD.ts, { count: 1, last: BUILD.ts, terms: [] }]]),
      [{ terms: ["babylondocs", "build"], rows: [BUILD.ts] }],
    );
    expect(report.plans).toHaveLength(0);
    expect(report.rowsAfter).toBe(3);
  });
});

describe("a substitution pair folds only through the proven-reads replay", () => {
  // The bench:recall / bench:write shape ADR 0002 records: two different
  // commands that both exist, a leftover on each side. The guard family
  // does not block substitution — the replay is the only gate.
  const RECALL =
    "run bun run bench:recall to measure recall over the live dataset";
  const WRITE =
    "run bun run bench:write to measure the write gate over the live dataset";

  test("the pair clusters — substitution is not the additive class", () => {
    const groups = clustersFor([
      mem({ content: RECALL }),
      mem({ content: WRITE }),
    ]);
    expect(groups.length).toBe(1);
    expect(groups[0]!.length).toBe(2);
  });

  test("with no ledger reads it is unmeasured, never proposed", () => {
    const report = proposeConsolidations(
      [mem({ content: RECALL }), mem({ content: WRITE })],
      new Map(),
      [],
    );
    expect(report.plans).toEqual([]);
    expect(report.unmeasured.length).toBe(1);
  });

  test("the replay runs: reads the merged row cannot hold refuse the fold", () => {
    // The survivor carries the full keyword budget, so the absorbed row's
    // unique term never reaches the merged haystack. A read only that term
    // answers drops in the replay, and the fold is refused.
    const recall = mem({
      content: RECALL,
      ts: "2026-01-01T00:00:00.000Z",
    });
    const write = mem({
      content: WRITE,
      ts: "2026-06-01T00:00:00.000Z",
      kw: [
        "gate",
        "bench",
        "write",
        "latency",
        "runner",
        "budget",
        "harness",
        "measurement",
      ],
    });
    const plan = proposeCluster([recall, write], [recall, write], new Map(), [
      { terms: ["recall"], rows: [recall.ts] },
    ]);
    expect(plan.reads.length).toBe(1);
    expect(plan.bestMemberBefore).toBe(1);
    expect(plan.readsAfter).toBe(0);
    expect(plan.accepted).toBe(false);
    expect(plan.reasons.join(" ")).toInclude("reads would drop");
  });

  test("reads the merged row holds pass the replay", () => {
    const a = mem({ content: RECALL, ts: "2026-01-01T00:00:00.000Z" });
    const b = mem({ content: WRITE, ts: "2026-06-01T00:00:00.000Z" });
    const report = proposeConsolidations([a, b], new Map(), [
      { terms: ["dataset"], rows: [a.ts, b.ts] },
    ]);
    expect(report.plans.length).toBe(1);
    expect(report.plans[0]!.accepted).toBe(true);
  });
});

describe("the recipe triple", () => {
  test("one cluster of three, reported unmeasured, never proposed", () => {
    const rows = [R1625, R1631, R1636];
    const groups = clustersFor(rows);
    expect(groups.length).toBe(1);
    expect(groups[0]!.length).toBe(3);
    const report = proposeConsolidations(rows, new Map(), []);
    expect(report.clusters).toBe(1);
    expect(report.plans).toEqual([]);
    expect(report.unmeasured.length).toBe(1);
    const u = report.unmeasured[0]!;
    expect(u.reads).toEqual([]);
    expect(u.reasons.join(" ")).toInclude("unmeasured");
    // The measured pairwise band on the consolidate metric: 0.619-0.761.
    expect(u.score).toBeGreaterThanOrEqual(0.618);
    expect(u.score).toBeLessThanOrEqual(0.762);
    const text = renderProposals(report);
    expect(text).toContain("none — no cluster proved it could hold its reads.");
    expect(text).toContain("UNMEASURED CLUSTERS");
    expect(text).toContain(
      "unmeasured — resolve manually if the rows are truly the same",
    );
    for (const m of rows) expect(text).toContain(m.ts);
    // Listed, never proposed: no resolve command, no budget summary.
    expect(text).not.toContain("memory_merge_review(");
    expect(text).not.toContain("STORE");
  });
});

describe("the 17:23/17:43 pair", () => {
  test("one cluster, proposed, survivor is the ledger-credited member", () => {
    const a = T1723;
    const b = T1743;
    const use = new Map<string, UseSignal>([
      [a.ts, { count: 11, last: "2026-12-06T18:05:00.000Z", terms: [] }],
    ]);
    const reads = [{ terms: ["full_clean", "validationerror"], rows: [a.ts] }];
    const report = proposeConsolidations([a, b], use, reads);
    expect(report.clusters).toBe(1);
    expect(report.unmeasured).toEqual([]);
    expect(report.plans.length).toBe(1);
    const p = report.plans[0]!;
    expect(p.accepted).toBe(true);
    // The survivor is the member the ledger credited, and the merged prose
    // is that row's text byte-for-byte — no rewrite.
    expect(p.survivor.ts).toBe(a.ts);
    expect(p.merged.content).toBe(T1723.content);
    expect(p.reads.length).toBe(1);
    // The measured pair score on the consolidate metric: 0.826.
    expect(p.score).toBeGreaterThanOrEqual(0.826);
    expect(p.score).toBeLessThanOrEqual(0.827);
  });
});

describe("the 0.23-band restatements", () => {
  test("stay separate — the design's reach bound", () => {
    // 0.227-0.255 against everything else (measured on the consolidate
    // metric): no token floor reaches them without entering the band ADR
    // 0002 records as false-positive territory. Pinned so a later floor
    // change cannot silently eat them.
    const rows = [T1734, T1740];
    expect(clustersFor(rows)).toEqual([]);
    const report = proposeConsolidations(rows, new Map(), []);
    expect(report.clusters).toBe(0);
    expect(report.plans).toEqual([]);
    expect(report.unmeasured).toEqual([]);
  });
});

describe("the guard pins", () => {
  test("polarity: a negation on exactly one side never clusters", () => {
    // Substitution shape on purpose: the pair is not a containment and
    // scores 0.818, over the floor — only the polarity guard can keep a
    // prohibition and its permission apart.
    const prohibit = mem({
      content:
        "the deploy job never skips the signing rotation before shipping the release",
    });
    const permit = mem({
      content:
        "the deploy job skips the signing rotation before shipping the release weekly",
    });
    expect(clustersFor([prohibit, permit])).toEqual([]);
  });

  test("dropped chunks: same prose with a changed numeric fact never clusters", () => {
    // The read-side shape from test/recall/dedupe-window.test.ts: the
    // digits are the fact, and the fact changed.
    const db3 = mem({
      content:
        "the rate limiter reads its counters from redis db 3 with a five second eviction window",
    });
    const db4 = mem({
      content:
        "the rate limiter reads its counters from redis db 4 with a five second eviction window",
    });
    expect(clustersFor([db3, db4])).toEqual([]);

    const bridge = mem({
      content:
        "the rate limiter reads its counters from redis db 5 with five second eviction deadline",
    });
    expect(clustersFor([db3, bridge])).toHaveLength(1);
    expect(clustersFor([db4, bridge])).toHaveLength(1);
    expect(clustersFor([db3, db4, bridge])).toEqual([]);
    const bridges = ["deadline", "limit", "timeout", "interval", "period"].map(
      (end) => mem({ content: bridge.content.replace("deadline", end) }),
    );
    expect(clustersFor([db3, ...bridges])[0]).toHaveLength(6);
    const report = proposeConsolidations([db3, db4, ...bridges], new Map(), []);
    expect(report.clusters).toBe(0);
    expect(report.oversized).toEqual([]);
  });

  test("MIN_CONTENT: rows under the content floor never cluster", () => {
    // "run bun test" is three content tokens; nothing is comparable and
    // the floor, not the metric, is what keeps them unclustered.
    const short = "run bun test";
    expect(
      clustersFor([mem({ content: short }), mem({ content: short })]),
    ).toEqual([]);
  });
});
