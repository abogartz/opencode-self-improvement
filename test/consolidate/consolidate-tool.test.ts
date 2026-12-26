//through the shipped tool: memory_consolidate proposes, reports, and never
// writes. The store before and after the call must be byte-identical.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryRoot } from "../../src/core/config/paths.ts";
import { resetState } from "../../src/core/state.ts";
import { appendMemory } from "../../src/store/files/append.ts";
import { loadAll, memoryFiles } from "../../src/store/files/load.ts";
import { recordHits } from "../../src/telemetry/ledger.ts";
import { loadPlugin } from "../harness.ts";
import { removeStore } from "../helpers/remove-store.ts";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-consol-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  mkdirSync(memoryRoot(), { recursive: true });
  resetState();
});

afterEach(() => {
  delete process.env.OPENCODE_MEMORY_DIR;
  removeStore(root);
});

const A =
  "the arm64 build box compiles the flimflam pipeline with bun build and no extra flags";
const B =
  "the arm64 build box compiles the flimflam pipeline with bun build without extra flags at all";
const C =
  "finance reconciles the zebra brasserie ledger nightly and mails a digest before opening bell";

function resolveCommands(report: string) {
  return Array.from(
    report.matchAll(
      /resolve: memory_merge_review\(loser="([^"]+)", survivor="([^"]+)", reason="([^"]+)", consolidate=true(?:, expected="([^"]+)")?\)/g,
    ),
    ([, loser, survivor, reason, expected]) => ({
      loser,
      survivor,
      reason,
      consolidate: true,
      expected,
    }),
  );
}

describe("memory_consolidate tool", () => {
  test("oversized sightings stay separate from plans and respect visibility and scope", async () => {
    const plugin = await loadPlugin(root);
    try {
      const ctx = { sessionID: "ses_oversized" };
      const insert = async (scope: string, count: number, repo?: string) => {
        for (let i = 0; i < count; i++)
          await appendMemory({
            type: "learning",
            scope,
            status: "settled",
            content: `${A} variant${String.fromCharCode(97 + i)}`,
            repo,
          });
      };
      await insert("large", 7);
      await insert("private", 10, "other-repo");
      await insert("small", 2);
      const small = (await loadAll()).filter((m) => m.scope === "small");
      await recordHits("recall", ctx.sessionID, small, [
        "arm64",
        "build",
        "flimflam",
      ]);
      const bytes = async () =>
        (await memoryFiles()).map((path) => [path, readFileSync(path)]);
      const before = await bytes();
      const report = await plugin.tools.memory_consolidate!.execute({}, ctx);
      expect(report.content).toContain("learning/large  7 rows");
      expect(report.content).toContain("limit of 6");
      expect(report.content).not.toContain("private");
      expect(resolveCommands(report.content)).toHaveLength(1);
      const scoped = await plugin.tools.memory_consolidate!.execute(
        { scope: "small" },
        ctx,
      );
      expect(scoped.content).not.toContain("large");
      const status = await plugin.tools.memory_status!.execute({}, ctx);
      expect(status.content).toContain("1 cluster · 1 provable · 0 unmeasured");
      expect(status.content).toContain("2 oversized");
      expect(status.content).not.toContain("learning/private");
      expect(await bytes()).toEqual(before);
    } finally {
      await plugin.cleanup();
    }
  });
  test("consolidating an open row refuses before either row changes", async () => {
    const plugin = await loadPlugin(root);
    try {
      const fields = { type: "learning", scope: "build" };
      const survivor = await appendMemory({
        ...fields,
        content: A,
        status: "settled",
      });
      const loser = await appendMemory({
        ...fields,
        content: B,
        status: "open",
        kw: ["feldspar"],
      });
      const storedBytes = async () =>
        (await memoryFiles()).map((path) => [path, readFileSync(path)]);
      const before = await storedBytes();
      expect(before.length).toBeGreaterThan(0);
      const result = await plugin.tools.memory_merge_review!.execute(
        { loser, survivor, reason: "duplicate build notes", consolidate: true },
        { sessionID: "ses_consolidate_open" },
      );
      expect(result.content).toContain("Consolidation blocked");
      expect(await storedBytes()).toEqual(before);
    } finally {
      await plugin.cleanup();
    }
  });

  test.each([2, 3])(
    "applying the proposed commands preserves all %i measured keyword searches",
    async (count) => {
      const plugin = await loadPlugin(root);
      const ctx = { sessionID: "ses_consolidate_replay" };
      const rows = [
        { content: A, keyword: "cinnabar" },
        { content: B, keyword: "feldspar" },
        {
          content:
            "the arm64 build host compiles the flimflam pipeline with bun build and no extra flags",
          keyword: "vermillion",
        },
      ].slice(0, count);
      try {
        for (const { content, keyword } of rows) {
          await appendMemory({
            type: "learning",
            scope: "build",
            status: "settled",
            content,
            kw: [keyword],
          });
        }
        const recall = async (keyword: string) =>
          (await plugin.tools.memory_recall!.execute({ query: keyword }, ctx))
            .content;
        for (const { content, keyword } of rows) {
          expect(await recall(keyword)).toContain(content);
        }

        const report = await plugin.tools.memory_consolidate!.execute({}, ctx);
        expect(report.content).toMatch(
          new RegExp(`reads  ${count} logged .*merged ${count}`),
        );
        const commands = resolveCommands(report.content);
        expect(commands).toHaveLength(count - 1);
        for (const command of commands) {
          const result = await plugin.tools.memory_merge_review!.execute(
            command,
            ctx,
          );
          expect(result.content).toContain("Resolved merge:");
        }
        const active = (await loadAll()).filter((row) => !row.superseded_by);
        expect(active).toHaveLength(1);
        const canonical = active[0]!;
        expect(canonical.ts).toBe(commands[0]!.survivor);
        for (const { keyword } of rows) {
          expect(await recall(keyword)).toContain(canonical.content);
        }
      } finally {
        await plugin.cleanup();
      }
    },
  );

  test.each(["overlapping proposals", "reversed steps", "legacy command"])(
    "%s cannot retire a row on an unverified keyword projection",
    async (scenario) => {
      const plugin = await loadPlugin(root);
      const ctx = { sessionID: "ses_stale_proposal" };
      const run = async (name: string, args: Record<string, unknown>) =>
        (await plugin.tools[name]!.execute(args, ctx)).content;
      const append = (content: string, kw: string[]) =>
        appendMemory({
          type: "learning",
          scope: "build",
          status: "settled",
          content,
          kw,
        });
      const recall = (query: string) => run("memory_recall", { query });
      const files = async () =>
        (await memoryFiles()).map((path) => readFileSync(path));
      try {
        const survivor = await append(A, [
          "alabaster",
          "basalt",
          "cinnabar",
          "dolomite",
          "emerald",
          "fluorite",
          "galena",
        ]);
        const firstLoser = await append(B, ["hematite"]);
        expect(await recall("hematite")).toContain(B);
        await Bun.sleep(5);
        expect(await recall("alabaster")).toContain(A);
        const initial = await run("memory_consolidate", {});
        expect(initial).toMatch(/reads  2 logged .*merged 2/);
        const [first] = resolveCommands(initial);
        expect(first).toMatchObject({ loser: firstLoser, survivor });
        let command: Record<string, unknown> = first!;
        if (scenario === "legacy command") {
          command = { ...command, expected: undefined };
        } else {
          // A one-word substitution of A, not a superset: the additive
          // guard keeps a superset row out of the cluster (docs/adr/0012),
          // so the overlap vehicle is a pair the classifier reads as a
          // changed restatement — 0.857 on the consolidate metric, over
          // the scenario floor and apart from the A/B edge.
          const secondLoser = await append(
            "the arm64 build box compiles the flimflam service with bun build and no extra flags",
            ["ilmenite"],
          );
          const overlap = scenario === "overlapping proposals";
          const report = await run("memory_consolidate", {
            jaccard: overlap ? 0.8 : 0.55,
          });
          const commands = resolveCommands(report);
          expect(commands).toHaveLength(overlap ? 1 : 2);
          const last = commands.at(-1)!;
          expect(last).toMatchObject({ loser: secondLoser, survivor });
          if (overlap) {
            expect(await run("memory_merge_review", last)).toContain(
              "Resolved merge:",
            );
          } else {
            command = last;
          }
        }
        const before = await files();
        expect(await run("memory_merge_review", command)).toContain(
          "Run memory_consolidate again",
        );
        expect(await files()).toEqual(before);
        expect(await recall("hematite")).toContain(B);
      } finally {
        await plugin.cleanup();
      }
    },
  );

  test("it proposes the near-duplicates and leaves the store byte-identical", async () => {
    const p = await loadPlugin(process.cwd());
    for (const content of [A, B, C]) {
      await appendMemory({
        type: "learning",
        scope: "build",
        content,
        status: "settled",
      });
    }
    // Give the cluster a read history, or the acceptance rule refuses to judge
    // it on resemblance alone (which is the whole point of the rule).
    const rows = await loadAll();
    const ab = rows.filter((m) => m.content === A || m.content === B);
    await recordHits("recall", "ses_con", ab, [
      "arm64",
      "build",
      "box",
      "flimflam",
    ]);

    const before = await loadAll();
    const rep = await p.tools.memory_consolidate!.execute({});

    expect(rep.content).toContain("nothing was written");
    expect(rep.content).toContain("2 rows → 1");
    expect(rep.content).toContain("memory_merge_review(");
    // The unrelated row is not in any proposal.
    expect(rep.content).not.toContain("zebra");
    // And the store is untouched: same rows, same order, same supersession.
    const after = await loadAll();
    expect(after.length).toBe(before.length);
    expect(after.map((m) => `${m.ts}:${m.superseded_by ?? "-"}`)).toEqual(
      before.map((m) => `${m.ts}:${m.superseded_by ?? "-"}`),
    );
  });

  test("with no read history it reports unmeasured clusters rather than proposing", async () => {
    const p = await loadPlugin(process.cwd());
    await appendMemory({
      type: "learning",
      scope: "build",
      content: A,
      status: "settled",
    });
    await appendMemory({
      type: "learning",
      scope: "build",
      content: B,
      status: "settled",
    });
    const rep = await p.tools.memory_consolidate!.execute({});
    expect(rep.content).toContain("none");
    expect(rep.content).not.toContain("memory_merge_review(");
  });

  test("scope limits the pass to the rows you asked about", async () => {
    const p = await loadPlugin(process.cwd());
    await appendMemory({
      type: "learning",
      scope: "build",
      content: A,
      status: "settled",
    });
    await appendMemory({
      type: "learning",
      scope: "build",
      content: B,
      status: "settled",
    });
    await appendMemory({
      type: "learning",
      scope: "finance",
      content: C,
      status: "settled",
    });
    const rows = await loadAll();
    await recordHits(
      "recall",
      "ses_c2",
      rows.filter((m) => m.scope === "build"),
      ["arm64", "build", "box"],
    );
    const rep = await p.tools.memory_consolidate!.execute({ scope: "finance" });
    expect(rep.content).toContain("none");
  });
});
