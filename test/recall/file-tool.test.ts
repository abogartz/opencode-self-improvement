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
  rows: Array<{ files?: string[]; content: string; scope?: string }>,
  query: string,
  gate = true,
  limit = 5,
): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "osi-file-tool-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  if (gate) delete process.env[GATE_ENV];
  else process.env[GATE_ENV] = "0";
  setRepoScope(null);
  mkdirSync(memoryRoot(), { recursive: true });
  let loaded: Awaited<ReturnType<typeof loadPlugin>> | undefined;
  try {
    for (const row of rows)
      await appendMemory({
        type: "learning",
        scope: row.scope ?? "isolated",
        content: row.content,
        files: row.files,
      });
    loaded = await loadPlugin(root);
    return await loaded.tool.memory_recall!.execute({ query, limit });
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

test.each([
  "修复src/pricing.ts的舍入问题",
  "src/pricing.tsを修正して",
  "src/pricing.tsのエラーを修正して",
  "サーバーsrc/pricing.ts",
  "src/pricing.ts를 수정해줘",
  "修复src/pricing.ts的舍入问题。",
  "修复src/pricing.ts.",
  "수정할 파일은 src/pricing.ts입니다.",
  "请修复src/pricing.ts，然后运行测试",
  "src/pricing.tsを修正してください。",
  "src/pricing.ts를, 그리고",
  "修复src/pricing.ts:12",
  "请看：src/pricing.ts的问题",
  "（修复src/pricing.ts）",
])("registered recall recognizes an adjacent path in %s", async (query) => {
  expect(await recall(["src/pricing.ts"], query)).toContain(content);
});

test.each([
  ["open @shared/pricing.ts旧", "shared/pricing.ts旧", "@shared/pricing.ts"],
  ["修复src/pricing.ts", "src/pricing.ts", "pricing.ts"],
  [
    "请 修复packages/core/src/index.ts",
    "packages/core/src/index.ts",
    "src/index.ts",
  ],
])(
  "registered recall keeps the qualified file in %s",
  async (query, path, suffix) => {
    const rows = [
      { files: [path], content },
      { files: [suffix], content: "fallback entry" },
    ];
    expect(await recallRows(rows, query, true, 1)).toContain(content);
  },
);

test.each(["../src/pricing.ts", "C:/repo/src/pricing.ts"])(
  "registered recall keeps an explicit path literal for %s",
  async (file) => {
    expect(await recall([file], file + "旧")).not.toContain(content);
    expect(await recall([file], file)).toContain(content);
  },
);

test("registered recall distinguishes a drive letter from a prose colon", async () => {
  const files = ["src/pricing.ts"];
  expect(await recall(files, "open C:src/pricing.ts旧")).not.toContain(content);
  expect(await recall(files, "fix:src/pricing.ts旧")).toContain(content);
});

test("a stopword needs a qualified path to match a file", async () => {
  expect(await recall(["docs/the"], "the")).toContain("No matching memories");
  expect(await recall(["docs/the"], "docs/the")).toContain(content);
});

test("registered recall recognizes paths in commands, links and diagnostics", async () => {
  for (const query of [
    "run `bun test src/pricing.ts`",
    'run "bun test src/pricing.ts"',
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

test.each([undefined, "index.ts"])(
  "a qualified hit cannot hide a correction naming that path in prose (key %s)",
  async (key) => {
    const stem =
      "database migration timeout retry uses advisory locks during overnight maintenance";
    const rows = [
      { files: ["src/index.ts"], content: stem + " use src/index.ts" },
      { files: key ? [key] : undefined, content: stem + " fix src/index.ts" },
    ];
    for (const limit of [1, 5]) {
      const found = await recallRows(rows, "fix src/index.ts", true, limit);
      expect(found).toContain("fix src/index.ts");
      expect(found).not.toContain("use src/index.ts");
    }
  },
);

test.each([
  ["src/a/index.ts", "src/b/index.ts"],
  ["index.ts", "src/other.ts"],
])(
  "a newer near-copy for another file cannot displace %s",
  async (file, other) => {
    const stem =
      "database migration timeout retry uses advisory locks during overnight maintenance";
    for (const limit of [1, 5]) {
      const fillers = ["alpha", "bravo", "charlie", "delta"].slice(
        0,
        limit - 1,
      );
      const rows = [
        { files: [file], content: stem + " port3000" },
        ...fillers.map((word) => ({ content: "database retry " + word })),
        { files: [other], content: stem + " port4000" },
      ];
      const found = await recallRows(
        rows,
        "database retry " + file,
        true,
        limit,
      );
      expect(found).toContain("port3000");
      expect(found).not.toContain("port4000");
      for (const word of fillers) expect(found).toContain(word);
    }
  },
);

test.each([
  ["src/pricing.ts", "src/pricing.ts", "src/money.ts"],
  ["C:/repo/src/pricing.ts", "src/pricing.ts", "pricing.ts"],
  [
    "C:\\Users\\Alice Smith\\repo\\src\\pricing.ts",
    "C:\\Users\\Alice Smith\\repo\\src\\pricing.ts",
    "pricing.ts",
  ],
])(
  "a correction naming %s survives a different file key",
  async (query, path, key) => {
    const stem =
      path +
      " computes currency values using the standard rounding helper named";
    for (const limit of [1, 5]) {
      const result = await recallRows(
        [
          { files: ["src/pricing.ts"], content: stem + " legacyround" },
          { files: [key], content: stem + " centsround" },
        ],
        query,
        true,
        limit,
      );
      expect(result).toContain("centsround");
      expect(result).not.toContain("legacyround");
    }
  },
);

test.each([
  "src/pricing.ts",
  "C:/repo/src/pricing.ts",
  'read "src/pricing.ts"',
])(
  "an unkeyed correction naming the path survives recall for %s",
  async (query) => {
    const stem =
      "database migration timeout retry uses advisory locks during overnight maintenance src/pricing.ts";
    const keyed = { files: ["src/pricing.ts"], content: stem + " port3000" };
    const correction = { content: stem + " port4000" };
    for (const limit of [1, 5]) {
      const result = await recallRows([keyed, correction], query, true, limit);
      expect(result).toContain("port4000");
      expect(result).not.toContain("port3000");
    }
    const newerKey = await recallRows([correction, keyed], query);
    expect(newerKey).toContain("port3000");
    expect(newerKey).not.toContain("port4000");
  },
);

test.each(["C:/repo/src/pricing.ts", 'read "src/pricing.ts"'])(
  "a partial path in prose does not qualify for %s",
  async (query) => {
    const result = await recallRows(
      [
        { files: ["src/pricing.ts"], content },
        { content: "mirror/src/pricing.ts prefix" },
        { content: "src/pricing.ts.bak suffix" },
        { content: "src pricing fragment" },
      ],
      query,
    );
    expect(result).toContain(content);
    expect(result).not.toContain("prefix");
    expect(result).not.toContain("suffix");
    expect(result).not.toContain("fragment");
  },
);

test.each([1, 5])(
  "independent query words let an unkeyed correction win at limit %i",
  async (limit) => {
    const files = ["src/pricing.ts"];
    const content =
      "When invoice totals differ by one cent: order totals are rounded to whole cents with the bankersround helper before regional tax gets applied during checkout";
    const corrected = content
      .replace("rounded", "converted")
      .replace("bankersround", "halfupround");
    const query = "fix invoice totals in src/pricing.ts";
    for (const keys of [undefined, files]) {
      const result = await recallRows(
        [
          { files, content },
          { files: keys, content: corrected },
        ],
        query,
        true,
        limit,
      );
      expect(result).toContain("halfupround");
      expect(result).not.toContain("bankersround");
    }
  },
);

test.each([1, 5])(
  "overlapping query identifiers count once in either order at limit %i",
  async (limit) => {
    const stem =
      "invoiceTotals use the standard regional tax calculation during checkout before final settlement for every customer using helper ";
    const rows = [
      { files: ["src/pricing.ts"], content: stem + "legacyround" },
      { content: stem + "halfupround" },
    ];
    for (const terms of [
      "invoice-intake totals-review invoiceTotals",
      "invoiceTotals invoice-intake totals-review",
    ]) {
      const exact = await recallRows(
        rows,
        terms + " src/pricing.ts",
        true,
        limit,
      );
      expect(exact).toContain("legacyround");
      expect(exact).not.toContain("halfupround");
      const corrected = await recallRows(
        rows,
        terms + " checkout src/pricing.ts",
        true,
        limit,
      );
      expect(corrected).toContain("halfupround");
      expect(corrected).not.toContain("legacyround");
    }
  },
);

test("path fragments and conflicting prose cannot stand in for a correction", async () => {
  const stem =
    "invoice totals pricing migrated during the regional tax checkout procedure before final settlement using the documented standard calculation for every customer and currency";
  const exact = { files: ["src/pricing.ts"], content: stem + " legacyround" };
  for (const [query, extra] of [
    ["invoice src/pricing.ts", ""],
    ["invoice totals src/pricing.ts other/file.ts", ""],
    ["invoice totals src/pricing.ts", " mirror/pricing.tsx"],
  ] as const) {
    const result = await recallRows(
      [exact, { content: stem + " halfupround" + extra }],
      query,
    );
    expect(result).toContain("legacyround");
    expect(result).not.toContain("halfupround");
  }
});

test.each([
  [
    "invoice src\\pricingRules.ts",
    "src/pricingRules.ts",
    "invoice totals pricingRules migrated during the regional tax checkout procedure before final settlement using the documented standard calculation for every customer and currency",
  ],
  [
    "invoice totals invoiceTotals src/pricing.ts",
    "src/pricing.ts",
    "Totals pricing follow the regional tax table during checkout before the final rounding step using the documented helper",
  ],
  [
    "pricing-checks invoice-intake invoiceChecks checkout src/pricing.ts",
    "src/pricing.ts",
    "invoice checkout follows the regional tax table during settlement before the final rounding step using the documented helper",
  ],
])(
  "one independent word cannot promote a near-copy for %s",
  async (query, file, stem) => {
    const result = await recallRows(
      [
        { files: [file], content: stem + " legacyround" },
        { content: stem + " halfupround" },
      ],
      query,
      true,
      1,
    );
    expect(result).toContain("legacyround");
    expect(result).not.toContain("halfupround");
  },
);

test.each([1, 5])(
  "prose naming another file cannot displace the requested file at limit %i",
  async (limit) => {
    const stem =
      "invoice totals are rounded to whole cents with the regional tax helper before checkout settlement using documented standard calculation for every customer currency and region during nightly batch exports named";
    for (const name of ["pricing.ts", "shipping.ts"]) {
      const result = await recallRows(
        [
          {
            files: ["src/pricing.ts"],
            content: "pricing.ts: " + stem + " legacyround",
          },
          { content: name + ": " + stem + " halfupround" },
        ],
        "fix invoice totals in src/pricing.ts",
        true,
        limit,
      );
      const same = name === "pricing.ts";
      expect(result).toContain(same ? "halfupround" : "legacyround");
      expect(result).not.toContain(same ? "legacyround" : "halfupround");
    }
  },
);

test("an unrelated exact match leaves two unkeyed copies in recency order", async () => {
  const stem =
    "invoice totals use the standard regional tax calculation during checkout before final settlement for every customer using helper ";
  const rows = [
    { content: stem + "legacyround" },
    { content: stem + "Math.round" },
  ];
  const unrelated = {
    files: ["src/pricing.ts"],
    content: "Build instructions live under docs.",
  };
  for (const store of [rows, [unrelated, ...rows], [...rows, unrelated]]) {
    const result = await recallRows(store, "invoice totals src/pricing.ts");
    expect(result).toContain("Math.round");
    expect(result).not.toContain("legacyround");
  }
});

test.each([1, 5])(
  "shared dotted text remains compatible at limit %i",
  async (limit) => {
    for (const text of ["Math.round", "2.5", "v2.0.1", "e.g. nightly"]) {
      const stem =
        "invoice totals use the standard regional tax calculation during checkout before final settlement for every customer using helper " +
        text;
      const result = await recallRows(
        [
          { files: ["src/pricing.ts"], content: stem + " legacyround" },
          { content: stem + " halfupround" },
        ],
        "invoice totals src/pricing.ts",
        true,
        limit,
      );
      expect(result).toContain("halfupround");
      expect(result).not.toContain("legacyround");
    }
  },
);

test.each([1, 5])(
  "a camel-case filename cannot supply prose agreement at limit %i",
  async (limit) => {
    for (const extension of [".ts", ""]) {
      for (const prose of ["", "invoice totals "]) {
        const stem =
          "invoiceTotals" +
          extension +
          ": " +
          prose +
          "use the standard regional tax calculation during checkout before final settlement for every customer using helper ";
        const result = await recallRows(
          [
            {
              files: ["src/invoicetotals" + extension],
              content: stem + "legacyround",
            },
            { content: stem + "halfupround" },
          ],
          "invoice totals src/invoicetotals" + extension,
          true,
          limit,
        );
        expect(result).toContain(prose ? "halfupround" : "legacyround");
        expect(result).not.toContain(prose ? "legacyround" : "halfupround");
      }
    }
  },
);

test.each([1, 5])(
  "successive unkeyed corrections retain the latest value at limit %i",
  async (limit) => {
    const stem =
      "invoice totals use the standard regional tax calculation during checkout before final settlement for every customer using helper ";
    const result = await recallRows(
      [
        { files: ["src/pricing.ts"], content: stem + "legacyround" },
        { content: stem + "halfupround" },
        { content: stem + "latestround" },
        { files: ["other/pricing.ts"], content: stem + "siblinground" },
      ],
      "invoice totals src/pricing.ts",
      true,
      limit,
    );
    expect(result).toContain("latestround");
    expect(result).not.toContain("siblinground");
    expect(result).not.toContain("halfupround");
  },
);

test("prose agreement preserves scope, polarity and short-number guards", async () => {
  const stem =
    "invoice totals use the regional tax table during checkout before the final rounding step on database";
  const exact = { files: ["src/pricing.ts"], content: stem + " 3 legacyround" };
  for (const correction of [
    { content: stem + " 3 halfupround", scope: "separate" },
    { content: stem + " 3 never halfupround" },
    { content: stem + " 4 halfupround" },
  ]) {
    const result = await recallRows(
      [exact, correction],
      "invoice totals src/pricing.ts",
    );
    expect(result).toContain("legacyround");
    expect(result).toContain("halfupround");
  }
});

test.each([1, 5])(
  "a correction ranked before the exact row keeps its file priority at limit %i",
  async (limit) => {
    const stem =
      "database migration timeout retry uses advisory locks during overnight maintenance";
    const result = await recallRows(
      [
        { files: ["src/a/index.ts"], content: stem + " port3000" },
        { content: stem + " port3500" },
        { files: ["src/b/index.ts"], content: stem + " port4000" },
        {
          files: ["src/a/index.ts"],
          content: "Build instructions live under docs.",
        },
      ],
      "database retry port3500 src/a/index.ts",
      true,
      limit,
    );
    expect(result).toContain("port3500");
    expect(result).not.toContain("port4000");
    expect(result).not.toContain("port3000");
  },
);

test("an unkeyed near-copy cannot let a sibling replace the requested path", async () => {
  const stem =
    "database migration timeout retry uses advisory locks during overnight maintenance";
  const exact = { files: ["src/a/index.ts"], content: stem + " port3000" };
  const plain = { content: stem + " port3500" };
  const sibling = { files: ["src/b/index.ts"], content: stem + " port4000" };
  for (const rows of [
    [exact, plain, sibling],
    [exact, sibling, plain],
    [plain, exact, sibling],
    [plain, sibling, exact],
    [sibling, plain, exact],
    [sibling, exact, plain],
  ])
    for (const limit of [1, 5]) {
      const result = await recallRows(
        rows,
        "database retry src/a/index.ts",
        true,
        limit,
      );
      const plainWins = rows.indexOf(plain) > rows.indexOf(exact);
      expect(result).toContain(plainWins ? "port3500" : "port3000");
      expect(result).not.toContain(plainWins ? "port3000" : "port3500");
      expect(result).not.toContain("port4000");
    }
});

function orders<T>(rows: T[]): T[][] {
  if (rows.length < 2) return [rows];
  return rows.flatMap((row, i) =>
    orders(rows.toSpliced(i, 1)).map((rest) => [row, ...rest]),
  );
}

// "nightly" ranks the correction and the sibling above the exact row, and a
// second exact row removes the priority a single file hit would get.
test.each([1, 5])(
  "a better prose match cannot restore the superseded exact row at limit %i",
  async (limit) => {
    const stem =
      "invoice totals use the standard regional tax calculation during checkout before final settlement for every customer using helper ";
    const files = ["src/pricing.ts"];
    const exact = { files, content: stem + "legacyround" };
    const plain = { content: stem + "nightly halfupround" };
    const sibling = {
      files: ["other/pricing.ts"],
      content: stem + "nightly siblinground",
    };
    const unrelated = { files, content: "Build instructions live under docs." };
    for (const rows of orders([exact, plain, sibling])) {
      const result = await recallRows(
        [...rows, unrelated],
        "invoice totals nightly src/pricing.ts",
        true,
        limit,
      );
      const plainWins = rows.indexOf(plain) > rows.indexOf(exact);
      expect(result).toContain(plainWins ? "halfupround" : "legacyround");
      expect(result).not.toContain(plainWins ? "legacyround" : "halfupround");
      expect(result).not.toContain("siblinground");
      if (limit === 5) expect(result).toContain("Build instructions");
    }
  },
);

const LONG_STEM =
  "invoice totals use the standard regional tax calculation during checkout before final settlement for every customer using helper merchant transaction consistent accounting exchange workflow ";

test.each([
  ["addition", "shipping.tsx originalround halfupround"],
  ["substitution", "shipping.tsx halfupround"],
])(
  "a filename accepted by one row cannot displace a newer row without it (%s)",
  async (_, correction) => {
    const files = ["src/pricing.ts"];
    for (const limit of [1, 5]) {
      const result = await recallRows(
        [
          { files, content: LONG_STEM + "shipping.tsx originalround" },
          { files, content: LONG_STEM + "nightly originalround" },
          { content: LONG_STEM + correction },
        ],
        "invoice totals nightly src/pricing.ts",
        true,
        limit,
      );
      expect(result).toContain("nightly originalround");
      expect(result).not.toContain("shipping.tsx");
    }
  },
);

test.each([
  ["keyed rows only", false],
  ["with an unrelated unkeyed row", true],
])(
  "distinct keyed rows both survive a middle row resembling each (%s)",
  async (_, unrelated) => {
    const files = ["src/pricing.ts"];
    const first = "nightly regionalbatch morning legacyround primaryflag";
    const middle = "legacyround primaryflag configured finalround";
    const last = "weekly separatecycle configured finalround";
    const rows = [first, middle, last].map((text) => ({
      files,
      content: LONG_STEM + text,
    }));
    const store = unrelated
      ? [...rows, { content: "invoice totals are archived" }]
      : rows;
    const query =
      "invoice totals nightly regionalbatch morning weekly separatecycle src/pricing.ts";
    const wide = await recallRows(store, query, true, 5);
    expect(wide).toContain(first);
    expect(wide).toContain(last);
    expect(wide).not.toContain(middle);
    const narrow = await recallRows(store, query, true, 1);
    expect(narrow).toContain(middle);
  },
);

test.each([
  ["keyed", true],
  ["unkeyed", false],
])(
  "a superseded %s middle row cannot hide an additive fact",
  async (_, keyed) => {
    const files = ["docs/checks.md"];
    const checklist =
      "release checklist covers packaging signing testing auditing deployment monitoring alerts backups metrics tracing documentation";
    const result = await recallRows(
      [
        { files, content: checklist + " staging" },
        {
          files: keyed ? files : undefined,
          content: checklist.replace("documentation", "rollbacks"),
        },
        { files, content: checklist },
      ],
      "release checklist documentation docs/checks.md",
    );
    expect(result).toContain("documentation staging");
    expect(result).toContain("AMBIGUOUS");
    expect(result).not.toContain("rollbacks");
    expect(result.split("release checklist covers").length - 1).toBe(2);
  },
);

test("a name added by the correction keeps the exact row, a shared one does not", async () => {
  const stem =
    "invoice totals use the standard regional tax calculation during checkout before final settlement for every customer using helper";
  for (const name of ["shared/tax", "价格.tsx", "mirror\\pricing"]) {
    const exact = { files: ["src/pricing.ts"], content: stem + " legacyround" };
    for (const shared of [true, false]) {
      const result = await recallRows(
        [
          shared
            ? { ...exact, content: `${exact.content} ${name}` }
            : { ...exact, content: `${exact.content} tax` },
          { content: `${stem} halfupround ${name}` },
        ],
        "invoice totals src/pricing.ts",
      );
      expect(result).toContain(shared ? "halfupround" : "legacyround");
      expect(result).not.toContain(shared ? "legacyround" : "halfupround");
    }
  }
});

test("a correction can identify a bare file in prose without file keys", async () => {
  const stem =
    "index.ts computes currency values using the standard rounding helper named";
  const rows = [
    { files: ["index.ts"], content: stem + " legacyround" },
    { content: stem + " centsround" },
  ];
  expect(await recallRows(rows, "fix index.ts", true, 1)).toContain(
    "centsround",
  );
});

test("deduplication preserves the literal slot in a short filename query", async () => {
  const stem =
    "database migration timeout retry uses advisory locks during overnight maintenance";
  for (const limit of [1, 5]) {
    const fillers = ["alpha", "bravo", "charlie", "delta"].slice(0, limit - 1);
    const result = await recallRows(
      [
        { files: ["index.ts"], content: stem + " port3000" },
        ...fillers.map((content) => ({ files: ["index.ts"], content })),
        { files: ["apps/web/index.ts"], content: stem + " port4000" },
      ],
      "fix index.ts",
      true,
      limit,
    );
    expect(result).toContain("port3000");
    expect(result).not.toContain("port4000");
    for (const word of fillers) expect(result).toContain(word);
  }
});

test("a quoted command retains the qualified file alongside a basename", async () => {
  const rows = [
    { files: ["pricing.ts"], content: "fallback note" },
    { files: ["src/pricing.ts"], content },
  ];
  for (const limit of [1, 5])
    expect(
      await recallRows(rows, "`cat src/pricing.ts`", true, limit),
    ).toContain(content);
});

test("five absolute suffixes cannot crowd a literal filename out of the window", async () => {
  const rows = ["server", "email", "notify", "manage", "data"].map((dir) => ({
    files: ["C:/repo/apps/" + dir + "/index.ts"],
    content: "decoy " + dir,
  }));
  expect(
    await recallRows(
      [...rows, { files: ["index.ts"], content }],
      "fix index.ts",
    ),
  ).toContain(content);
});

test("quotes, mentions and short prompts keep the exact file in the default window", async () => {
  const rows = ["server", "email", "notify", "manage", "data"].map((dir) => ({
    files: [`apps/${dir}/index.ts`],
    content: `decoy ${dir}`,
  }));
  for (const query of ['"index.ts"', "@index.ts", "fix index.ts"]) {
    expect(
      await recallRows([...rows, { files: ["index.ts"], content }], query),
    ).toContain(content);
  }
});

test("short file prompts rank every exact hit ahead of nested prose matches", async () => {
  for (const file of ["index.ts", "package.json", "page.tsx", "foo+bar.ts"]) {
    const rows = ["server", "email", "notify", "manage", "data"].map((dir) => ({
      files: [`apps/${dir}/${file}`],
      content: `fix ${file} build for ${dir}`,
    }));
    for (const gate of [true, false]) {
      const result = await recallRows(
        [
          ...rows,
          { files: [file], content },
          { files: [file], content: "second exact row" },
        ],
        `fix ${file}`,
        gate,
      );
      expect(result).toContain("fix ");
      for (const match of [content, "second exact row"]) {
        expect(result).toContain(match);
        expect(result.indexOf(match)).toBeLessThan(result.indexOf("fix "));
      }
    }
  }
});

test("a short stem and extension still count as one filename in prose", async () => {
  for (const gate of [true, false]) {
    const result = await recallRows(
      [
        { files: ["db.ts"], content: "database backup" },
        { content: "database migration" },
      ],
      "database migration db.ts",
      gate,
    );
    expect(result).toContain("database backup");
    expect(result).toContain("database migration");
    expect(result.indexOf("database migration")).toBeLessThan(
      result.indexOf("database backup"),
    );
  }
});

test("filename words in prose keep the answer above a full window of file hits", async () => {
  const answer = "database migration troubleshooting uses advisory locks";
  const file = "database-migration.ts";
  const rows = ["one", "two", "three", "four", "five"].map((word) => ({
    files: [file],
    content: word,
  }));
  for (const gate of [true, false]) {
    const result = await recallRows(
      [...rows, { content: answer }],
      `database migration troubleshooting ${file}`,
      gate,
    );
    expect(result).toContain(answer);
    expect(result.indexOf(answer)).toBeLessThan(result.indexOf("one"));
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

test("a filename in a long query leaves a stronger prose answer first", async () => {
  const answer = "database migration timeout retry uses advisory locks";
  const result = await recallRows(
    [{ files: ["index.ts"], content }, { content: answer }],
    "why does database migration timeout retry fail in index.ts",
  );
  expect(result).toContain(content);
  expect(result).toContain(answer);
  expect(result.indexOf(answer)).toBeLessThan(result.indexOf(content));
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

test("a bare name in a long query cannot displace stronger nested prose", async () => {
  const answer = "database migration timeout retry uses advisory locks";
  const rows = ["alpha", "bravo", "charlie", "delta", "echo"].map(
    (content) => ({ files: ["index.ts"], content: `database ${content}` }),
  );
  for (const gate of [true, false]) {
    const result = await recallRows(
      [...rows, { files: ["apps/db/index.ts"], content: answer }],
      "why does database migration timeout retry fail in index.ts",
      gate,
    );
    expect(result).toContain(answer);
    expect(result.indexOf(answer)).toBe(result.indexOf("database "));
  }
});

test.each(["", " mirror/apps/web/index.ts"])(
  "a basename copy needs the complete requested path in prose to win (%s)",
  async (suffix) => {
    const stem =
      "database migration timeout retry uses advisory locks during overnight maintenance";
    const result = await recallRows(
      [
        { files: ["apps/web/index.ts"], content: `${stem} primary${suffix}` },
        { files: ["index.ts"], content: `${stem} secondary${suffix}` },
      ],
      "apps/web/index.ts",
    );
    expect(result).toContain("primary");
    expect(result).not.toContain("secondary");
  },
);

test("a mixed prompt keeps the qualified copy when both names are exact", async () => {
  const stem =
    "database migration timeout retry uses advisory locks during overnight maintenance";
  const result = await recallRows(
    [
      { files: ["src/index.ts"], content: `${stem} primary` },
      { files: ["index.ts"], content: `${stem} secondary` },
    ],
    "check src/index.ts and index.ts",
  );
  expect(result).toContain("primary");
  expect(result).not.toContain("secondary");
});

test("bare and mixed filename prompts keep newer corrections with absolute paths", async () => {
  const stem =
    "database migration timeout retry uses advisory locks during overnight maintenance";
  for (const query of [
    "index.ts",
    "fix index.ts",
    "database migration timeout index.ts",
  ]) {
    for (const limit of [1, 5]) {
      const result = await recallRows(
        [
          { files: ["index.ts"], content: `${stem} primary` },
          { files: ["C:/repo/index.ts"], content: `${stem} secondary` },
        ],
        query,
        true,
        limit,
      );
      expect(result).toContain("secondary");
      expect(result).not.toContain("primary");
    }
  }
});

test("filename priority cannot hide a correction beyond a full window", async () => {
  const stem =
    "database migration timeout retry uses advisory locks during overnight maintenance";
  for (const gate of [true, false]) {
    for (const limit of [1, 5]) {
      const others = ["alpha", "bravo", "charlie", "delta"].slice(0, limit - 1);
      const rows = [
        { files: ["index.ts"], content: `${stem} use index.ts` },
        ...others.map((content) => ({ files: ["index.ts"], content })),
        { files: ["C:/repo/index.ts"], content: `${stem} fix index.ts` },
      ];
      const result = await recallRows(rows, "fix index.ts", gate, limit);
      expect(result).toContain("fix index.ts");
      expect(result).not.toContain("use index.ts");
      for (const other of others) expect(result).toContain(other);
    }
  }
});

test.each([1, 5])(
  "relative suffix matches do not replace the exact path at limit %i",
  async (limit) => {
    const stem =
      "database migration timeout retry uses advisory locks during overnight maintenance";
    const file = "apps/web/index.ts";
    const exact = { files: [file], content: stem + " port3000" };
    const mirror = { files: ["mirror/" + file], content: stem + " port4000" };
    const shorter = { files: ["web/index.ts"], content: stem + " port4000" };
    for (const fallback of [mirror, shorter]) {
      for (const rows of [
        [exact, fallback],
        [fallback, exact],
      ]) {
        const result = await recallRows(rows, file, true, limit);
        expect(result).toContain("port3000");
        expect(result).not.toContain("port4000");
      }
      expect(await recallRows([fallback], file, true, limit)).toContain(
        "port4000",
      );
    }
    const checkout = "C:/repo/" + file;
    for (const files of [
      [file],
      [checkout],
      ["/repo/" + file],
      [checkout, "mirror/" + file],
      ["mirror/" + file, checkout],
    ]) {
      const correction = { files, content: stem + " port5000" };
      const result = await recallRows(
        [exact, mirror, correction],
        file,
        true,
        limit,
      );
      expect(result).toContain("port5000");
      expect(result).not.toContain("port3000");
      expect(result).not.toContain("port4000");
    }
    // A checkout prefix on the query also identifies the same file.
    const rooted = { files: [checkout], content: stem + " port2000" };
    expect(await recallRows([rooted, exact], checkout, true, limit)).toContain(
      "port3000",
    );
  },
);

test("a shorter key still counts as a correction when the prose names the exact path", async () => {
  const file = "apps/web/index.ts";
  const stem =
    "database migration timeout retry uses advisory locks during overnight maintenance " +
    file;
  const result = await recallRows(
    [
      { files: [file], content: stem + " port3000" },
      { files: ["web/index.ts"], content: stem + " port4000" },
    ],
    file,
  );
  expect(result).toContain("port4000");
  expect(result).not.toContain("port3000");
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

test.each([
  "`/review src/pricing.ts`",
  '"/usr/bin/env bun test src/pricing.ts"',
  '"/repo/src/pricing.ts is missing"',
  "run `bun test src/pricing.ts app/(group)/page.tsx`",
])("quoted command retains individual file arguments in %s", async (query) => {
  expect(await recall(["src/pricing.ts"], query)).toContain(content);
});

test("a dotted prose identifier may have a stopword stem", async () => {
  const hit = "run.sh starts development";
  expect(await recallRows([{ content: hit }], "run.sh")).toContain(hit);
});

test("short dotted identifiers in prose stay searchable as a single concept", async () => {
  const hit = "db.ts controls database initialization";
  const result = await recallRows(
    [{ content: hit }, { content: "mydb.ts controls migrations" }],
    "db.ts",
  );
  expect(result).toContain(hit);
  expect(result).not.toContain("mydb.ts");
});

test.each([
  [
    'read "repo/work tree/src/pricing.ts"',
    "work tree/src/pricing.ts",
    "tree/src/pricing.ts",
  ],
  [
    "(see app/(group)/page.tsx)",
    "app/(group)/page.tsx",
    "app/(other)/page.tsx",
  ],
  [
    "/repo/app/(group)/page.tsx",
    "app/(group)/page.tsx",
    "app/(other)/page.tsx",
  ],
  [
    'read "C:/repo/work tree/src/pricing.ts"',
    "work tree/src/pricing.ts",
    "tree/src/pricing.ts",
  ],
])(
  "a qualified suffix retains the entire path in %s",
  async (query, key, other) => {
    const result = await recallRows(
      [
        { files: [key], content },
        { files: [other], content: "decoy row" },
      ],
      query,
    );
    expect(result).toContain(content);
    expect(result).not.toContain("decoy row");
  },
);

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
