#!/usr/bin/env node
// Fire-and-forget publisher for the engine event bus (plan of record:
// ocsi-adapter-extraction-plan.md, phase 6). SNS/SQS style: this is the
// publisher; each adapter repo's .github/workflows/fanout-receiver.yml is
// the subscriber. A true fan-out is event-based, not request/response:
// dispatch the events, and the job is complete. The publisher does not wait
// on, poll, or require an ack from any receiver.
//
// Receiver health is the subscriber's concern: a failing receiver workflow
// emails the owner (GitHub's default notification), and each receiver
// records its own bump outcomes as issues in its repo. Only a dispatch
// failure — the publisher's own work not landing — exits non-zero.
//
// It POSTs a `repository_dispatch` (event type `ocsi-engine-event`) to every
// adapter repo.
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

function main() {
  const failures = [];
  for (const repo of REPOS) {
    try {
      dispatch(repo);
      console.log(
        `dispatched ${EVENT_TYPE} to ${repo} (engine ${engineVersion})`,
      );
    } catch (err) {
      failures.push(repo);
      console.error(`FAIL ${repo}: ${err.message}`);
    }
  }
  if (failures.length > 0) {
    console.error(
      `fan-out incomplete — dispatch failed for: ${failures.join(", ")}`,
    );
    process.exit(1);
  }
  console.log(
    `fan-out complete — ${REPOS.length} events dispatched, not waiting on receivers`,
  );
}

main();