# Writing an adapter for another harness

**A starting point, not a finished guide.** This source revision exposes an
experimental adapter API through `opencode-self-improvement/host` and
`opencode-self-improvement/status`. These entry points ship in the published package.
See the [external adapter API](adapter-api.md) for installation, exact version
checks and compatibility limits. Three adapters are published and maintained
outside this repo — [ocsi-pi](https://github.com/abogartz/ocsi-pi),
[ocsi-oh-my-pi](https://github.com/abogartz/ocsi-oh-my-pi) and
[ocsi-dsh](https://github.com/abogartz/ocsi-dsh) — and they are the worked
examples of everything below. This is not a stable external SDK; each published
adapter repo documents its own release flow.

## What you write, and what you do not

Everything that generalises is already shared: the store, the write gates,
recall and selection, capture policy, receipts, disposal. An adapter supplies
the parts a harness actually differs on — its SDK types and payload decoding,
tool registration, reading the conversation and making the model call for
capture, and any host-native commands.

The adapter implements `MemoryHost`, imported from
`opencode-self-improvement/host`: seven members, two of them optional.

| Member | What you wire up |
| --- | --- |
| `apiVersion` | The adapter's expected contract version, currently the literal `"0.1.0"`. Required; do not copy it from the installed engine. |
| `capabilities` | An honest declaration of what your host can do. Required. |
| `tools` | Register the fourteen shared tool definitions once, pass calls through, hand results back. Required. |
| `lifecycle` | Tell the engine when a session starts, when the prompt is built, when compaction runs, when the host shuts down. Required. |
| `capture` | Hand over the conversation at turn end and make the model call that writes memories. Required. |
| `harness` | A label for statistics. Optional, and never a memory ownership boundary. |
| `installCommands` | Host-native commands, completed before tools are registered. Optional. |

You hand that object to `setupMemory` from the same public entry point, which
returns a runtime exposing the same `capabilities` and a `dispose()` that stops
admission and joins cleanup. Import the tool, lifecycle, capture and capability
types through that entry point too, rather than private `src/` paths.

## Declare what your host cannot do

`HostCapabilities` is the part people get wrong, and the part that matters most.
It is a declaration, so the engine can degrade in the open instead of pretending
to have saved something. Two fields are worth reading twice:

- `shutdown.cooperative` — set `awaited` only if your host really waits for your
  cleanup promise. Returning a promise does not prove the host joins it, and if
  the host gives up on its own schedule, work still in the queue is lost.
- `context.promptDependentCache` — whether changing the system prompt
  invalidates the conversation prefix in front of it. A wrong answer here turns
  into a caching claim that is not real.

Declare less than reality while you are unsure. A memory that never gets written
is a visible failure; a memory the plugin says it saved and did not is worse.
Assert the declaration against the real host in a test rather than describing it
in prose.

## The rule that keeps adapters independent

Adapters must not import each other, and shared code must not import an adapter.
`test/host/import-boundary.test.ts` enforces both directions in the engine repo,
catching type-only imports, re-exports, dynamic imports and `require`. The same
rule governs the published adapter repos: an adapter that shares code with a
sibling cannot be released on its own train. Copy what you need from another
adapter instead — the Pi-family adapters duplicate several small helpers on
purpose.

## Checklist

1. Read `docs/internals/host-contract.md` for the required semantics.
2. Run the programmable host in `test/simulator/host.ts`. It drives the real
   engine with no vendor SDK, so it shows what the engine asks for in seconds.
3. Exercise your host against the engine's public boundary. The engine repo keeps
   a reusable behavioral suite (`test/host/runtime-contract.ts`) driven by the
   reference simulator and the OpenCode binding, but it lives inside the engine's
   test tree and imports engine internals, so an external adapter cannot run it
   as-is. The published adapters each exercise their host with their own native
   tests.
4. The only bundled adapter left is OpenCode. Publish an adapter as its own repo
   consuming the packed engine — follow the package setup in the
   [API guide](adapter-api.md). Keep vendor SDK types and dependencies with the
   adapter; import engine services only through its public entry points.
5. Test shutdown on purpose: start a capture, shut the host down, then read the
   store from a second process. This is where a harness that does not join
   cleanup shows up, and nothing else catches it.
6. Add a CI job that installs the real host and runs your native tests against
   it — each published adapter repo carries one.
7. Name the host version you actually tested in your own repo's README — users
   find adapters there, not in the engine repo.

## Not settled yet

- The external API is experimental and uses exact version matching. A stable
  compatibility promise and an independently tested release/upgrade workflow
  remain unsettled; the current package tests use one engine revision.
- How a host installs an adapter from the published package rather than from a
  checkout, for each harness's own install command.
- What "supported" means for a harness beyond a pin on the one version tested.
