// The README is shipped; the repository is not. A relative link to a file the
// package does not carry therefore works for anyone reading it on GitHub and
// dead-ends for anyone reading it in `node_modules`, which is invisible to the
// person who adds the link. Both halves are checked: every relative target
// exists in the checkout, and everything it points at is inside the published
// `files` list.
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative, sep } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const PKG = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
  files: string[];
};

/** npm adds these to every tarball whether or not `files` names them. */
const ALWAYS = new Set(["README.md", "LICENSE", "package.json"]);

/** Forward slashes on every platform: these names are compared as paths. */
function posix(p: string): string {
  return p.split(sep).join("/");
}

function markdownFiles(): string[] {
  const out = ["README.md"];
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.name.endsWith(".md"))
        out.push(posix(relative(ROOT, p)).replace(/^\.\.\//, ""));
    }
  };
  walk(join(ROOT, "docs"));
  return out;
}

const FILES = markdownFiles();

/**
 * The index files every doc must appear in: `docs/README.md` for the
 * directory, `docs/adr/README.md` for the decision records.
 */
const INDEXES = ["docs/README.md", "docs/adr/README.md"];

/** Every non-external link target, resolved against the linking file. */
function relativeLinks(): { from: string; raw: string; to: string }[] {
  const out: { from: string; raw: string; to: string }[] = [];
  for (const file of FILES) {
    const text = readFileSync(join(ROOT, file), "utf8");
    for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      const raw = m[1];
      if (/^(https?:|mailto:|#)/i.test(raw)) continue;
      const target = raw.split("#")[0];
      out.push({
        from: file,
        raw,
        // `../README.md` from inside docs/ names the same shipped file as
        // `README.md`, so it is compared after resolution, not as written.
        to: posix(normalize(join(dirname(file), target))),
      });
    }
  }
  return out;
}

function isShipped(path: string): boolean {
  const p = path.replace(/^\.\//, "");
  if (ALWAYS.has(p)) return true;
  return PKG.files.some(
    (entry) => p === entry || p.startsWith(entry.replace(/\/$/, "") + "/"),
  );
}
const GUIDE_PAGES = ["docs/README.md", "docs/internals/secret-redaction.md"];

// A span is path-shaped when it contains a `/` with a non-empty tail — a
// file or nested path name. Everything else in the guide pages is not
// path-shaped: identifiers, record IDs, token shapes, and bare directories
// such as `docs/`, `reference/`, `internals/`, `adr/` or `evidence/` — the
// tail after the first slash is empty, so there is no file to resolve. A
// store-relative file with a tail (`evidence/foo`) is path-shaped and fails
// its first-segment check, which is the intended fail-on-typo behaviour.
function guidePageSpans(file: string): { raw: string; line: number }[] {
  const lines = readFileSync(join(ROOT, file), "utf8").split("\n");
  const out: { raw: string; line: number }[] = [];
  for (let i = 0; i < lines.length; i++) {
    for (const m of lines[i].matchAll(/`([^`\n]+)`/g)) {
      const raw = m[1];
      const slash = raw.indexOf("/");
      if (slash <= 0) continue;
      if (raw.slice(slash + 1).length === 0) continue;
      out.push({ raw, line: i + 1 });
    }
  }
  return out;
}

// The two references the gate is pinned against: a first-component typo on
// either fails this case by name. Keep the two pages' own renames in sync
// with these — the pin is the ticket's measured case, not a general
// citation-accuracy check.
const PINNED_REFERENCES = [
  { file: "docs/README.md", raw: "test/host/doc-links.test.ts" },
  { file: "docs/internals/secret-redaction.md", raw: "src/store/secrets.ts" },
];

describe("documentation links", () => {
  test("the suite is looking at the README and the docs", () => {
    // A walk that finds nothing would make every check below pass vacuously.
    expect(FILES).toContain("README.md");
    expect(FILES.filter((f) => f.startsWith("docs/")).length).toBeGreaterThan(
      5,
    );
    expect(relativeLinks().length).toBeGreaterThan(5);
  });

  test("every relative link resolves in the checkout", () => {
    const broken = relativeLinks()
      .filter(({ to }) => !existsSync(join(ROOT, to)))
      .map(({ from, raw }) => `${from} -> ${raw}`);
    expect(broken).toEqual([]);
  });

  test("every linked file is inside the published `files` list", () => {
    // A reader of an installed package has no repository next to the README, so
    // a link outside `files` is a link to a path that does not exist for them.
    const unshipped = relativeLinks()
      .filter(({ to }) => !isShipped(to))
      .map(({ from, raw }) => `${from} -> ${raw}`);
    expect(unshipped).toEqual([]);
  });

  test("docs are part of the published surface", () => {
    // Stated directly, so removing `docs` from `files` fails by name rather
    // than by an empty link list.
    expect(PKG.files).toContain("docs");
  });

  test("every doc is listed in an index", () => {
    // The checks above only prove a doc's own links resolve: a document
    // nobody points at passes them all and stays reachable only by guessing
    // its filename. The index is the navigation spine, so every doc must
    // appear as a link in one of the index files.
    const indexed = new Set<string>();
    for (const index of INDEXES) {
      const text = readFileSync(join(ROOT, index), "utf8");
      for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
        const raw = m[1];
        if (/^(https?:|mailto:|#)/i.test(raw)) continue;
        indexed.add(posix(normalize(join(dirname(index), raw.split("#")[0]))));
      }
    }
    const orphans = FILES.filter(
      (f) => f.startsWith("docs/") && !INDEXES.includes(f) && !indexed.has(f),
    );
    expect(orphans).toEqual([]);
  });

  test("the indexes exist and the README points at them", () => {
    // An index nothing links to leaves the spine dangling: the root README
    // is the one file every reader — on GitHub or in `node_modules` — has.
    // The check is on the resolved link target, not the visible label, so a
    // link that still reads "docs/README.md" but lands on some other page
    // fails here instead of dead-ending for the reader.
    for (const index of INDEXES) {
      expect(existsSync(join(ROOT, index))).toBe(true);
    }
    const fromReadme = new Set(
      relativeLinks()
        .filter(({ from }) => from === "README.md")
        .map(({ to }) => to),
    );
    for (const index of INDEXES) {
      expect(fromReadme.has(index)).toBe(true);
    }
  });
  test("inline-code repo-relative paths in the guide pages resolve", () => {
    // Scoped to the two guide pages and to path-shaped spans (a `/` with a
    // non-empty tail). What this cannot catch: a path that exists but is not
    // the one meant (a citation could name a different real file), a claim
    // written with no path identifier in it at all, historical references
    // named in prose, and non-path citations such as identifiers and record
    // IDs — those spans are not matched here. What it does catch: a
    // first-component typo on a path-shaped span, which fails the pinned
    // check below and the first-segment check further down — not a silent
    // skip.
    const found: { file: string; line: number; raw: string }[] = [];
    for (const file of GUIDE_PAGES) {
      found.push(
        ...guidePageSpans(file).map(({ raw, line }) => ({ file, line, raw })),
      );
    }
    // A scan that finds nothing would make the checks below pass vacuously.
    expect(found.length).toBeGreaterThan(0);
    expect(new Set(found.map((f) => f.file))).toEqual(new Set(GUIDE_PAGES));

    // The pin: both pages must still name the reference the ticket measured.
    // A first-component typo on either fails this line by name.
    for (const { file, raw } of PINNED_REFERENCES) {
      const named = found.filter((f) => f.file === file).map((f) => f.raw);
      expect(named).toContain(raw);
    }

    // A path-shaped span whose first segment is not an existing top-level
    // entry is a first-component typo — fail, do not silently skip.
    const misspelled = found
      .filter(({ raw }) => {
        const first = raw.slice(0, raw.indexOf("/"));
        return !existsSync(join(ROOT, first));
      })
      .map(({ file, line, raw }) => `${file}:${line} (\`${raw}\`)`);
    expect(misspelled).toEqual([]);

    const dead = found
      .filter(({ raw }) => {
        const first = raw.slice(0, raw.indexOf("/"));
        return existsSync(join(ROOT, first)) && !existsSync(join(ROOT, raw));
      })
      .map(({ file, line, raw }) => `${file}:${line} (\`${raw}\`)`);
    expect(dead).toEqual([]);
  });
});

// ---- decision-record status contract ---------------------------------------
//
// `docs/adr/README.md` promises a reader can tell an accepted decision from a
// retired one without opening the file, so the index row and the file's own
// `Status:` line are one fact stated twice. When the copies disagree, a
// retired decision silently returns to the corpus as live policy — and no
// identifier check can see that, because a superseded file legitimately names
// code that no longer exists below its header. So the status word and the
// supersession links are compared between the two copies first, and the
// identifier claims are resolved only in the sections that still speak in the
// present tense: everything inside an accepted record, and inside a superseded
// one only the header region above the first heading, which is where a
// retired record states what replaced it.

const ADR_DIR = "docs/adr/";
const ADR_INDEX = "docs/adr/README.md";
const ADR_FILES = FILES.filter((f) => /^docs\/adr\/\d{4}-[^/]+\.md$/.test(f));

const STATUS_WORDS = [
  "accepted",
  "superseded",
  "deprecated",
  "rejected",
  "proposed",
] as const;
type StatusWord = (typeof STATUS_WORDS)[number];

/** A record's header region: the text above its first `## ` heading. */
function headerRegion(text: string): string {
  const first = text.search(/^## /m);
  return first < 0 ? text : text.slice(0, first);
}

function parseStatusLine(text: string): StatusWord | undefined {
  const line = headerRegion(text)
    .split("\n")
    .find((l) => /^status:/i.test(l));
  if (!line) return undefined;
  const word = line
    .slice(line.indexOf(":") + 1)
    .trim()
    .toLowerCase();
  return STATUS_WORDS.find((w) => word.startsWith(w));
}

function statusLineOf(file: string): number {
  return (
    headerRegion(readFileSync(join(ROOT, file), "utf8"))
      .split("\n")
      .findIndex((l) => /^status:/i.test(l)) + 1
  );
}

type IndexRow = {
  id: string;
  line: number;
  statusCell: string;
  supersedesCell: string;
  supersededByCell: string;
};

/** The index table as cells; the id is the row's first cell. */
function indexRows(): IndexRow[] {
  const rows: IndexRow[] = [];
  readFileSync(join(ROOT, ADR_INDEX), "utf8")
    .split("\n")
    .forEach((raw, i) => {
      const m = raw.match(/^\|\s*(\d{4})\s*\|/);
      if (!m) return;
      const cells = raw.split("|").map((c) => c.trim());
      rows.push({
        id: m[1],
        line: i + 1,
        statusCell: cells[3] ?? "",
        supersedesCell: cells[4] ?? "",
        supersededByCell: cells[5] ?? "",
      });
    });
  return rows;
}

/** The tree a document may cite as live code: sources, tests, benches. */
function codeCorpus(
  roots = ["src", "test", "bench", "scripts", "integration", "e2e"],
): string {
  const parts: string[] = [];
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (/\.(ts|tsx|json)$/.test(entry.name))
        parts.push(readFileSync(p, "utf8"));
    }
  };
  for (const dir of roots) walk(join(ROOT, dir));
  return parts.join("\n");
}

const CODE_CORPUS = codeCorpus();

/**
 * Production source alone. A test that once pinned a retired identifier must
 * not make a present-tense claim in a shipped document look current: the
 * claim is about the behavior users get, and that lives in `src/`.
 */
const SRC_CORPUS = codeCorpus(["src"]);

// Underscore is what makes the all-caps shape decidable: no English word
// carries one, so a span in this shape is always a claim about a constant.
// camelCase catches the named-function claim. Lower-case snake spans (event
// names) and dotted spans (host APIs) are deliberately out of scope: a dotted
// name may belong to the host, and both shapes also occur as prose examples.
const CODE_TOKEN =
  /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$|^[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*$/;

// Constants of another package, cited as facts about that host rather than as
// code in this tree. Every entry must name whose constant it is.
const FOREIGN_CODE_TOKENS = new Set(["MIN_BUN_VERSION"]);

const PATH_CITATION =
  /\b(?:src|test|bench|scripts|integration|e2e|bin|docs)\/[\w./{},-]*\.(?:tsx|ts|jsonl|json|md)\b/g;

/** Expands `{a,b}` directory entries so a braced citation checks each child. */
function expandBraces(path: string): string[] {
  const out = [path];
  for (let guard = 0; guard < 8; guard++) {
    const m = out[0]?.match(/\{([^{}]*)\}/);
    if (!m) break;
    const next: string[] = [];
    for (const candidate of out)
      for (const alt of (candidate.match(/\{([^{}]*)\}/)?.[1] ?? "").split(","))
        next.push(candidate.replace(/\{([^{}]*)\}/, alt));
    out.length = 0;
    out.push(...next);
  }
  return out;
}

describe("decision-record claims", () => {
  test("the guard sees the corpus it claims to guard", () => {
    // Floors, so a rotting regex cannot shrink any check below to nothing
    // and still report green. Counts only grow with the corpus.
    expect(ADR_FILES.length).toBeGreaterThanOrEqual(10);
    expect(indexRows().length).toBeGreaterThanOrEqual(10);
  });

  test("every record has exactly one index row and a status the header can carry", () => {
    const rows = indexRows();
    const problems: string[] = [];
    for (const file of ADR_FILES) {
      const id = file.slice(ADR_DIR.length, ADR_DIR.length + 4);
      if (rows.filter((r) => r.id === id).length !== 1)
        problems.push(`${file} does not have exactly one row in ${ADR_INDEX}`);
      if (!parseStatusLine(readFileSync(join(ROOT, file), "utf8")))
        problems.push(
          `${file} carries no parseable Status: word above its first heading`,
        );
    }
    const ids = new Set(
      ADR_FILES.map((f) => f.slice(ADR_DIR.length).slice(0, 4)),
    );
    for (const r of rows)
      if (!ids.has(r.id))
        problems.push(`${ADR_INDEX}:${r.line} indexes ${r.id}, no such record`);
    expect(problems).toEqual([]);
  });

  test("the index restates each file's status without changing it", () => {
    const problems: string[] = [];
    for (const file of ADR_FILES) {
      const id = file.slice(ADR_DIR.length, ADR_DIR.length + 4);
      const row = indexRows().find((r) => r.id === id);
      if (!row) continue; // named by the completeness check above
      const text = readFileSync(join(ROOT, file), "utf8");
      const header = headerRegion(text);
      const word = parseStatusLine(text);
      const indexed = STATUS_WORDS.find((w) =>
        row.statusCell.toLowerCase().startsWith(w),
      );
      if (word !== indexed)
        problems.push(
          `${file}:${statusLineOf(file)} says "${word}", but ${ADR_INDEX}:${row.line} restates it as "${indexed}"`,
        );
      if (word === "superseded") {
        const adrTarget = header.match(
          /superseded\s+by\s+\[ADR\s*(\d{4})\]/i,
        )?.[1];
        if (adrTarget && !row.supersededByCell.includes(adrTarget))
          problems.push(
            `${file}:${statusLineOf(file)} retires itself in favor of ${adrTarget}, but ${ADR_INDEX}:${row.line} points elsewhere`,
          );
        if (
          !adrTarget &&
          (row.supersededByCell === "" || row.supersededByCell === "—")
        )
          problems.push(
            `${file}:${statusLineOf(file)} is superseded, but ${ADR_INDEX}:${row.line} names no replacement in its "Superseded by" cell`,
          );
      }
      const supersedes = header.match(/supersedes\s+\[ADR\s*(\d{4})\]/i)?.[1];
      if (supersedes && !row.supersedesCell.includes(supersedes))
        problems.push(
          `${file}:${statusLineOf(file)} supersedes ${supersedes}, but ${ADR_INDEX}:${row.line} does not record it`,
        );
    }
    expect(problems).toEqual([]);
  });

  test("present-tense identifier and path claims resolve in this checkout", () => {
    const problems: string[] = [];
    let tokenClaims = 0;
    let pathClaims = 0;
    for (const file of ADR_FILES) {
      const full = readFileSync(join(ROOT, file), "utf8");
      const live =
        parseStatusLine(full) === "superseded" ? headerRegion(full) : full;
      for (const m of live.matchAll(/`([^`\n]+)`/g)) {
        const span = m[1].replace(/\(\)$/, "");
        if (CODE_TOKEN.test(span) && !FOREIGN_CODE_TOKENS.has(span)) {
          tokenClaims++;
          if (!CODE_CORPUS.includes(span))
            problems.push(
              `${file} cites \`${span}\`, found nowhere in this tree`,
            );
        }
        // Shorthand citations: `dir/name.ts` relative to the repository root
        // or to src/, as decision records abbreviate module paths.
        if (/^[\w-]+(?:\/[\w-]+)+\.(?:tsx|ts|json)$/.test(span)) {
          pathClaims++;
          if (
            !existsSync(join(ROOT, span)) &&
            !existsSync(join(ROOT, "src", span))
          )
            problems.push(`${file} cites \`${span}\`, which resolves nowhere`);
        }
      }
      for (const m of live.matchAll(PATH_CITATION)) {
        pathClaims++;
        for (const candidate of expandBraces(m[0]))
          if (!existsSync(join(ROOT, candidate)))
            problems.push(
              `${file} cites ${m[0]}, which is not in this checkout`,
            );
      }
    }
    // Anti-vacuity floors for the two extractors; measured counts today are
    // comfortably above both, and they only grow as records are added.
    expect(tokenClaims).toBeGreaterThanOrEqual(10);
    expect(pathClaims).toBeGreaterThanOrEqual(15);
    expect(problems).toEqual([]);
  });
});

// ---- live documentation identifier claims -----------------------------------
//
// The check above walks decision records only, so a present-tense claim in
// any other document — the shipped README or anything under `docs/` — can
// name a retired constant and every check stays green. This one walks every
// Markdown file the suite reads and resolves the duration-constant shape
// there, against production source only: the claim is about behavior, and a
// test that still mentions the name does not restore the behavior. A record
// that declares itself superseded is read down to its header region, the
// same exemption the decision-record check gives it: below the header a
// retired record legitimately names code that no longer exists. What this
// resolves is identifier existence, not prose truth — a live constant
// described wrongly still passes; only a name that exists nowhere in `src/`
// fails.

// The `*_MS` shape: a backticked span in it is a claim that a duration
// constant exists, decidable for the same reason CODE_TOKEN is — no English
// word carries the underscore. Narrowed to durations because that is the
// constant class this repository's lifecycle decisions have retired.
const MS_CLAIM = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+_MS$/;

describe("live documentation claims", () => {
  test("backticked duration constants in live docs exist in production source", () => {
    const problems: string[] = [];
    let retiredMentions = 0;
    for (const file of FILES) {
      const full = readFileSync(join(ROOT, file), "utf8");
      const superseded = parseStatusLine(full) === "superseded";
      const live = superseded ? headerRegion(full) : full;
      if (superseded) {
        // Count what the exemption hides, so the exemption above is known to
        // have real history to exclude rather than an accidentally empty set.
        for (const m of full.slice(live.length).matchAll(/`([^`\n]+)`/g))
          if (MS_CLAIM.test(m[1])) retiredMentions++;
      }
      for (const m of live.matchAll(/`([^`\n]+)`/g)) {
        const span = m[1];
        if (!MS_CLAIM.test(span)) continue;
        if (!SRC_CORPUS.includes(span))
          problems.push(`${file} cites \`${span}\`, found nowhere in src/`);
      }
    }
    // Floors so a rotting scan cannot narrow the live set to nothing and
    // still report green: the README and the evidence log are scanned, and
    // the superseded exemption has at least one retired name to hold.
    expect(FILES).toContain("README.md");
    expect(FILES).toContain("docs/internals/auto-capture-evidence.md");
    expect(retiredMentions).toBeGreaterThanOrEqual(1);
    expect(problems).toEqual([]);
  });
});
