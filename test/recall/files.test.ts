// File references (POC: file-keyed surfacing) — the third retrieval axis.
//
// A row carries the files it is about. When a session touches (reads/greps) a
// file, the query carries the path, and a row whose `files` includes it should
// surface even with ZERO vocabulary overlap between the path and the row's
// prose. Like keywords, file refs are indexed and never rendered — so half of
// these tests pin the OTHER half: a file ref must never reach the model's
// context, cost a character, or forge a line.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryRoot } from "../../src/core/config/paths.ts";
import { setRepoScope } from "../../src/identity/repokey.ts";
import { formatMemory } from "../../src/inject/format.ts";
import {
  queryConcepts,
  rowConcepts,
  sharedConcepts,
} from "../../src/recall/gate.ts";
import { fileMatch, fileQuery } from "../../src/recall/file-match.ts";
import { scoreMemories } from "../../src/recall/score.ts";
import { appendMemory } from "../../src/store/files/append.ts";
import { loadAll } from "../../src/store/files/load.ts";
import type { Memory } from "../../src/store/model/memory.ts";
import { MAX_FILES, normalizeFiles } from "../../src/store/model/memory.ts";
import { removeStore } from "../helpers/remove-store.ts";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-files-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  mkdirSync(memoryRoot(), { recursive: true });
  setRepoScope(null);
});

afterEach(() => {
  setRepoScope(null);
  delete process.env.OPENCODE_MEMORY_DIR;
  removeStore(root);
});

describe("files in the store", () => {
  test("a row's file refs round-trip through disk", async () => {
    await appendMemory({
      type: "learning",
      scope: "admin-filters",
      content:
        "the related-object sidebar choices dropped their default sequence; the empty case must fall back",
      files: [
        "django/contrib/admin/filters.py",
        "django/db/models/fields/reverse_related.py",
      ],
    });
    const rows = await loadAll();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.files).toEqual([
      "django/contrib/admin/filters.py",
      "django/db/models/fields/reverse_related.py",
    ]);
  });

  test("normalizeFiles keeps case, splits commas, dedupes, caps", () => {
    expect(
      normalizeFiles([
        "A/b.py",
        "A/b.py",
        "C/d.py, E/f.py",
        "  ",
        "x".repeat(300),
      ]),
    ).toEqual(["A/b.py", "C/d.py", "E/f.py"]);
    const many = Array.from({ length: MAX_FILES + 4 }, (_, i) => `p${i}.py`);
    expect(normalizeFiles(many)).toHaveLength(MAX_FILES);
    expect(normalizeFiles("not-an-array")).toBeUndefined();
    expect(normalizeFiles([])).toBeUndefined();
  });
});

describe("file-keyed surfacing", () => {
  const fileRow = (files: string[]): Memory => ({
    ts: "2026-01-01T00:00:00.000Z",
    type: "learning",
    scope: "isolated",
    content: "unrelated prose with no shared vocabulary",
    status: "settled",
    files,
    file: "",
    index: 0,
  });

  test("a touched file path surfaces the row tagged to it, with no prose overlap", async () => {
    // The row's prose shares ZERO tokens with the path; only `files` links them.
    await appendMemory({
      type: "learning",
      scope: "sidebar-choices",
      content:
        "the related-object sidebar choices dropped their default sequence; the empty case must fall back",
      files: ["django/contrib/admin/filters.py"],
    });
    const rows = await loadAll();
    // Query is the bare path a read/grep would carry — nothing else.
    const hits = scoreMemories("django/contrib/admin/filters.py", rows, 3);
    expect(hits.map((m) => m.scope)).toContain("sidebar-choices");
  });

  test("an unrelated query does NOT surface the row (isolation)", async () => {
    await appendMemory({
      type: "learning",
      scope: "sidebar-choices",
      content:
        "the related-object sidebar choices dropped their default sequence; the empty case must fall back",
      files: ["django/contrib/admin/filters.py"],
    });
    const rows = await loadAll();
    // No path, no shared vocabulary — the row must stay silent.
    const hits = scoreMemories("database migration history squash", rows, 3);
    expect(hits.map((m) => m.scope)).not.toContain("sidebar-choices");
  });

  test("file refs are never rendered into the injected line", async () => {
    await appendMemory({
      type: "learning",
      scope: "sidebar-choices",
      content:
        "the related-object sidebar choices dropped their default sequence; the empty case must fall back",
      files: ["django/contrib/admin/filters.py"],
    });
    const rows = await loadAll();
    const rendered = formatMemory(rows[0]!);
    expect(rendered).not.toContain("filters.py");
    expect(rendered).not.toContain("django/contrib");
  });

  test("a directory-only query does not surface rows keyed to other files", async () => {
    // The reviewer's repro: reading src/other.ts filled all three pull slots
    // with unrelated rows keyed to src/{alpha,bravo,charlie}.ts, because the
    // path's SEGMENTS (src, ts) rode the prose scorer. The path channel is
    // distinct from prose-token matching: only a whole-path match counts.
    await appendMemory({
      type: "learning",
      scope: "alpha",
      content: "the alpha board sync prunes stale items every tuesday",
      files: ["src/alpha.ts"],
    });
    await appendMemory({
      type: "learning",
      scope: "bravo",
      content: "the bravo archive sweep runs from the repo root nightly",
      files: ["src/bravo.ts"],
    });
    await appendMemory({
      type: "learning",
      scope: "charlie",
      content: "the charlie deploy gate waits for the staging flag",
      files: ["src/charlie.ts"],
    });
    const rows = await loadAll();
    const hits = scoreMemories("src/other.ts", rows, 3);
    expect(hits).toHaveLength(0);
  });

  for (const path of [
    "django/contrib/admin/filters.py",
    "src/foo+bar.ts",
    "pages/[id].tsx",
  ]) {
    test(`file lookup preserves ${path} without adding a prose concept`, () => {
      const row = fileRow([path]);
      const query = fileQuery(`open ${path}`, [row]);
      expect(fileMatch(query, row.files).token).toBe(path);
      expect(sharedConcepts(row, queryConcepts(path), rowConcepts(row))).toBe(
        0,
      );
    });
  }

  test("long prompts need agreement outside the file name", () => {
    const row = fileRow(["src/pricing.ts"]);
    const query = "explain src/pricing.ts rounding rules";
    expect(scoreMemories(query, [row], 3)).toEqual([]);
    const relevant = { ...row, content: "Currency rounding uses whole cents." };
    expect(scoreMemories(query, [relevant], 3)).toEqual([relevant]);
  });

  test("pull scoring reaches a bare basename from a longer path", () => {
    const row = fileRow(["pricing.ts"]);
    expect(scoreMemories("/repo/src/pricing.ts", [row], 1)).toEqual([row]);
  });

  test("path evidence counts once and leaves dotted prose available", () => {
    const row = fileRow(["src/pricing.ts"]);
    const node = { ...row, content: "Node.js 22 is required" };
    const stem = { ...row, content: "pricing only" };
    expect(scoreMemories("explain src/pricing.ts Node.js", [node], 1)).toEqual([
      node,
    ]);
    expect(
      scoreMemories("explain src/pricing.ts pricing rules", [stem], 1),
    ).toEqual([]);
    expect(scoreMemories("src/pricing.ts ".repeat(3), [row], 1)).toEqual([row]);
    expect(scoreMemories("the", [fileRow(["docs/the"])], 1)).toEqual([]);
  });

  test("a weak filename match cannot crowd out a strong prose answer", () => {
    const answer = {
      ...fileRow([]),
      content: "database migration timeout retry uses advisory locks",
    };
    for (const key of ["apps/server/index.ts", "index.ts"]) {
      const other = { ...fileRow([key]), content: "export accounts" };
      expect(
        scoreMemories(
          "export database migration timeout retry index.ts",
          [other, answer],
          1,
        ),
      ).toEqual([answer]);
    }
  });

  test("a shared relative path breaks ties without defeating a stronger prose match", () => {
    const answer = {
      ...fileRow([]),
      content: "database migration timeout retry uses advisory locks",
    };
    const rows = ["api", "web", "shop"].map((dir) => ({
      ...fileRow([`apps/${dir}/src/index.ts`]),
      content: `export ${dir}`,
    }));
    expect(
      scoreMemories(
        "export database migration timeout retry src/index.ts",
        [...rows, answer],
        1,
      ),
    ).toEqual([answer]);
  });

  test("punctuation and spaces cannot promote part of a path to an exact hit", () => {
    for (const [term, key, fragment] of [
      ["open src/foo#bar.ts", "src/foo#bar.ts", "bar.ts"],
      ["open app/(group)/page.tsx", "app/(group)/page.tsx", "app"],
      ['read "my docs/notes.md"', "my docs/notes.md", "docs/notes.md"],
      ["src/hello world.ts", "src/hello world.ts", "world.ts"],
      ["@types/widget.ts", "@types/widget.ts", "types/widget.ts"],
    ]) {
      const row = fileRow([key]);
      const other = fileRow([fragment]);
      expect(scoreMemories(term, [other, row], 3)).toEqual([row]);
    }
  });

  test("whole file arguments and path mentions preserve the intended key", () => {
    for (const [query, key] of [
      ["[src/pricing.ts](src/pricing.ts)", "src/pricing.ts"],
      ["src/pricing.ts#L42", "src/pricing.ts"],
      ['fix "src/pricing.ts:42"', "src/pricing.ts"],
      ["@src/pricing.ts", "src/pricing.ts"],
      ["@types/widget.ts", "@types/widget.ts"],
      ["src/pricing.ts...", "src/pricing.ts"],
      ["src/recall/", "src/recall"],
      ["read ./Dockerfile", "Dockerfile"],
      ["C:\\\\repo\\\\src\\\\pricing.ts", "C:/repo/src/pricing.ts"],
      ["file:///C:/repo/src/pricing.ts", "C:/repo/src/pricing.ts"],
      ["app/(group)/page.tsx", "app/(group)/page.tsx"],
      [
        "C:\\Work Projects\\repo\\src\\pricing.ts",
        "C:/Work Projects/repo/src/pricing.ts",
      ],
    ]) {
      const row = fileRow([key]);
      expect(scoreMemories(query, [row], 1)).toEqual([row]);
    }
  });

  test("pull scoring normalizes Windows file keys", () => {
    const row = fileRow(["C:\\repo\\src\\pricing.ts"]);
    expect(scoreMemories("C:\\repo\\src\\pricing.ts", [row], 1)).toEqual([row]);
    expect(scoreMemories("read C:/REPO/src/pricing.ts", [row], 1)).toEqual([
      row,
    ]);
    expect(scoreMemories("D:/repo/src/pricing.ts", [row], 1)).toEqual([]);
  });

  test("two distinct qualified keys corroborate each other in a long prompt", () => {
    const row = fileRow(["src/pricing.ts", "lib/cache.go"]);
    const one = fileRow(["src/pricing.ts"]);
    expect(
      scoreMemories(
        "inspect src/pricing.ts lib/cache.go tomorrow",
        [one, row],
        3,
      ),
    ).toEqual([row]);
    expect(
      scoreMemories(
        "inspect ./src/pricing.ts src/pricing.ts tomorrow",
        [row],
        3,
      ),
    ).toEqual([]);
  });

  test("a file URI retains the POSIX root and a recursive glob reaches qualified keys", () => {
    const row = fileRow(["/repo/src/pricing.ts"]);
    expect(scoreMemories("file:///repo/src/pricing.ts", [row], 1)).toEqual([
      row,
    ]);
    expect(scoreMemories("**/pricing.ts", [row], 1)).toEqual([row]);
  });

  test("mixed queries prefer the literal package path over its mention fallback", () => {
    const literal = fileRow(["@types/widget.ts"]);
    const other = fileRow(["types/widget.ts"]);
    expect(scoreMemories("read @types/widget.ts", [other, literal], 1)).toEqual(
      [literal],
    );
  });

  test("a complete relative path beats a basename and preserves Unicode", () => {
    const exact = fileRow(["src/café.ts"]);
    const bare = fileRow(["café.ts"]);
    expect(scoreMemories("/repo/src/café.ts", [bare, exact], 1)).toEqual([
      exact,
    ]);
  });

  test("row concepts do not share directory segments between file keys", () => {
    const row = fileRow(["src/alpha.ts"]);
    const concepts = queryConcepts("src/other.ts");
    expect(sharedConcepts(row, concepts, rowConcepts(row))).toBe(0);
  });

  test("pull scoring preserves punctuation in an exact file key", () => {
    const exact = fileRow(["src/foo+bar.ts"]);
    const decoy = fileRow(["src/bar.ts"]);
    expect(scoreMemories("src/foo+bar.ts", [exact, decoy], 5)).toEqual([exact]);
  });

  test("pull scoring preserves brackets in an exact file key", () => {
    const row = fileRow(["pages/[id].tsx"]);
    expect(scoreMemories("pages/[id].tsx", [row], 1)).toEqual([row]);
  });

  test("punctuation cannot create a basename hit", () => {
    const row = fileRow(["src/bar.ts"]);
    expect(scoreMemories("src/foo+bar.ts", [row], 1)).toEqual([]);
  });

  test("brackets in prose preserve identifiers and do not turn checkboxes into concepts", () => {
    const join = { ...fileRow([]), content: "Join on [db_id]." };
    expect(scoreMemories("db_id", [join], 1)).toEqual([join]);
    const deploy = { ...fileRow([]), content: "[x] update schemas" };
    expect(scoreMemories("[x] deploy", [deploy], 1)).toEqual([]);
  });

  test("a qualified file key must match beyond a shared trailing directory", () => {
    const exact = fileRow(["apps/web/src/index.ts"]);
    const other = fileRow(["apps/server/src/index.ts"]);
    const bare = fileRow(["index.ts"]);
    expect(
      scoreMemories("apps/web/src/index.ts", [other, bare, exact], 3),
    ).toEqual([exact, bare]);
    expect(
      scoreMemories("/repo/apps/web/src/index.ts", [other, exact], 3),
    ).toEqual([exact]);
  });

  test("directory and prose fragments cannot match an extensionless file", () => {
    const row = fileRow(["project/build"]);
    expect(scoreMemories("build/other.ts", [row], 1)).toEqual([]);
    expect(scoreMemories("build failed", [row], 1)).toEqual([]);
    expect(scoreMemories("failed build.", [row], 1)).toEqual([]);
    expect(scoreMemories("project/build", [row], 1)).toEqual([row]);
  });
});
