# ADR 0010 — The store locks through `node:sqlite`; the engine loads on Node and on Bun

Status: accepted (2026-11).
Code: `src/store/lock.ts` (the lock), `src/core/runtime/{fs,glob,proc}.ts` (the primitives), pinned by `test/portable/glob-parity.test.ts`; the Pi adapter's node-launcher pin left with the adapter extraction of 2026-12-09 (the Pi suite now lives in its own repo, [ocsi-pi](https://github.com/abogartz/ocsi-pi)). Issue: [#612](https://github.com/abogartz/opencode-self-improvement/issues/612); retires the stopgap of #610/#615.

## Decision

The engine's last Bun-specific runtime dependency is gone from every path a
host session walks. The store lock — the correctness mechanism for the whole
store — moved from `bun:sqlite` to `node:sqlite`, and the `Bun.file`,
`Bun.write`, `Bun.Glob` and `Bun.spawnSync` sites on the host paths were
replaced with Node-native primitives in `src/core/runtime/`. Pi is installed
and run with plain `pi`: no Bun, no hand-assembled launcher command, no
degraded "memory disabled" session. Bun remains the development and test
runtime of this repository; nothing here asks a contributor to switch.

## Context, with the numbers from #612

Pi's published launcher is a Node program (`dist/bundle/cli.js`,
`engines.node >=22.19.0`). Before this change, installing the plugin into that
Pi and launching it the way Pi told users to launch it produced either a dead
session (the pre-#610 throw) or a memory-free one (the #615 decline). The
measured Bun-specific surface across `src/` was: `bun:sqlite` in **1 file**
(`src/store/lock.ts`), `Bun.file` 8, `Bun.write` 7, `Bun.Glob` 6,
`Bun.spawnSync` 4, `Bun.version` 1 (already runtime-guarded), `Bun.serve` 1
(the viewer, a declared non-goal). The entry point was never the obstacle —
Pi loaded the TypeScript under Node without complaint; the primitives were.

## Why `node:sqlite` over the alternatives

- **`node:sqlite` (chosen).** No dependency, no native module, no prebuild
  matrix. The version floor (Node ≥ 22.5 for the module; 22.19 is already
  Pi's own floor) replaces a RUNTIME requirement with a plain NODE
  requirement — installable by every installer a Pi user has. Measured
  before porting, on both runtimes: `BEGIN IMMEDIATE`
  contention between two processes refuses with the busy family under
  `node:sqlite` exactly as under `bun:sqlite`, and a killed holder is
  released by the kernel with its handles. The port kept every protocol
  invariant: one SQLite database per lock, `busy_timeout = 0` so waiting
  stays in the async FIFO layer, rollback journal mode (one file per lock,
  no WAL sidecars), LRU connection cache.
- **`better-sqlite3` (rejected).** Broad Node coverage, but a native
  dependency with prebuilds per platform and its own install failure modes:
  it removes one install cliff by adding another.
- **Bun-required-and-owned (rejected).** Keeping `bun:sqlite` and shipping a
  launcher (#611/#613) is the cheapest non-broken experience, but "run Bun
  against the CLI path npm printed" is exactly the extra effort this plugin
  was scaring Pi users with. The launcher tickets keep their value for
  ergonomics (`--disable-warning=ExperimentalWarning`, one `ocsi` command);
  they are no longer the only thing standing between a user and memory.

## The two things that were not mechanical

1. **Error shapes.** `bun:sqlite` puts the extended SQLite name on `code` and
   the extended number on `errno`; `node:sqlite` — on Node and on Bun's shim
   alike — throws the generic `ERR_SQLITE_ERROR` name with the number on
   `errcode`. A classifier that trusts the name alone reads contention as
   fatal: the exact bug the 261-recovery table in `lock.test.ts` exists to
   catch. Both classifiers now resolve the class from the low byte of
   `errcode`/`errno` and only consume names starting `SQLITE_`.
2. **`Bun.Glob` semantics.** `test/portable/glob-parity.test.ts` diffs the
   replacement against `Bun.Glob` on the exact store patterns (`*.logfmt`,
   `*`) over a fixture with dotfiles, directories, a symlinked file, spaces
   and metacharacters. It caught two drifts during the port: Bun does not
   count symlink entries as files by default, and `Bun.file().exists()` is
   file-typed — a directory is false. Multi-level patterns throw rather than
   silently differ.

## Consequences

- oh-my-pi's published launcher is itself a Bun program (`#!/usr/bin/env bun`
  in the 19.2.1 bundle, with its own `MIN_BUN_VERSION`), so its users never
  faced Pi's Node cliff; what this port buys them is that the engine no
  longer branches on the host runtime at all. Bun's `node:sqlite` and the
  shim semantics they now run on are pinned by the parity test and the
  oh-my-pi integration suite.
- Users on Node below 22.19 are excluded from Pi by Pi itself, not by this
  plugin; the plugin's floor is Pi's floor, stated in the READMEs.
- Node 22 prints `ExperimentalWarning: SQLite` once per process on stderr.
  It is cosmetic and the launcher work (#611/#613) is the right place to
  suppress it with `--disable-warning=ExperimentalWarning`; the Pi adapter
  must not mutate the host's warning config from an extension.
- The store's permission contract ("private before the bytes") moved from
  spying `Bun.write` to the named seam `setPrivateWriteForTests` — same
  assertions, same fail-closed intent, now on the real write path.
- `src/adapters/opencode/` keeps its `Bun.*` use legitimately: OpenCode hosts
  plugins on Bun. The viewer (`Bun.serve`) stays Bun-only, outside every
  adapter's import graph.
- The Node-launched contract is pinned end-to-end: `node-launcher.test.ts`
  packs the tarball, installs it into a fresh Pi home, runs a print-mode
  session on Node with the scripted provider, and requires a grounded
  `memory_remember` row in the store — load, injection, gate, lock and
  publish, all under the interpreter real users have.
