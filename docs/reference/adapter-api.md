# External adapter API

`opencode-self-improvement/host` exports the shared `setupMemory` function and
the host contracts needed by an adapter in another package. Import this subpath,
not the default OpenCode plugin entry point or private `src/` paths. Loading the
host entry point does not register a production adapter or require its SDK.

This is an experimental public API, available in the published package.
Its contract version is **0.1.0**, independent of the
`opencode-self-improvement` package version. There is no separate SDK package.
Pin the exact engine release tested by your adapter and rerun its tests before
upgrading. A matching API version is a necessary check, not evidence that an
untested engine release works with your adapter.

See [what setup can verify](../internals/host-contract.md#what-setup-can-verify)
for port and declaration checks, [compaction](../STYLE.md#compaction) diagnostics and their limits.

## Experimental version policy

Both `/host` and `/status` export `ADAPTER_API_VERSION` and
`assertAdapterApiVersion(required)`. The initial policy is exact equality:
`0.1.0` matches, while `0.2.0`, ranges such as `^0.1.0`, and missing versions do
not. The check throws an actionable mismatch error.

Every `MemoryHost` must declare `apiVersion: "0.1.0"`. `setupMemory` rejects a
mismatch before reading other host ports, probing capture lifetime, configuring
the store, installing commands, or registering tools and lifecycle handlers.
Adapters that do native registration or call engine services before setup must
call `assertAdapterApiVersion("0.1.0")` first. Status-only clients use the same
check from `/status` before attaching their UI.

Keep the expected version as a literal owned by the adapter. Assigning the
engine's `ADAPTER_API_VERSION` to `host.apiVersion` would silently accept whatever
engine is installed and defeat the check. The exported constant identifies the
engine's contract; it does not tell an adapter which contract it implements.
`MemoryHost.apiVersion` is typed as `string` deliberately: an older adapter must
be able to declare its own version and be rejected at runtime by a newer engine.
Typing it as the installed engine's literal would not establish compatibility.

Run `bun test test/host/version-policy.test.ts` for the fast source-policy checks.
They inspect all maintained adapters, including the status-only OpenCode TUI,
for independent literal expectations and check the current-version claims in
this guide, the adapter reference and the host contract against the export.
Regression cases exercise borrowed versions, stale literals and missing checks.
These checks complement the packed/native mismatch tests; source inspection
alone does not prove that rejection precedes host access.

The version covers both public entry points: exported types and operations,
tool and lifecycle obligations, capture/disposal semantics, and the status
payload and presentation contract. Engine releases that preserve that contract
retain the API version. While experimental, use a new `0.x.0` revision for a
changed public contract, update adapters deliberately, and retain the old test
fixtures. There is no version negotiation or compatibility-range promise yet.
This is separate from native host SDK versions and durable memory-store formats.

Status writers stamp snapshots with `apiVersion`. The public `readStatus`
returns `null` for missing, unversioned or differently versioned snapshots,
including snapshots from another local engine process. An older snapshot may
therefore appear as no data until a matching writer refreshes it; it is not
silently interpreted as the current schema. Internal legacy readers retain
their existing behavior.

## Install the engine in an adapter package

Keep the adapter in its own repository and declare the engine in its runtime
`dependencies`. Package managers install that dependency when a user installs
the adapter. The host's own plugin loader must also register/enable the adapter;
downloading a dependency alone does not activate a plugin.

A published engine release contains this export. To test a local or unreleased
build, pack the actual package artifact. In the engine checkout:

```sh
bun install --frozen-lockfile
bun pm pack --filename /absolute/path/memory.tgz
```

Then, from the separate adapter package:

```sh
bun add --exact /absolute/path/memory.tgz
```

That tarball path is a local development dependency, not a distributable release
specification. Before publishing the adapter, replace it with an exact published
engine version containing this API. Do not publish a checkout link or copy of
the engine. The adapter's repository and the engine's repository can be separate;
their installed packages connect through the dependency and public export.

The engine supports Node.js 22.19+ and Bun 1.4.0+, with local filesystem access
and git. Public-entry consumers can typecheck with Node-only declarations;
they do not need Bun typings or a Bun process bridge. Node can import the
published `/host` and `/status` directly as ES modules without a TypeScript
loader. Bun and TypeScript resolve the original sources.
Node 22 may print an experimental warning for its built-in `node:sqlite` module.
The store lock uses this module without a runtime flag.

Both `npm pack` and `bun pm pack` run `prepack` with Bun to build the two Node
entries together. Keep scripts enabled when packing. Installing the tarball
requires no build step. For a linked checkout, run `bun run prepack` before
testing with Node and again after changing the engine. Bun development and
typechecking work without this step.
See the [runtime decision](../adr/0010-node-store-lock-node-and-bun-runtimes.md)
for the supported runtime contracts.

## Setup and types

An adapter's native entry point constructs a `MemoryHost` and calls setup:

```ts
import {
  setupMemory,
  type MemoryHost,
  type MemoryRuntime,
} from "opencode-self-improvement/host";

export function attachMemory(
  host: MemoryHost,
  projectDirectory: string,
): Promise<MemoryRuntime> {
  return setupMemory(host, { directory: projectDirectory });
}
```

The supplied host must include the adapter's literal `apiVersion: "0.1.0"`.

`directory` is the project/verification directory, not the memory store. Set
`OPENCODE_MEMORY_DIR` before loading the engine to select the store shared with
other harnesses. Store configuration is process-wide. The setup `options` field
accepts the shared [configuration options](options.md).

The same subpath exports these types:

| Surface | Types |
| --- | --- |
| Setup | `MemoryHost`, `MemorySetupOptions`, `MemoryRuntime` |
| Tools and identity lookup | `MemoryTool`, `MemoryToolEditor`, `MemoryToolHost`, `ToolCallContext`, `SessionDirectories` |
| Lifecycle | `MemoryLifecycleHost`, `LifecycleHandlers`, `LifecycleRegistration`, `ToolEvent`, `ToolResultEvent`, `ContextEvent`, `PromptEvent`, `CompactionEvent`, `ObservedToolResult` |
| Capture | `MemoryCaptureHost`, `CaptureMessage`, `CaptureTranscript`, `CaptureTurnEnd`, `CaptureLifetime`, `SessionModelRef` |
| Observations and capabilities | `SessionIdentity`, `SessionUsage`, `HostCapabilities` |

Setup registers the shared tools and lifecycle handlers through your supplied
ports. Translate the host's real events into those handlers, preserve tool
schemas and arguments, and apply the offered context text to the actual outgoing
request. Report unavailable capabilities honestly. An adapter with manual tools
only is degraded, not a complete memory integration.

On shutdown, stop accepting new host work and await `runtime.dispose()` through
the host's cooperative cleanup mechanism. Repeated disposal shares the same
cleanup promise. Capture owns its request deadline; an adapter must not add a
timer that abandons cleanup. A declared capture lifetime is verified during
setup and a mismatch rejects setup. An adapter choosing to disable capture on
verification failure must do so before calling setup, while retaining its other
ports. See the [host contract](../internals/host-contract.md) for the complete
identity, context, capture, usage and disposal obligations.

## Supporting operations

`/host` also exports the operations used by the maintained adapters:

- `memoryDirectory()` resolves the configured store using the engine's existing
  permissions policy. Adapter-specific settings can live beneath this directory.
- `readMemoryCommand(name)` returns the shipped `repo-init`, `memory-report`, or `review-memories`
  command text. Adapters choose where/how to register it without reaching into
  the engine's package files.
- `verifyCaptureLifetime(lifetime)` checks a host's lifetime declaration against
  its `verify()` probe.
  `reportCaptureDisabled(harness)` records a failed probe without its raw error.
- `reportCaptureSkipped(harness, sessionID, reason)` reports capture losses
  with attribution. Reasons are restricted to `host_shutdown`,
  `capture_unavailable`, `queue_full` and `binding_unavailable`; this is not a
  general-purpose telemetry writer.

In-process adapters run as trusted code with the host process's filesystem
access. The API version check detects contract mismatches; it is not a sandbox.
Ownership and write gates govern engine operations, but cannot prevent an
adapter from bypassing them with direct filesystem access. Only install adapter
code you trust; a store path does not confer an isolated storage capability.

`opencode-self-improvement/status` is the optional, same-machine status API used
by OpenCode's TUI. It exports `readStatus(sessionID?)`, `readBlockedWrites({
directory?, sessionID?, limit? })`, and `memoryStatusPaths()` for watching local
changes. Missing repository ownership in `readBlockedWrites` is global-only,
never an administrative view. `readStatus()` without a session reads the latest
machine-wide snapshot; pass a session ID for an active-session panel. These are
local filesystem operations, not remote server RPC or an authorization boundary.

This entry also exports `StatusPayload`, `BlockedRow`, `Measured`, `StoreCounts`,
`SessionStats`, `CacheHealth` and the presentation helpers `cacheHealth`,
`cacheRate`, `fmtBytes`, `fmtMs`, `ledgerIsYoung`, `attributionLines`, `cacheLines`,
`contextLines`, `evidenceWriteLines` and `windowLines`. The status schema and
formatters share the adapter API's experimental versioning policy. UI rendering,
native command registration and SDK translation remain adapter-owned.

## Verify the package boundary

Run `bun run test:adapter-package` in the engine checkout. It compares the
Node modules and commands packed by npm and Bun, installs the npm tarball
into an independent temporary consumer with TypeScript and Node
declarations, and typechecks the fixed `api-0.1.0` consumer importing only public
subpaths with `NodeNext` resolution and `types: ["node"]`. Its SHA-256 digest
(with LF line endings) detects fixture edits. Fresh Bun and Node processes run
the unchanged consumer: read shipped commands, write a gated memory, recall and
inject it after restart, verify that another project cannot see it, and check
status and idempotent cleanup. The Node process checks both JavaScript export
paths and runs without `tsx`. Both runtimes report the package version at startup.
This initial stage
requires no vendor host SDK, source link or live model.

A separate consumer checks one shared store using the same installed engine.
Bun and Node each write a project memory and a global memory. Each reads the
other's pair through automatic injection and explicit recall in a fresh process.
A different project sees only the two global memories through both channels.

The versioned consumer fixes the expected API version, checks mismatch
rejection, and exercises the status stamp along with its memory/lifecycle
behavior. Keep this fixture unchanged as the engine evolves; add a new fixture
for a new contract rather than rewriting the old consumer to pass. This first
baseline prepares future compatibility checks; it does not demonstrate
compatibility between two independently released versions today.

The same command then copies the production adapter's sources unchanged into
its own package, packs and installs that package beside the engine, installs
its native SDK types, and typechecks the adapter including OpenCode's TUI.
This later SDK check is separate from the Node-only public-entry check.
The engine's bundled adapter directory is removed first, so a private import or
fallback to a bundled adapter cannot make this test pass. No checkout aliases or
linked source trees are available to the consumer.

Finally, the test changes only the installed fixture engine's advertised API
version to `0.2.0`. The extracted adapter must reject it before touching
native host ports or creating a store. The test rebuilds the Node entries
from that same source and verifies rejection in a fresh Node process. This is a
fault-injection check, not a claim that an API `0.2.0` implementation exists.

## Maintained adapters exercise the public API

OpenCode imports the engine only through `/host` and `/status`, including
type-only imports. Its relative imports stay within its own adapter directory.
`test/host/import-boundary.test.ts` enforces this policy for static imports,
exports, type references, require calls and lazy imports. The separately
published adapters ([ocsi-pi](https://github.com/abogartz/ocsi-pi),
[ocsi-oh-my-pi](https://github.com/abogartz/ocsi-oh-my-pi),
[ocsi-dsh](https://github.com/abogartz/ocsi-dsh)) follow the same rule against
the published engine.

- `bun test e2e/load.test.ts` checks native OpenCode loading from source, the
  engine tarball and a separately packed adapter, shipped commands and the TUI
  JSX runtime. The separate adapter also writes, recalls and injects after a
  process restart, and excludes that memory from a different project.
- `bun run test:e2e` exercises OpenCode's host behavior; `bun test ./test/` covers
  the shared runtime and adapters' behavioral conformance.

The extraction test removes the engine's bundled adapter directory, testing the
production sources against the same revision's public boundary. The Pi-family
adapters left this repository for their own release trains on 2026-12-09; the
fixtures do not publish separate adapter packages.
The broader reference/conformance suite remains repository-local, not an
exported test kit. A new adapter still needs native host tests for its own events,
model access and shutdown guarantees; existing adapters do not certify a new
host's behavior.

This remains an experiment to assess readiness for external adapter repositories.
Same-revision extraction tests and a version marker do not establish the full
installation, upgrade and release workflow for independently maintained repos.
