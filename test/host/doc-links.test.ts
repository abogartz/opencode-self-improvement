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
