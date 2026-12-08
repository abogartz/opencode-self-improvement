// The CI event set is a claim: a pull request runs every job in the file —
// the Windows legs included, because a leg no event ever runs cannot fail
// there — while a push to main runs lint, test and coverage only. The
// comment policy runs only on pull requests, because on a push there is no
// pull request and no base to compare added lines against. This test reads
// the triggers and each job's condition out of the workflow itself, so the
// claim in docs/internals/development.md cannot drift away from the file.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const WORKFLOW = join(
  import.meta.dir,
  "..",
  "..",
  ".github",
  "workflows",
  "ci.yml",
);

function readWorkflow(): string {
  // Normalize line endings once, at read time, so a checkout that serializes
  // the workflow with CRLF (a Windows clone) reads exactly like an LF one.
  return readFileSync(WORKFLOW, "utf8").replace(/\r\n?/g, "\n");
}

function onBlock(text: string): string {
  const m = /^on:[ \t]*\r?\n([\s\S]*?)\r?\npermissions:/m.exec(text);
  if (!m)
    throw new Error("no `on:` block followed by `permissions:` in ci.yml");
  return m[1];
}

/**
 * The stanza of one event inside the `on:` block: its `name:` line through to
 * the next event-level key. Asserting against a stanza — not the whole `on:`
 * block — scopes the assertion to the event it was written for, so a
 * `branches:` filter on a neighbouring event cannot satisfy it.
 */
function stanza(on: string, name: string): string {
  const lines = on.split("\n");
  const start = lines.findIndex((l) =>
    new RegExp(`^\\s*${name}:\\s*$`).test(l),
  );
  if (start === -1) throw new Error(`no ${name}: trigger in the on: block`);
  const indent = lines[start].length - lines[start].trimStart().length;
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "") {
      out.push(line);
      continue;
    }
    // A comment at any indent sits inside the stanza, not at the next key —
    // skip it instead of ending the stanza, so a filter below the comment
    // still cannot slip past the unrestricted assertion.
    if (line.trim().startsWith("#")) continue;
    const cur = line.length - line.trimStart().length;
    if (cur <= indent) break;
    out.push(line);
  }
  return out.join("\n");
}

type Job = { name: string; lines: string[] };

function jobs(text: string): Job[] {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.trim() === "jobs:");
  if (start === -1) throw new Error("no jobs: block in ci.yml");
  const out: Job[] = [];
  let current: Job | null = null;
  for (const line of lines.slice(start + 1)) {
    const header = /^ {2}([A-Za-z0-9_-]+):[ \t]*$/.exec(line);
    if (header) {
      if (current) out.push(current);
      current = { name: header[1], lines: [] };
      continue;
    }
    // A comment at the job indent sits between jobs, not inside one — drop it
    // so prose in a neighbouring job cannot shadow a `runs-on`/`if` in this one.
    if (/^ {2}#/.test(line)) {
      if (current) out.push(current);
      current = null;
      continue;
    }
    if (current) current.lines.push(line);
  }
  if (current) out.push(current);
  return out;
}

function jobIf(job: Job): string | null {
  for (const line of job.lines) {
    const m = /^ {4}if:[ \t]*(.+?)[ \t]*$/.exec(line);
    if (m) return m[1];
  }
  return null;
}

const PR_ONLY = "github.event_name == 'pull_request'";

test("push trigger is present and scoped to main", () => {
  const on = onBlock(readWorkflow());
  const push = stanza(on, "push");
  expect(push).toMatch(/^\s*["']?branches["']?\s*:\s*\[\s*main\s*\]/m);
});

test("pull_request and workflow_dispatch triggers are present; the pull_request trigger is unrestricted", () => {
  const on = onBlock(readWorkflow());
  expect(on).toMatch(/^\s*pull_request:\s*$/m);
  expect(on).toMatch(/^\s*workflow_dispatch:\s*$/m);
  const pr = stanza(on, "pull_request");
  expect(
    pr,
    "the pull_request trigger must stay unrestricted — no branches, branches-ignore, paths, paths-ignore or types filter on it",
  ).not.toMatch(
    /^\s*["']?(branches|branches-ignore|paths|paths-ignore|types)["']?\s*:/m,
  );
  const dispatch = stanza(on, "workflow_dispatch");
  expect(
    dispatch,
    "the workflow_dispatch trigger must stay unrestricted — no branches, branches-ignore, paths, paths-ignore or types filter on it",
  ).not.toMatch(
    /^\s*["']?(branches|branches-ignore|paths|paths-ignore|types)["']?\s*:/m,
  );
});

test("the job list is the one a pull request has today", () => {
  const names = jobs(readWorkflow())
    .map((j) => j.name)
    .sort();
  expect(names).toEqual([
    "bun-floor",
    "coverage",
    "lint",
    "oh-my-pi",
    "pi",
    "smoke",
    "smoke-latest",
    "smoke-stable",
    "test",
    "test-windows",
  ]);
});

test("the only jobs that run on push are lint, test and coverage", () => {
  const pushScope = jobs(readWorkflow())
    .filter((j) => jobIf(j) === null)
    .map((j) => j.name)
    .sort();
  expect(pushScope).toEqual(["coverage", "lint", "test"]);
});

test("every other job carries the pull_request condition", () => {
  for (const job of jobs(readWorkflow())) {
    const ifLine = jobIf(job);
    if (ifLine === null) continue;
    expect(ifLine, `job ${job.name}`).toBe(PR_ONLY);
  }
});

test("windows-latest legs are pull-request-only", () => {
  const windows = jobs(readWorkflow()).filter((j) =>
    /windows-latest/.test(j.lines.join("\n")),
  );
  expect(windows.map((j) => j.name).sort()).toEqual([
    "oh-my-pi",
    "pi",
    "test-windows",
  ]);
  for (const job of windows) {
    expect(jobIf(job), `job ${job.name}`).toBe(PR_ONLY);
  }
});

test("the comment policy step runs only on pull requests", () => {
  const lint = jobs(readWorkflow()).find((j) => j.name === "lint");
  if (!lint) throw new Error("lint job is missing from ci.yml");
  const text = lint.lines.join("\n");
  const m =
    /- name: Comment policy[^\n]*\n([\s\S]*?)run:\s*bun run lint:comments/.exec(
      text,
    );
  if (!m)
    throw new Error("the Comment policy step is missing from the lint job");
  expect(m[1]).toMatch(
    /^ {8}if:[ \t]*github\.event_name == 'pull_request'\s*$/m,
  );
});

test("the lint job keeps the explicit pull base for the comment policy", () => {
  const lint = jobs(readWorkflow()).find((j) => j.name === "lint");
  if (!lint) throw new Error("lint job is missing from ci.yml");
  const text = lint.lines.join("\n");
  // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression, not a JS placeholder
  expect(text).toContain(
    "COMMENT_LINT_BASE: ${{ github.event.pull_request.base.sha }}",
  );
});
