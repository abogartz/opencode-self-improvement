#!/usr/bin/env node
// Manual fan-out publisher for the engine event bus (plan of record:
// ocsi-adapter-extraction-plan.md, phase 6). SNS/SQS style: this is the
// publisher; each adapter repo's .github/workflows/fanout-receiver.yml is
// the subscriber that acks with "got the message, boss!".
//
// It POSTs a `repository_dispatch` (event type `ocsi-engine-event`) to every
// adapter repo, then polls each repo's receiver run and self-reports
// delivery — one line per repo, non-zero exit if any receiver misses.
//
// Auth: uses $GH_TOKEN when set (CI — the workflow mints a short-lived
// ocsi-triager installation token with Contents:write), otherwise the local
// `gh auth` login. GITHUB_TOKEN cannot dispatch across repos, so the fan-out
// needs its own credential with dispatch rights on ocsi-dsh, ocsi-pi, and
// ocsi-oh-my-pi.
//
// Usage:
//   node scripts/fanout-publish.mjs [--note "..."] [--engine-version X]
//   FANOUT_NOTE / FANOUT_ENGINE_VERSION env vars are also honored.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const REPOS = [
  "abogartz/ocsi-dsh",
  "abogartz/ocsi-pi",
  "abogartz/ocsi-oh-my-pi",
];
const EVENT_TYPE = "ocsi-engine-event";
const RECEIVER_WORKFLOW = "fanout-receiver.yml";
const ACK_PHRASE = "got the message, boss!";
// The receivers now wait for their bump PR to merge (auto-merge gated on the
// required checks) before their run completes — dsh's cold-runner npm ci +
// build plus the Windows check leg can take ~10 minutes. 15 minutes leaves
// headroom without masking a genuinely dead receiver.
const POLL_TIMEOUT_MS = 15 * 60 * 1000;
const POLL_INTERVAL_MS = 5 * 1000;

function arg(name, fromEnv, fallback) {
  const i = process.argv.indexOf(name);
  if (i !== -1 && process.argv[i + 1]) return process.argv[i + 1];
  if (fromEnv) return fromEnv;
  return fallback;
}

const note = arg("--note", process.env.FANOUT_NOTE, "manual fan-out");
const engineVersion = arg(
  "--engine-version",
  process.env.FANOUT_ENGINE_VERSION,
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
    .version,
);

function gh(args, stdin) {
  return execFileSync("gh", args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    ...(stdin === undefined ? {} : { input: stdin }),
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function shortName(repo) {
  return repo.split("/")[1].replace(/^ocsi-/, "");
}

function listRuns(repo) {
  return JSON.parse(
    gh([
      "run",
      "list",
      "--repo",
      repo,
      "--workflow",
      RECEIVER_WORKFLOW,
      "--limit",
      "10",
      "--json",
      "databaseId,status,conclusion",
    ]),
  );
}

function dispatch(repo) {
  const body = JSON.stringify({
    event_type: EVENT_TYPE,
    client_payload: {
      source: "opencode-self-improvement",
      note,
      engine_version: engineVersion,
    },
  });
  gh(["api", `repos/${repo}/dispatches`, "-X", "POST", "--input", "-"], body);
}

async function waitForAck(repo, knownIds) {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  for (;;) {
    await sleep(POLL_INTERVAL_MS);
    const fresh = listRuns(repo).find(
      (r) => !knownIds.has(r.databaseId) && r.status === "completed",
    );
    if (fresh) return fresh;
    if (Date.now() > deadline) {
      throw new Error(
        `${repo}: no new ${RECEIVER_WORKFLOW} run completed within ${Math.round(POLL_TIMEOUT_MS / 1000)}s`,
      );
    }
  }
}

function ackLine(repo, runId) {
  try {
    const log = gh(["run", "view", String(runId), "--repo", repo, "--log"]);
    const line = log.split("\n").find((l) => l.includes(ACK_PHRASE));
    return line ? line.trim() : null;
  } catch {
    return null;
  }
}

async function main() {
  // Snapshot receiver run ids first so polling keys on the run OUR dispatch
  // created, not an earlier one.
  const known = new Map(
    REPOS.map((repo) => [
      repo,
      new Set(listRuns(repo).map((r) => r.databaseId)),
    ]),
  );
  for (const repo of REPOS) {
    dispatch(repo);
    console.log(
      `dispatched ${EVENT_TYPE} to ${repo} (engine ${engineVersion})`,
    );
  }

  const results = await Promise.all(
    REPOS.map(async (repo) => {
      try {
        const run = await waitForAck(repo, known.get(repo));
        if (run.conclusion !== "success") {
          return {
            ok: false,
            line: `${repo}: receiver run ${run.databaseId} concluded ${run.conclusion}`,
          };
        }
        const ack = ackLine(repo, run.databaseId);
        return {
          ok: true,
          line: `${shortName(repo)}: received (run ${run.databaseId})${ack ? ` — "${ACK_PHRASE}"` : ""}`,
        };
      } catch (err) {
        return { ok: false, line: `${repo}: ${err.message}` };
      }
    }),
  );

  let failed = false;
  for (const r of results) {
    console.log(r.ok ? r.line : `FAIL ${r.line}`);
    if (!r.ok) failed = true;
  }
  process.exit(failed ? 1 : 0);
}

main();