# Memory for upstream Pi

The upstream Pi adapter provides fourteen memory tools, relevant context,
automatic turn-end and compaction capture, `/repo-init`, `/memory-report` and
`/memory`, and combined/per-harness statistics. It uses the same memory engine
and store as OpenCode and oh-my-pi.

## Install

Pi 1.7.0 (`@earendil-works/pi-coding-agent`) runs on its own Node runtime —
plain `pi`, no Bun required. Pi 1.7.0's floor is Node 22.19.0, which provides
the `node:sqlite` store lock the engine uses. Bun is the development and test
runtime of this repository; users never need it. The Pi adapter first shipped
in 0.40.0, with plain-Node memory support in 0.41.0. Tested against upstream Pi
1.7.0; the older `@mariozechner/pi-coding-agent` package and earlier are untested.

```sh
pi install npm:opencode-self-improvement
```

Restart Pi after installing or updating.

## Share and configure

Set `OPENCODE_MEMORY_DIR` to the same absolute directory for Pi, oh-my-pi and
OpenCode. Launch them in the same project directory to share project memories;
explicit global memories are eligible across projects.

Pi reads `pi.json` in that memory directory (default:
`~/.config/opencode/memory/pi.json`); set `PI_MEMORY_CONFIG` to another path.
Settings are validated at startup and do not affect the other adapters.
**Automatic capture is enabled by default** — an additional model call using the
current model and Pi's configured provider/auth registry, with credentials
best-effort scrubbed and thinking blocks and raw tool results excluded. Normal
provider charges apply. Set `autoCapture` to `false` to disable it. See
[shared options](docs/reference/options.md).

## Verify or remove

1. Run `/memory-report`, then `/repo-init` if desired.
2. Have Pi read a project file and explicitly save a verified fact with
   `memory_remember`.
3. Start another session in the same project and recall it with `memory_recall`.
4. Recall it from OpenCode or oh-my-pi using the same store.

Remove a local registration with `pi remove /absolute/path/to/installed/package`
(the same source path shown by `pi list`). Removal leaves the store intact.
Restart Pi after registration changes.

## Working on the plugin

```sh
npm install --omit=dev   # or `bun install`
pi install .
pi list
```

Pi links a local directory, so retain it. The package's `pi.extensions`
manifest selects the Pi adapter; its `omp.extensions` manifest selects
oh-my-pi; OpenCode keeps the default package entry point. For a packed copy,
run `npm pack` (or `bun pm pack`) in the checkout, create an installation
directory with a private `package.json`, run
`npm install --ignore-scripts /absolute/path/memory.tgz` there, then
`pi install /absolute/path/to/installation/node_modules/opencode-self-improvement`.
Host SDKs are development dependencies and are not shipped as runtime
dependencies of the plugin.

```sh
bun install --cwd integration/pi --frozen-lockfile
bun install --cwd integration/oh-my-pi --frozen-lockfile
bun run test:pi
```

The same nine runtime contract scenarios run against the reference harness,
OpenCode, oh-my-pi and Pi — local scripted-provider behavior, not live
hosted-provider billing or interactive rendering. Pi does not have oh-my-pi's
extra-context compaction hook; capture starts only after successful compaction
and mines the original snapshot. Cooperative shutdown awaits accepted capture
passes and their terminal evidence without a cleanup timer.
