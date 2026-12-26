import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryRoot } from "../../src/core/config/paths.ts";
import { setRepoScope } from "../../src/identity/repokey.ts";
import { GATE_ENV } from "../../src/recall/gate.ts";
import { appendMemory } from "../../src/store/files/append.ts";
import { loadPlugin } from "../harness.ts";
import { removeStoreAsync } from "../helpers/remove-store.ts";

const content = "unrelated prose with no shared vocabulary";

async function recallRows(
  rows: Array<{ files?: string[]; content: string }>,
  query: string,
): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "osi-file-tool-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  delete process.env[GATE_ENV];
  setRepoScope(null);
  mkdirSync(memoryRoot(), { recursive: true });
  let loaded: Awaited<ReturnType<typeof loadPlugin>> | undefined;
  try {
    for (const row of rows)
      await appendMemory({
        type: "learning",
        scope: "isolated",
        content: row.content,
        files: row.files,
      });
    loaded = await loadPlugin(root);
    return await loaded.tool.memory_recall!.execute({ query, limit: 5 });
  } finally {
    await loaded?.cleanup();
    setRepoScope(null);
    delete process.env.OPENCODE_MEMORY_DIR;
    delete process.env[GATE_ENV];
    await removeStoreAsync(root);
  }
}

function recall(files: string[], query: string): Promise<string> {
  return recallRows([{ files, content }], query);
}

test("registered recall finds a bare basename file key", async () => {
  expect(await recall(["pricing.ts"], "pricing.ts")).toContain(content);
});

test("a stopword needs a qualified path to match a file", async () => {
  expect(await recall(["docs/the"], "the")).toContain("No matching memories");
  expect(await recall(["docs/the"], "docs/the")).toContain(content);
});

test("registered recall recognizes paths in commands, links and diagnostics", async () => {
  for (const query of [
    "run `bun test src/pricing.ts`",
    "fix it (see src/pricing.ts).",
    "[src/pricing.ts](src/pricing.ts)",
    "src/pricing.ts#L42",
    "src/pricing.ts(42,5): error TS2322",
    'fix "src/pricing.ts:42"',
  ])
    expect(await recall(["src/pricing.ts"], query)).toContain(content);
});

test("ambiguous file hits leave room for the prose answer in mixed queries", async () => {
  const answer = "database migration timeout retry uses advisory locks";
  for (const same of [true, false]) {
    const rows = ["server", "email", "notify", "manage", "data"].map((dir) => ({
      files: [same ? "src/index.ts" : `apps/${dir}/src/index.ts`],
      content: `decoy ${dir}`,
    }));
    expect(
      await recallRows(
        [...rows, { content: answer }],
        "why does database migration timeout retry fail in src/index.ts",
      ),
    ).toContain(answer);
  }
});

test("a correction can use an absolute path or just mention the file in prose", async () => {
  const stem =
    "src/pricing.ts computes currency values using the standard rounding helper named";
  for (const files of [["C:/repo/src/pricing.ts"], undefined]) {
    const result = await recallRows(
      [
        { files: ["src/pricing.ts"], content: `${stem} legacyround` },
        { files, content: `${stem} centsround` },
      ],
      "src/pricing.ts",
    );
    expect(result).toContain("centsround");
    expect(result).not.toContain("legacyround");
  }
});

test("quotes and mentions keep the exact file in the default window", async () => {
  const rows = ["server", "email", "notify", "manage", "data"].map((dir) => ({
    files: [`apps/${dir}/index.ts`],
    content: `decoy ${dir}`,
  }));
  for (const query of ['"index.ts"', "@index.ts"]) {
    expect(
      await recallRows([...rows, { files: ["index.ts"], content }], query),
    ).toContain(content);
  }
});

test("registered recall scores a longer path against a file key", async () => {
  expect(await recall(["src/pricing.ts"], "/repo/src/pricing.ts")).toContain(
    content,
  );
});

test("registered recall reaches a bare basename from a longer path", async () => {
  expect(await recall(["pricing.ts"], "/repo/src/pricing.ts")).toContain(
    content,
  );
});

test("registered recall normalizes an identical Windows path", async () => {
  expect(
    await recall(["C:\\repo\\src\\pricing.ts"], "C:\\repo\\src\\pricing.ts"),
  ).toContain(content);
});

test("registered recall keeps an unrelated Windows file out", async () => {
  expect(
    await recall(["C:\\repo\\src\\pricing.ts"], "C:\\repo\\src\\other.ts"),
  ).toContain("No matching memories");
});

test("registered recall preserves punctuation in an exact file key", async () => {
  const result = await recallRows(
    [
      { files: ["src/foo+bar.ts"], content: "exact punctuation row" },
      { files: ["src/bar.ts"], content: "decoy row" },
    ],
    "src/foo+bar.ts",
  );
  expect(result).toContain("exact punctuation row");
  expect(result).not.toContain("decoy row");
});

test("registered recall preserves brackets in an exact file key", async () => {
  expect(await recall(["pages/[id].tsx"], "pages/[id].tsx")).toContain(content);
});

test("registered recall recognizes a mention and a whole path with spaces", async () => {
  expect(await recall(["src/pricing.ts"], "@src/pricing.ts")).toContain(
    content,
  );
  expect(
    await recall(
      ["C:/Work Projects/repo/src/pricing.ts"],
      "C:\\Work Projects\\repo\\src\\pricing.ts",
    ),
  ).toContain(content);
});

test("a basename fallback cannot displace a strong prose answer", async () => {
  const answer = "database migration timeout retry uses advisory locks";
  const rows = ["server", "email", "notify", "manage", "data"].map((dir) => ({
    files: [`apps/${dir}/index.ts`],
    content: `decoy ${dir}`,
  }));
  const result = await recallRows(
    [...rows, { content: answer }],
    "why does database migration timeout retry fail in index.ts",
  );
  expect(result).toContain(answer);
});

test("deduplication keeps an exact path over a newer basename copy", async () => {
  const stem =
    "database migration timeout retry uses advisory locks during overnight maintenance";
  const result = await recallRows(
    [
      { files: ["apps/web/index.ts"], content: `${stem} primary` },
      { files: ["index.ts"], content: `${stem} secondary` },
    ],
    "apps/web/index.ts",
  );
  expect(result).toContain("primary");
  expect(result).not.toContain("secondary");
});

test("deduplication still prefers the newest copy for the same file", async () => {
  const stem =
    "database migration timeout retry uses advisory locks during overnight maintenance";
  const files = ["apps/web/index.ts"];
  const result = await recallRows(
    [
      { files, content: `${stem} primary` },
      { files, content: `${stem} secondary` },
    ],
    files[0],
  );
  expect(result).toContain("secondary");
  expect(result).not.toContain("primary");
});

test("a dotted term does not raise the prose gate or count twice", async () => {
  const limit = "CI memory limit is 4GB";
  expect(await recallRows([{ content: limit }], "Node.js memory")).toContain(
    limit,
  );
  expect(
    await recallRows(
      [{ content: "Node.js 22 is required" }],
      "configure Node.js logging levels",
    ),
  ).toContain("No matching memories");
});

test("five unrelated index files cannot crowd out an exact lookup", async () => {
  const rows = ["server", "email", "notify", "manage", "data"].map((dir) => ({
    files: [`apps/${dir}/index.ts`],
    content: `decoy ${dir}`,
  }));
  const path = "apps/web/index.ts";
  const result = await recallRows([...rows, { files: [path], content }], path);
  expect(result).toContain(content);
  expect(result).not.toContain("decoy");
});

test("exact file matches precede basename and incidental prose matches", async () => {
  const result = await recallRows(
    [
      { files: ["pricing.ts"], content: "fallback entry" },
      { content: "Plan the pricing rollout and refactor next month" },
      { files: ["src/pricing.ts"], content },
    ],
    "src/pricing.ts refactor the pricing rollout",
  );
  expect(result).toContain(content);
  for (const other of ["fallback entry", "Plan the pricing"]) {
    expect(result.indexOf(other)).toBeGreaterThan(result.indexOf(content));
  }
});
