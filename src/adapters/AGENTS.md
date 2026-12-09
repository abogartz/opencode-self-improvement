# Adapter implementation boundaries

These instructions apply to the harness adapter in this directory — OpenCode.
The Pi-family adapters were extracted to their own repos on 2026-12-09
(ocsi-pi, ocsi-oh-my-pi) and follow the same contract from outside. Treat the
adapter as an independently extractable implementation of the host contract.

- Do not share implementation code between adapters. Each adapter owns its
  helpers inside `src/adapters/<harness>/`.
- Do not import or re-export another adapter's code or types, directly or through
  package entry points, aliases, dynamic imports or intermediate modules.
- Do not create common adapter-helper directories or modules, such as
  `pi-family/`, or move adapter-specific logic into the core to bypass this rule.
- Duplicate equivalent adapter helpers deliberately. DRY does not take precedence
  over adapter independence. Fix affected copies independently when a bug applies
  to more than one harness, and verify each affected adapter.
- Adapters may consume the shared host contract and memory engine. Memory policy,
  store ownership, selection and write gates belong in that engine; do not copy
  them into adapters. The shared engine must not depend on adapter implementations.
- Import the engine only through `opencode-self-improvement/host` or
  `opencode-self-improvement/status`, including type-only dependencies. Relative
  imports stay inside the owning adapter. Private paths, aliases and other
  adapters' package entry points are not extraction shortcuts.
- Reuse the common behavioral conformance tests. Adapter-specific tests and native
  integration checks must exercise each adapter's own implementation.

Check `test/host/import-boundary.test.ts` when changing dependencies. Its static
checks enforce part of this policy; an import that escapes detection is still
prohibited. Keep the same obligations for OpenCode and additional harnesses.

The experimental public API has its own contract version. Each adapter owns a
literal expected version and declares it on `MemoryHost`; never copy the
installed engine's version constant into that declaration. Check the version
before native registration or engine services that precede shared setup. Test
extracted adapters against the packed engine and retain versioned consumer
fixtures; do not infer portability from in-repository imports or promise
compatibility across untested engine versions.
