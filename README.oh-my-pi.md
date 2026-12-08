# Memory for oh-my-pi

An oh-my-pi adapter for this project's memory engine: fourteen memory tools,
relevant context, automatic turn-end and compaction capture, native memory
commands, and per-harness statistics. Memories can be shared with OpenCode in
the same store and project directory.

Tested with **oh-my-pi 19.2.1**; published since 0.40.0. Upstream Pi is served
by [the Pi adapter](README.pi.md); dsh is not supported by this adapter.

Install from the registry with `omp plugin install opencode-self-improvement`,
then restart oh-my-pi. Run for real on oh-my-pi 19.2.1: 0.42.8 installed.

**Auto-capture is enabled by default in interactive/RPC sessions.** It makes an
additional call to your selected model using conversation text after a
best-effort credential scrub; thinking blocks and raw tool results are excluded.
In print/JSON mode the default request deadline does not fit oh-my-pi 19.2.1, so
those runs record a refusal before generation.

## Share an existing OpenCode store

Set `OPENCODE_MEMORY_DIR` to the same absolute directory in both launch
environments and start both harnesses in the same project directory. Use your
existing store path to retain its memories; the setting selects a store, it
does not copy or migrate one.

## Verify it

Run `/memory-report` to check status and per-harness statistics (`/memory`
belongs to oh-my-pi's built-in memory backend). `/repo-init` derives
build/test command memories. Have the session read a project file, save a
verified fact with `memory_remember`, and recall it in a fresh session with
`memory_recall`. Capture is selective — cooldowns, duplicate facts, and the
write gates can produce no new memory.

## Configure or disable auto-capture

Create `oh-my-pi.json` in the memory directory and restart oh-my-pi after editing:

```json
{
  "autoCapture": false,
  "injectBudget": 1200
}
```

The normal plugin registration reads this file; no wrapper is needed. Set
`OMP_MEMORY_CONFIG` to an absolute JSON file path to use a different location.
To retain turn-end capture but disable capture during compaction, set
`"captureOnCompact": false`. See the [configuration reference](docs/reference/oh-my-pi.md#configure-the-adapter).

## Working on the plugin

With Bun and oh-my-pi installed, run these commands from the checkout:

```sh
bun install --frozen-lockfile
omp plugin install .
omp plugin list
```

For a different working directory, pass the checkout's absolute path instead of
`.`. oh-my-pi treats local-directory installation as a link, so retain it. For
a packed installation that does not depend on a source checkout, see the
[installation reference](docs/reference/oh-my-pi.md#install-a-packed-copy).

## Limits and removal

Capture uses the host SDK's default output budget. The shared request deadline
is 60 seconds, configurable with `"captureRequestTimeoutMs": 60000`; on exit
unfinished requests are aborted and recorded as `host_shutdown`.
`/memory-report` shows terminal reasons.

```sh
omp plugin uninstall opencode-self-improvement
```

Uninstalling removes the registration, not your memory store; see the
[full adapter reference](docs/reference/oh-my-pi.md).
