#!/usr/bin/env node
// Publisher for the engine event bus (plan of record:
// ocsi-adapter-extraction-plan.md, phase 6). SNS/SQS style: this is the
// publisher; each adapter repo's .github/workflows/fanout-receiver.yml is
// the subscriber.
//
// The dispatch asserts "engine X is published and ready" to every adapter
// repo, so that assertion must be true when it is made. The release
// workflow's npm publish can land a minute or two AFTER the workflow
// completes (measured: 57–95 s), so a dispatch fired at workflow completion
// announces a version the registry cannot resolve yet, and every receiver
// then fails its lockfile step on a version that does not exist. This is an
// outbox, not a race: the event goes out only after the state it announces
// is visible. waitForPublished polls the registry until the version
// resolves; its timeout is an anomaly bound, not a guess at how long
// publishing takes — when it expires, the publish pipeline itself failed,
// the publisher says so, and nothing is dispatched.
//
// The publisher does not wait on receiver acks: receiver health is the
// subscriber's concern — a failing receiver workflow emails the owner, and
// each receiver records its own bump outcomes as issues in its repo. Only
// the publisher's own work not landing — a dispatch failure, or an engine
// version the registry never confirms — exits non-zero.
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
//   FANOUT_NOTE / FANOUT_ENGINE_VERSION / FANOUT_NPM_REGISTRY /
//   FANOUT_READY_TIMEOUT_MS / FANOUT_READY_POLL_MS env vars are also honored.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const REPOS = [
  "abogartz/ocsi-dsh",
  "abogartz/ocsi-pi",
  "abogartz/ocsi-oh-my-pi",
];
const EVENT_TYPE = "ocsi-engine-event";

const pkgJson = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);
const PACKAGE_NAME = pkgJson.name;

// An override that is not a positive finite number would poison the wait
// loop (NaN deadlines never expire), so a bad value falls back with a note
// instead of hanging the publisher.
function envMs(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    console.error(`${name}="${raw}" is not a positive number — using ${fallback}`);
    return fallback;
  }
  return n;
}

const NPM_REGISTRY =
  process.env.FANOUT_NPM_REGISTRY ?? "https://registry.npmjs.org";
// The bound is for "the publish pipeline did not deliver", not for how long
// publishing normally takes: the observed lag is ~1–2 minutes, so 10 minutes
// is an anomaly ceiling, not a budget.
const READY_TIMEOUT_MS = envMs("FANOUT_READY_TIMEOUT_MS", 600_000);
const READY_POLL_MS = envMs("FANOUT_READY_POLL_MS", 10_000);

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
  pkgJson.version,
);

// Polls the registry's packument (GET /<packageName>) until the version
// appears in its versions map. The packument is the document `npm install`
// actually reads: the installer resolves versions from it and raises
// ETARGET when the version is absent from its versions map, while the
// version endpoint's document can become visible at a different time (a
// stale CDN edge, origin view lag) — so a 200 on the version endpoint
// proves nothing about installability. Only a packument carrying the
// version confirms the release landed: every other outcome — non-200
// status, network error, attempt timeout, unparsable body, absent version —
// is "not confirmed yet" and keeps the loop going. Throws when the anomaly
// bound expires first; the caller must treat that as a hard stop.
export async function waitForPublished(packageName, version, options = {}) {
  const registry = options.registry ?? NPM_REGISTRY;
  const pollMs = options.pollMs ?? READY_POLL_MS;
  const timeoutMs = options.timeoutMs ?? READY_TIMEOUT_MS;
  const url = `${registry.replace(/\/+$/, "")}/${packageName}`;
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;
  for (;;) {
    attempt += 1;
    let status = 0;
    // The per-attempt timeout makes the bound strict: a hung connection
    // cannot carry one attempt past the deadline (undici's own defaults run
    // minutes-long, and the loop's math cannot cap what it does not bound).
    let remaining = deadline - Date.now();
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(Math.max(1, remaining)),
      });
      status = res.status;
      if (status === 200) {
        // A 200 whose packument lacks the version is the staggered-
        // visibility case, not an error: the installer would ETARGET, so
        // the loop keeps waiting rather than announcing an unresolvable
        // version.
        const packument = await res.json();
        const versions = packument?.versions;
        if (versions && versions[version]) {
          console.log(
            `engine ${version} is on the npm registry (packument HTTP 200, attempt ${attempt})`,
          );
          return;
        }
      }
    } catch {
      status = 0; // network error, unreachable registry, attempt timeout, or unparsable body
    }
    remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(
        `engine ${version} is not on the npm registry after ${attempt} attempt(s) and ${timeoutMs}ms (last packument status ${status}) — the release publish did not land`,
      );
    }
    console.log(
      `engine ${version} not on the npm registry yet (packument HTTP ${status}, attempt ${attempt}); retrying in ${Math.round(Math.min(pollMs, remaining))}ms`,
    );
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(pollMs, remaining)),
    );
  }
}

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

async function main() {
  // The announcement must be true before it is made: confirm the version is
  // on the registry, or fail loudly without dispatching anything.
  try {
    await waitForPublished(PACKAGE_NAME, engineVersion);
  } catch (err) {
    console.error(err.message);
    console.error(
      "no fan-out dispatched — the publisher will not announce a version the registry cannot resolve",
    );
    process.exit(1);
  }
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

// The script is a CLI, but the test suite imports waitForPublished from it;
// only run the fan-out when this file is the entry point.
const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) main();