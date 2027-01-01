# Opencode-Self-Improvement

**Durable project memory for [OpenCode](https://opencode.ai).** A fresh session can build on the commands, conventions, and decisions saved in earlier sessions.

Save your repo’s test command once, and OpenCode can recall it the next time you ask how to run tests. The plugin brings relevant memories into context automatically and stores them locally, scoped to your repo by default. You can inspect what it recalled and correct or undo a memory as the project changes.

## Use with your harness

Memories are plain files in one directory on your machine rather than state inside one agent, so the same memory can serve more than one harness. This package ships the [OpenCode](https://opencode.ai) adapter, which the quick start below installs. Pi, oh-my-pi and dsh are served by separately maintained adapters — [ocsi-pi](https://github.com/abogartz/ocsi-pi), [ocsi-oh-my-pi](https://github.com/abogartz/ocsi-oh-my-pi) and [ocsi-dsh](https://github.com/abogartz/ocsi-dsh) — that read and write the same store: point them at the same `OPENCODE_MEMORY_DIR` and a convention you save in one is waiting for you in the others. How much an adapter captures per turn depends on what its host allows at shutdown, so each adapter's own page spells out what applies. Using something else? [Writing an adapter](docs/reference/adapters.md) explains the seam — one interface of seven members, two of them optional.

## Quick start

**Before you install.** Auto-capture is on by default and can send conversation content to your configured model. [See what it sends and how to opt out](#auto-capture).

Install in OpenCode (Bun 1.4.0+).

```sh
opencode plugin add opencode-self-improvement
```

Restart OpenCode. For the desktop app, run `opencode service restart`.

1. In a fresh npm project with a `test` script in its root `package.json`, run `/repo-init` in OpenCode. In the `memory_init` tool output, look for the exact command `npm run test` and check the `Memories:` line for `collapsed=0` and `blocked=0`.
2. Open a fresh session in the same repo and ask “How do I run the test script?”
3. Use `/memory` in the terminal UI or `/memory-report` in chat to see what memory reached the session.

`/repo-init` detects up to eight commands. For package scripts it uses the root `packageManager` declaration (Bun, pnpm, Yarn or npm), then the lockfiles if they identify a single runner. Otherwise it uses npm. Run `/repo-init force` after a refactor or a package manager change. [See manual, pinned, and checkout installs](docs/reference/install.md).

**Check what was saved.** The script list shows what the plugin detected. If it blocked or combined writes, ask the agent to verify the command with `memory_recall`. `npm run test:e2e` runs a different script. For a blocked write, inspect `memory_evidence ev=write_blocked` and read the script before retrying. Confirm any team convention the agent inferred.

In OpenCode, [`/review-memories`](docs/reference/surfaces.md#review-session-memories) proposes up to three project memories with supporting evidence. Keep, edit, or discard them in chat. For manual review alone, set `autoCapture: false` before starting the session. Auto-capture is on by default and can save drafts before you approve or discard them.

![Ten-second demo: remember, recall, correct, undo](docs/assets/demo.gif)
*Scripted turns using the real plugin and store with a fake model. Regenerate with `vhs demo.tape`.*

## What memory is worth, measured

The full story is in [Notes, not orders: what the memory benchmark proved](docs/what-this-proved.md) — twenty-four runs on one real Django bug, and the one habit that decides whether memory makes your agent faster or walls it. The plugin now writes notes by default: it records what was observed, and leaves the conclusion to the reader.

A remembered fact let a later session complete a task it otherwise failed. The benchmark used one local model and a leak-checked fixture that kept the answer out of the files available to the agent. [Transport benchmark record](https://github.com/abogartz/opencode-self-improvement/issues/391)

**The metric.** `work = session generation + capture generation`, with cache read and cache write reported separately and never folded into a total. Capture is a separate model call after the turn, outside the session's usage. [Reuse benchmark](https://github.com/abogartz/opencode-self-improvement/issues/385) · [Metric correction](https://github.com/abogartz/opencode-self-improvement/issues/392)

| Result | n | Seat | What was measured |
| --- | --- | --- | --- |
| **Transport.** A fact learned in one session reaches a later session that provably cannot obtain it any other way | 5 per arm, with the empty-store floor verified first | `evo/Qwen3.8-Flash-Next-UD-Q4_K_XL`, local seat behind a recording proxy | empty store **0/5** (every failure: the artifact was never written), same store seeded **5/5**. Fixture leak-checked: no form of the answer is in any file the agent sees |
| **Reuse.** A memory reduces the work on a task the agent already passes | 6 pairs | same seat | median of the six per-pair L2/L0 work ratios — sorted 0.54, 0.79, 0.84, 0.98, 1.06, 1.23, middle two averaged — **0.91×**, higher in 2 of 6, inside the pre-registered 0.80–1.25 band: **no measurable effect at 20% resolution**. An unrelated memory: **0.99×**, same estimator, higher in 3 of 6 |
| **Notes.** Note-style memory rows solve a real fixture bug that order-style rows do not, and the quickest note-style runs finish in a fraction of the control's time | 24 runs on one Django fixture: 10 note-style and 13 order-style with memory carried forward between runs, 1 control with memory off | Qwen4-35B (low-thinking), a local llama.cpp box | note-style **8/10** solved (the last seven in a row), order-style **0/13**, control **1/1** at 848 s; the four quickest note-style runs finished in 128 to 243 seconds — 3.5 to 6.6 times faster than the control's single run |

The transport result measures task completion. A token-saving or billing claim would require separate evidence.

**Rules for any cost claim in this repository** — published in `bench/claims.json`, enforced in CI by `test/host/claims.test.ts`:

- No cost claim below **n=6 pairs per arm**; a ratio at `6 ≤ n < 21` is labelled "20% resolution".
- A **seat** and a **metric** are named on the same line as the number.
- The word "cheaper" does not appear without those.
- An issue or PR body making a cost claim owes the same n, seat and metric. CI reads only this file, so that half is enforced by review.
- Nothing reproduces at n=1: the same arm on the same fixture, both runs passing, differed by more than 2×.
- Cache state is reported, never assumed. Two runs that start from different cache states are not a saving.

## What you get

- **Keep context between sessions.** A keyword matcher brings relevant memories into the prompt within a 1,200-character budget by default. During compaction the plugin shares durable facts with the summarizer. [Recall quality](docs/internals/recall-quality.md) · [Prompt budgets and cache behavior](docs/internals/injection-cost.md)
- **Check facts before saving.** Write gates check cited code and paths against the current tree, screen for near-duplicates and contradictions with retired memories, and log the reason for a refusal in `memory_evidence`. [Write gates](docs/internals/write-gates.md)
- **Trust a row that carries a certificate.** A row can name a premise-certificate script that re-checks the row against the current repo when it is recalled. The engine does not execute store scripts unless the operator opts in with `OPENCODE_MEMORY_ALLOW_CERT_EXEC`; by default, rows carrying a certificate render plain. [Security](SECURITY.md) · [Environment variables](docs/reference/options.md)
- **Keep project context scoped.** Memories live outside the repo in `~/.config/opencode/memory` by default. Use `OPENCODE_MEMORY_DIR` to move the store and `memory_remember global: true` for a preference you want across repos. [Repo scoping](docs/internals/repo-scoping.md) · [Secret redaction](docs/internals/secret-redaction.md)
- **See and correct what it learned.** Inspect the memory block and blocked writes in `/memory` or `/memory-report`. Use `memory_update` to correct a memory, `memory_forget` to retire it, and `memory_undo` to restore a snapshot. Export or import JSONL to move the store. [Status and browser editor](docs/reference/surfaces.md) · [Export and import](docs/internals/export-import.md)

Preview stale threads to retire with `memory_decay`, or review near-duplicate merge proposals with `memory_consolidate`. [Use ledger and consolidation](docs/internals/use-ledger.md)

Find configuration, store behavior, and contributor guides in the [documentation index](docs/README.md) and [architecture decisions](docs/adr/README.md).

## Options

Zero configuration is the default.

| Option | Default | What it does |
| --- | --- | --- |
| `injectBudget` | `1200` | Character cap on the injected relevance block and each contextual pull. |
| `frontierBudget` | `3 × injectBudget` | Character cap on the session-start open-threads block. A thread longer than the budget is not injected and is reported as omitted. |

See [options](docs/reference/options.md) for the plugin object settings, including capture, `contradictionSurface`, `notifyBlocked` and contextual pull scope. Read [Research flags](docs/reference/flags.md) before changing capture or recall safeguards.

## Auto-capture

At turn-end and compaction, auto-capture can use a model call to propose up to `captureMax` candidates (default 3), through the same write gates as manual saves, with a 5-minute cooldown per session and trigger. An invalid `captureModel` disables it with a startup warning; the setting expects `provider/id`. Prefer a `captureModel` that does not think: one recorded call (n=1, cache excluded) on seat `evo/Qwen3.8-Flash-Next-UD-Q4_K_XL` decoded 1,232 completion tokens for a ~1,200-token prompt, only ~343 of them the JSON answer — one call's shape, not a cost claim.

It also fires mid-session, on a cadence: after `captureEveryNTurns` usage receipts that are new to the session's accounting have counted, a capture pass runs. The default is 5 — the cadence the knob was benchmarked at, in issue #666. What counts as one receipt differs by adapter, so 5 is not 5 turns on any of them. The full row, including how to turn the trigger off (`0`, on every adapter), is in [docs/reference/options.md](docs/reference/options.md).

`captureSeatLimit` defaults to `1` concurrent capture pass across all processes, sessions, providers and models sharing a store. A dual-model pass uses one seat at a time. If the wait for a seat times out, the capture cursor stays put and any applicable cooldown stays in effect. Another eligible trigger is needed to try again. Set `0` for unlimited concurrency.

Auto-capture is on by default and sends conversation content to your configured model — reasoning excluded, credentials best-effort scrubbed — until you set `autoCapture` to `false`. When the inherited model refuses the call — quota, auth, or availability — capture stops for that session and `memory_status` names the refusal instead of reading healthy.

```json
{
  "plugins": [{ "package": "opencode-self-improvement", "options": { "autoCapture": false } }]
}
```

## Development

Run `bun run gate` locally for comment checks, typechecking, lint, unit tests and terminal smoke including BDD. CI also runs `bun run test:adapter-package`. Pull requests require `lint`, `test`, `test-windows` and `smoke`. Use Bun **1.4.4** to match CI.

```sh
bun run gate          # full gate: typecheck + lint + tests + smoke
bun run gate:hooks    # once per clone: run the gate on `git push`
bun run test          # unit tests (test/)
bun run test:simulator # scripted host scenarios; no harness CLI or model service
bun run test:e2e      # BDD integration (e2e/) — needs opencode on PATH or OPENCODE_BIN
```

Before opening a PR that changes memory writes, reference scanning, storage, ledger rotation, recall, relevance selection, tokenization or redaction, run `bun run test:performance` locally. Follow the [local performance checks](docs/internals/development.md#local-performance-checks) to compare against a baseline and report the results. This runs separately from `bun run gate` and CI.

Feature order is BDD-first: e2e scenario → implementation → unit tests. If no scenario turns red first, the feature has no observable contract.

## Troubleshooting

One row per problem with its fix — tools not available, blocked writes, an argument-schema rejection, a busy store, stale plugin, auto-capture doing nothing, malformed rows, missing `/repo-init` — is in [docs/reference/troubleshooting.md](docs/reference/troubleshooting.md).
