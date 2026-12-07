// The host-coverage statement is a claim in two places: the workflow file
// decides which OpenCode builds the e2e legs install, and
// docs/internals/development.md states which builds are covered and which
// are not. This test reads both artifacts and fails when the statement
// drifts from the file — a pin bumped in ci.yml without the docs update, or
// the reverse, lands red. It carries no version literal: the pins come out
// of the workflow, the statement out of the docs, and the two are compared
// as sets. Parsing follows ci-workflow-triggers.test.ts: read the file,
// normalize CRLF once, walk jobs by regex — the repo carries no YAML library.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const WORKFLOW = join(ROOT, ".github", "workflows", "ci.yml");
const DEV_DOC = join(ROOT, "docs", "internals", "development.md");

function readText(path: string): string {
  return readFileSync(path, "utf8").replace(/\r\n?/g, "\n");
}

type Job = { name: string; lines: string[] };

/** The job walk of ci-workflow-triggers.test.ts: a two-space key opens a
 * job, a comment at that indent ends one, everything else belongs to the
 * current job. */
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

/** `smoke-stable` runs `steps: *opencode_smoke_steps`, so its steps live
 * under the anchor definition, not under its own name. A job referencing an
 * anchor inherits the anchored job's steps — everything after the
 * `steps: &name` line — or the walk cannot see which builds a leg runs. */
function expandAnchors(list: Job[]): Job[] {
  const anchorSteps = new Map<string, string>();
  for (const j of list) {
    const m = /^ {4}steps:\s*&([\w-]+)[ \t]*$\n([\s\S]*)$/m.exec(
      j.lines.join("\n"),
    );
    if (m) anchorSteps.set(m[1], m[2]);
  }
  return list.map((j) => {
    const ref = /^ {4}steps:\s*\*([\w-]+)[ \t]*$/m.exec(j.lines.join("\n"));
    if (!ref) return j;
    const steps = anchorSteps.get(ref[1]);
    if (!steps)
      throw new Error(
        `job ${j.name} references unknown steps anchor ${ref[1]}`,
      );
    return { name: j.name, lines: [...j.lines, ...steps.split("\n")] };
  });
}

/** The e2e legs: jobs whose steps run the terminal smoke + BDD suite. */
function e2eLegs(): Job[] {
  return expandAnchors(jobs(readText(WORKFLOW))).filter((j) =>
    j.lines.some((l) => /bun run test:e2e\b/.test(l)),
  );
}

/** A literal OPENCODE_VERSION pin in the job's env, if it carries one. */
function pinnedVersion(job: Job): string | null {
  const m = /^\s*OPENCODE_VERSION:\s*"?([0-9][0-9.]*)"?\s*$/m.exec(
    job.lines.join("\n"),
  );
  if (!m) return null;
  return /^\d+\.\d+\.\d+$/.test(m[1]) ? m[1] : null;
}

/** Runtime resolution: the job asks npm for a dist-tag instead of naming
 * a version, and carries no pin. The result is the tag the job asks for,
 * or null when the job does not resolve at run time. */
function runtimeDistTag(job: Job): string | null {
  const text = job.lines.join("\n");
  const m = /npm view[^\n]*\bdist-tags\.([A-Za-z0-9._-]+)/.exec(text);
  return m ? m[1] : null;
}

/** The coverage statement's home: the section that names each leg's build. */
function smokeSection(): string {
  const m = /^## What the smoke suite boots\n([\s\S]*?)(?=\n## )/m.exec(
    readText(DEV_DOC),
  );
  if (!m)
    throw new Error(
      "development.md has no 'What the smoke suite boots' section",
    );
  return m[1];
}

/** The job names the doc's table says run `bun run test:e2e`. */
function tableE2eJobs(): string[] {
  const row = /^\|[^\n]*`bun run test:e2e`[^\n]*$/m.exec(readText(DEV_DOC));
  if (!row)
    throw new Error("development.md has no table row for `bun run test:e2e`");
  const cells = row[0].split("|").map((c) => c.trim());
  if (cells.length < 3)
    throw new Error("the `bun run test:e2e` table row has no job column");
  return cells[2]
    .split(",")
    .map((s) => s.trim().replace(/`/g, ""))
    .filter(Boolean)
    .sort();
}

test("the documented e2e job list matches the workflow's e2e legs", () => {
  const legs = e2eLegs()
    .map((j) => j.name)
    .sort();
  expect(legs.length, "the workflow has at least one e2e leg").toBeGreaterThan(
    0,
  );
  expect(tableE2eJobs()).toEqual(legs);
});

test("the documented pins equal the workflow's pins, and the statement names every leg", () => {
  const section = smokeSection();
  const docPins = [
    ...new Set(section.match(/\b\d+\.\d+\.\d+\b/g) ?? []),
  ].sort();
  const workflowPins = [
    ...new Set(
      e2eLegs()
        .map(pinnedVersion)
        .filter((v): v is string => v !== null),
    ),
  ].sort();
  expect(docPins).toEqual(workflowPins);
  for (const job of e2eLegs()) {
    expect(
      section.includes(`\`${job.name}\``),
      `the coverage statement must name the ${job.name} leg`,
    ).toBe(true);
  }
});

test("every e2e leg is pinned or resolves at run time, and the dynamic leg says so in both artifacts", () => {
  const section = smokeSection();
  for (const job of e2eLegs()) {
    const pinned = pinnedVersion(job) !== null;
    const dynamic = runtimeDistTag(job) !== null;
    expect(
      pinned !== dynamic,
      `job ${job.name} must carry exactly one build mechanism: a literal OPENCODE_VERSION pin or a run-time npm resolution`,
    ).toBe(true);
    if (dynamic) {
      // The statement must describe the resolution rather than a fixed
      // version; the pin-set equality above already fails if the section
      // names a version for this leg.
      expect(
        section,
        "the statement must describe run-time resolution",
      ).toMatch(/at run time/);
      expect(section).toMatch(/npm/);
    }
  }
});

test("every run-time leg resolves the latest dist-tag", () => {
  const dynamic = e2eLegs().filter((j) => runtimeDistTag(j) !== null);
  expect(
    dynamic.length,
    "the workflow has at least one run-time e2e leg",
  ).toBeGreaterThan(0);
  for (const job of dynamic) {
    // The package also carries beta and dev tags; a leg that resolved
    // another channel would smoke a build no user installs.
    expect(
      runtimeDistTag(job),
      `job ${job.name} must resolve the latest dist-tag, not another release channel`,
    ).toBe("latest");
  }
});
