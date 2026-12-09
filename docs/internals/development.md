# Development internals

What the local commands really run, what the smoke suite boots, and how the
published npm surface is decided. The commands themselves and the BDD-first
rule stay in the README.

## Local command to CI job

| Local command | Where it runs in CI | Gates a merge |
| --- | --- | --- |
| `bun run typecheck` | inside the job named `lint` | yes, under that name |
| `bun run lint` | `lint` | yes |
| `bun run test` | `test`, re-run in `test-windows` | `test` yes; `test-windows` reports only |
| — | `coverage` | reports only — no threshold |
| `bun run test:e2e` | `smoke`, `smoke-stable`, `smoke-latest` | `smoke` only |
| `bun run test:bun-floor` | `bun-floor` | reports separately for now |

`tsc --noEmit` has no check of its own in CI — it runs inside `lint`, so a green `lint` silently implies a green typecheck.

Which event runs what: a pull request runs every job above — the `windows-latest` legs included; a push to `main` runs `lint`, `test` and `coverage` only, and `workflow_dispatch` is the same set as push. The Windows and smoke legs are held back from the push so that `main` re-runs stay cheap. The comment policy (`lint:comments`) runs only on pull requests: on a push there is no pull request and no base to compare added lines against, so the step is gated to `pull_request` rather than run against an empty diff.

`bun run lint` checks lint rules and TypeScript/TSX formatting, and CI calls the same command. Lint warnings stay advisory; formatting differences fail the check. Markdown commands, prose, JSON data and historical benchmark records are outside the formatter's scope.

The test scripts run files across at most four worker processes with Bun's file isolation. To reproduce an order-dependent failure the way it would appear in one shared process, run `bun test ./test/` or `bun test ./e2e/ --timeout 240000` directly.

## Host interface and reference harness

The [host contract](host-contract.md) specifies the ports, semantic obligations,
capabilities and shared project/global ownership rules. `src/runtime/` contains
the shared setup, lifecycle and capture policy; `test/simulator/` implements the
same interface with controlled failures and event ordering. Run
`bun run test:simulator` without installing another harness or using a model
service. These tests also run in the ordinary unit suite.

The production OpenCode adapter lives in `src/adapters/opencode/`, including
its terminal UI. Its plugin supplies the same host interface as the reference
implementation. Adapter conformance tests run the real engine with both hosts;
the package keeps its existing OpenCode entry points.

## Adapter ownership

The OpenCode adapter owns its implementation under `src/adapters/opencode/`.
Adapters share the memory engine and host contract, not another adapter's
implementation. The Pi-family adapters that once lived here were extracted to
their own repos on 2026-12-09:
[ocsi-pi](https://github.com/abogartz/ocsi-pi),
[ocsi-oh-my-pi](https://github.com/abogartz/ocsi-oh-my-pi) and
[ocsi-dsh](https://github.com/abogartz/ocsi-dsh).
`test/host/import-boundary.test.ts` checks relative imports and re-exports across
the boundaries that remain. The reference and production adapters still run the
same behavioral conformance assertions.

The external API is experimental: it uses exact version matching and may evolve
as host integration bugs are resolved; it does not yet promise compatibility
between independently released versions. Each published adapter repo documents
its own release flow.

## What the smoke suite boots

The smoke jobs run the same suite and print the exact OpenCode CLI version.
Three legs, three check names: `smoke` gates the compatibility baseline pin,
OpenCode 2.0.26; `smoke-stable` is informational and gates the stable pin,
OpenCode 2.4.1 — update that pin by PR. `smoke-latest` is informational and
resolves the newest published build at run time from the npm `latest`
dist-tag of `@opencode/cli-linux-x64`, so its build is whatever npm served
when the check ran. Builds between and beyond the pins are not individually
gated; a one-patch host drift lands on `smoke-latest` when it publishes.
Before retiring the baseline, document the new minimum supported host and
announce how long the existing coverage will remain.

`e2e/` boots the **real opencode CLI** against each candidate in a fully isolated instance (fresh config, fresh db, fresh memory store, empty `HOME`) driven by a scripted OpenAI-compatible fake model — no API keys. It covers loading from the source tree and from the packed npm artifact installed runtime-deps-only, plus BDD flows for remember, recall, exact and near duplicates, ungrounded claims, and forget. Needs `opencode` on `PATH` locally, or set `OPENCODE_BIN`. A `test-windows` leg also runs the suite on Windows; it reports without gating merges.

## The published surface is `package.json`

`exports` is the only import surface other code can reach (`.` → `index.ts`,
`./host` and `./status` → the public entry points, `./tui` → `tui.ts`); `files` is the packaging list. `files` covers `src/`, so anything reachable from an `exports` target ships, but a new top-level file or directory — or anything the plugin reads at runtime outside those paths — must be added to `files` or it works from the checkout and vanishes from the npm artifact. The packed-artifact load in `e2e/` turns that miss red.
