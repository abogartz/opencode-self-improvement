# Options and environment variables

This reference covers plugin settings, environment variables and how invalid
values are handled. See [Research flags](flags.md) for the switches that
control capture, storage and recall safeguards.

## Plugin options

Set them in the object form of the plugin entry in `opencode.json(c)`:

```json
{
  "plugins": [{ "package": "opencode-self-improvement", "options": { "injectBudget": 1200, "frontierBudget": 3600 } }]
}
```

| Option | Default | What it does |
| --- | --- | --- |
| `injectBudget` | `1200` | Character cap on the injected relevance block and each contextual pull; trimmed at whole-memory boundaries. Env fallback: `OPENCODE_MEMORY_INJECT_BUDGET`. |
| `frontierBudget` | `3 × injectBudget` | Character cap on the session-start open-threads block. A thread longer than the budget is not injected and is reported as omitted. Env fallback: `OPENCODE_MEMORY_FRONTIER_BUDGET`. |
| `contradictionSurface` | `true` | Experimental: compare every constant claim a stored memory declares (`ref`/`claim`/`klass`) against bounded source reads and render a class-specific CONFLICT verdict — on every channel that renders stored rows: injection, `memory_recall`, and the contextual pull. Set `false` to skip code checks on all of them and retain plain guidance. See [docs/internals/contradiction-authority.md](../internals/contradiction-authority.md). |
| `notifyBlocked` | `true` | Terminal (TUI) only: toast when a write gate blocks a write. Blocks are always in `memory_evidence` either way. |
| `autoCapture` | `true` | Master switch for auto-capture. On, so a plain install mines turn ends and compactions. Set `false` for no capture model call at all. |
| `captureModel` | inherits | `"provider/id"` model used for auto-capture. Unset means the model the session is using, else the host default. If the inherited model refuses the call — quota exhausted, auth failure, or model unavailable — capture records the refusal under its own reason, stops attempting for that session, and `memory_status` says so in plain words; attempts resume when the session switches to a different model. A rate limit instead retries after a backoff window and never suspends. Nothing ever replaces an explicitly configured model: an explicit value that is not `provider/id` disables capture with a startup warning rather than substituting a model. See `generateOverrides` for locking the capture call's sampling on the unset route. |
| `generateOverrides` | unset | Lock `options.temperature` (finite number) and/or `options.reasoning_effort` (string) on session generation requests. These are top-level Chat Completions fields. Other keys are ignored. A malformed lock or one with no usable fields warns once and stays off. See [per-model capture sampling](#per-model-capture-sampling) for scope and context costs. |
| `captureOptions` | unset | Raw sampling settings keyed by exact `provider/id`. See [per-model capture sampling](#per-model-capture-sampling) for precedence, provider paths and when this sends session history. |
| `captureRequestTimeoutMs` | `60000` | Positive integer deadline for a capture request, including host reads and generation. Aborts the provider request on expiry; independent of disposal. Local writes are awaited after an answer. Finite host grants may refuse requests that do not fit. |
| `captureMax` | `3` | Maximum candidates proposed per capture pass. |
| `captureOnCompact` | `true` | When auto-capture is armed, also mine the transcript at compaction, before the summarizer replaces it. Its 5-minute cooldown is separate from the turn-end one, so the two triggers' hit-rates stay measurable. Setting it while `autoCapture` is `false` does nothing and reports `switch_mismatch` on the `plugin_load` line. |
| `captureGuidedRules` | `false` | POC: deterministic guided-candidate pre-pass. The user's own lines decide which stated values or rules are guided (numbers, rates, currency, explicit rule assertions) and attach the verbatim quote; the capture model may phrase such a row but cannot clear the flag or the quote, and a guided quote the user never wrote is refused at the write boundary instead of silently stripped. Fires alongside the model pass only — no extra model calls. |
| `captureOnSignal` | `false` | Skip a capture whose turn produced nothing durable, so a turn with nothing to record costs no capture pass. |
| `captureDelta` | `false` | Mine only the turns since the last capture instead of re-reading the whole session every time. |
| `captureEveryNTurns` | `5` | Fire a capture pass every N usage receipts that are new to the session's accounting, per session. On by default at 5 — the cadence the knob was benchmarked at, in issue #666 — so auto-capture is observable mid-run instead of only at turn end and compaction. What one receipt counts as is adapter-dependent: opencode counts finalized assistant messages and session-total updates; pi and oh-my-pi count reports whose cumulative session total has grown. Cadence 5 is therefore not five turns on any adapter, and the benchmark numbers do not transfer across adapters. `0` is the off switch, and it works wherever the option is read: the opencode plugin options and the pi and oh-my-pi configuration files alike. A value that is neither 0 nor a positive integer — a boolean, a word, a fraction, a negative number — turns the trigger off with a startup warning rather than guessing a value; in the pi and oh-my-pi configuration file the same value throws at startup. When idle and cadence overlap for one session in a process, the second pass shares half its request timeout between waiting for the first pass and waiting for a seat. It checks the current transcript after the first pass finishes. With the same model and capture settings, a successfully handled, unchanged window costs no second model call. Compaction keeps its separate trigger. The cadence pass has no time cooldown: the counter is the cadence, and a tick that arrives while a pass is in flight does not count. The counter, the freshness memory, and the in-flight flag are process-wide state shared by every registration in the process, so a host that registers the plugin more than once does not multiply passes: one turn boundary pays for one pass. `autoCapture: false` remains the master switch. |
| `captureSeatLimit` | `1` | How many capture passes can run at once per store root. All processes, sessions and models using that root share one gate database. Two different store roots on the same machine have independent limits. `1` (the default) serializes concurrent passes, so stacked sessions queue behind each other instead of stacking calls on the provider. Set `0` for unlimited concurrency. A pass waits up to half of `captureRequestTimeoutMs` for a slot. If the wait expires, the cursor stays put. Turn-end and compaction cooldowns remain in effect. Cadence passes have no time cooldown. A retry depends on another eligible trigger. A claim left by a process that died mid-call expires after the request timeout plus a margin, so a crash never wedges the seat. If the gate fails, the pass proceeds without the limit. The host console reports `seat gate failed open` and the database error, even when the evidence log is unwritable. When writable, the log also records `auto_capture_gate_failed` with `reason=gate_unavailable`. A value that is not a non-negative integer — a boolean, a word, a fraction, a negative number — turns the gate off (unlimited) with a startup warning rather than guessing a value. |
| `pullOutputChars` | `512` | How many characters of a tool's own **output** join the contextual pull's query, after its arguments. `0` searches the arguments only. This is how a fact keyed to something the model only just discovered — an error string, a symbol in a file body — can reach a seat that never calls `memory_recall`. A value that is not a non-negative number falls back to `512` and says so on the console. See the measurement below. |
| `pullTools` | `["grep", "glob", "read"]` | Which tool results may carry a pull at all. `[]` — an empty list, typed on purpose — turns the channel off: no tool result carries a pull. A value that is not a list, or a list holding no tool name, is read as a typo and falls back to the default rather than to no pull, with a console warning either way. |

### Checking automatic capture

Automatic capture can make an extra model call. Set `autoCapture` to
`false` to disable it. Run `memory_status` to check the last reported
selection policy, compaction switch, turn cadence and request timeout.
The `plugin_load` event lists the eligible triggers once at setup.
If the latest setups share a timestamp, `setup_seq` orders them only
within the same `setup_instance`. When the order is unclear across
instances or older logs, status reports `unknown` and omits the settings.

Each `auto_capture_start` records the `model` selected by the engine and
its `model_source` (`explicit`, `session` or `host_default`). When the
adapter resolves a model without declaring its source, the event says
`host_resolved`. On OpenCode, a sampling lock can use `session.generate`,
which takes the live session model. The selection record cannot confirm
which model that session ultimately ran.

The host default is selected before the request when no session model
was recorded (`default_reason=no_recorded_session_model`). A failed request does
not cause a switch to another model. If no model resolves, capture skips
the call and records `auto_capture_refused` with `reason=no_model`.

### Per-model capture sampling

Set `captureOptions` alongside `generateOverrides` in the plugin options.

```json
{
  "captureOptions": {
    "google/gemini-2.5-flash": {
      "generationConfig.thinkingConfig.thinkingBudget": 0
    },
    "router/vendor/model": { "top_p": 0.8, "temperature": 0.4 }
  },
  "generateOverrides": { "options": { "temperature": 0 } }
}
```

OpenCode implements this option. Standalone adapters can adopt the same
contract. Look up the exact resolved `provider/id` on each capture pass.
The first slash separates the provider from the model ID. Values are raw
provider settings, separate from the host-neutral temperature and thinking
options. The adapter applies what its host can express. **Merge order**
is the provider request, then the matching entry, then the fields locked by
`generateOverrides.options`. In the example the router gets `top_p: 0.8`
and `temperature: 0`. A Gemini token budget is a separate field from
`reasoning_effort`. Set the budget explicitly for a model that supports it.

OpenCode writes plain keys at the top level. For Gemini, use
`generationConfig.<field>` or `generationConfig.thinkingConfig.<field>`.
Only the named leaves change, preserving siblings such as `includeThoughts`.
The temperature lock writes `generationConfig.temperature` even when the
entry sets only a budget. Gemini receives neither top-level lock field.
A thinking level already selected by the provider takes priority over a
token budget. On Responses and OpenRouter requests with nested reasoning,
the effort lock updates the nested control.
Use sampling fields only. Unsupported dotted paths and attempts to replace
request structure such as messages, tools or the model are ignored.
Malformed entries produce one startup warning. The provider validates values.
If HTTP hook registration fails, OpenCode warns and disables the per-model settings.
AWS-signed requests keep their original body because the signature already
covers it. The hook warns once and skips both rewrites. The signature is
visible only after route selection, so these calls can still carry session context.

With `captureModel` unset, a nonempty match **or** a valid global lock
opts capture into `session.generate`. This sends the session system prompt,
history and tool definitions along with the extraction prompt. Otherwise
capture sends only the bounded extraction prompt through `generate.text`.
An explicit `captureModel` always uses that bounded route and bypasses both
overrides.
Without a global lock, if the session reports a different model before
generation, capture keeps the original resolved model on the bounded route.

OpenCode's HTTP hook sees the request kind and model, but cannot identify
the calling plugin. The global lock applies to all session generation calls.
The per-model settings apply to matching generation calls, including other
plugins' calls. Primary turns, titles and compaction keep their own settings.

### What the contextual pull searches, and what it costs

The pull is the one delivery channel that needs no cooperation from the model: it
appends a short block to a tool result the seat is about to read anyway. That makes
it the right channel for a model that never calls the plugin's tools, and the wrong
place to be careless — a wrong pull is paid for by every later turn, and unlike the
injected block it does not ride the prompt cache.

`bench/runners/pull-precision.ts` measures the scope on the committed recall dataset
(355 tool calls per store, stores of 52/200/800, plus random and store-order negative
controls). At store 200, `R@1`/`R@3` are split by whether the gold row was reachable
from the tool's arguments, and `noise%` is the share of no-gold calls that pulled
anything at all:

| Scope | R@1 args | R@3 args | R@1 output-only | noise% on ordinary traffic | bytes/call |
| --- | ---: | ---: | ---: | ---: | ---: |
| arguments only | 98.6 | 100 | 0 | 65 | 122 |
| arguments + output, no merge | 92.9 | 94.3 | 18.8 | 0 | 216 |
| **shipped: arguments + output, argument matches take the slots first** | 98.6 | 100 | 18.8 | 65 | 252 |
| the same, with `shell` in scope | 98.6 | 100 | 37.6 | 100 | 389 |

Two things that doc comment would hide. The merge is load-bearing: a combined query is
longer, and a longer query raises the two-concept threshold, so searching
`table_manager.save grep results` on its own drops the row the model's own words matched
exactly. And `shell` doubles the reach while bolting a block onto every plain command —
it is excluded by measurement, not taste. Both arms stay in the bench so the next reader
has the numbers rather than a prohibition.

*First*, and not *last*, is the whole difference in the merge. Three rows is everything a
pull delivers, so merging the arguments-only search behind the combined one recovers a row
only when the output matches nothing: a grep for `table_manager.save` whose output names
three other memories leaves the exact match past the cap. The shipped scope's own bench
cannot see that — both orders score byte-identical at stores 200 and 800, because no
fixture call pairs a precise argument with three output-matching rows — so the case is
pinned by `test/inject/pull-scope.test.ts`. The `shell` row above is where the ordering
does show: taking slots first costs that arm 7.7 points of output-only R@1 (45.3 → 37.6),
because there the arguments usually fill all three slots. The trade is stated in
`src/inject/pull.ts`: intent outranks output, and the price is reach on the calls where
the arguments already match three rows.

Read the no-merge row's `noise% 0` carefully: it is not precision, it is silence. On
every arg-visible call it misses, it pulls nothing at all (the bench's `miss-abstain%`
column reads 100 for that arm), so it spends 5.7 points of recall the model was already
getting to buy reach it could have had for free.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `OPENCODE_MEMORY_DIR` | Absolute path to a dedicated store on local disk. Unset or empty uses `~/.config/opencode/memory`. When setting the variable, expand `~` to your home directory first. |
| `OPENCODE_MEMORY_ALLOW_OUTSIDE_PATHS` | Operator-only. When truthy, `memory_export`/`memory_import` accept paths anywhere on disk instead of confining themselves to the store. Off by default. It is read from the plugin process's own environment, so a model cannot grant it to itself through a tool argument. See [docs/internals/import-quarantine.md](../internals/import-quarantine.md). |
| `OPENCODE_MEMORY_ALLOW_CERT_EXEC` | Operator-only. When truthy, a memory row's `verify` field runs its premise-certificate script at render time (recall, injection, contextual pull). Off by default: rows carrying a certificate render plain and no store script executes. It is read from the plugin process's own environment, so a model cannot grant it to itself, and re-read on every call, so a flip takes effect immediately. The script runs under the host's `sh`, so `sh` must be on the plugin process's `PATH` — on Windows, Git for Windows provides it; with no shell to spawn, the run fails open and a certificate-carrying row renders plain even with the flag set. See [Security](../../SECURITY.md). |
| `OPENCODE_MEMORY_INJECT_BUDGET` | Fallback for `injectBudget`. |
| `OPENCODE_MEMORY_FRONTIER_BUDGET` | Fallback for `frontierBudget`. |
| `OPENCODE_MEMORY_AMBIGUOUS` | Companion to `OPENCODE_MEMORY_DEDUP`: when a near-duplicate pair turns out to name two different things that both hold, keep both rows instead of collapsing them to the newest. On by default; `0`, `off` or `false` restores the collapse. Applies only while the dedup pass is on. The pass itself is in [Research flags](flags.md); the measurement behind it is [ADR 0002](../adr/0002-window-dedup.md). |
| `OPENCODE_COMMANDS_DIR` | Overrides the [slash command directory](install.md#slash-command-files). Defaults to `$XDG_CONFIG_HOME/opencode/commands` for an absolute XDG path, otherwise `~/.config/opencode/commands`. |
| `OPENCODE_VIEWER_HOST` | Interface the editor binds to (default `127.0.0.1`). A non-loopback bind requires token authentication. Traffic is still plain HTTP; use only on a network you control. See [Browser editor](surfaces.md#browser-editor) for login and API authentication. |
| `OPENCODE_VIEWER_PORT` | Admin editor port (default `8787`). |
| `OPENCODE_VIEWER_ALLOWED_HOSTS` | Comma-separated hosts beyond loopback. Any non-loopback hostname also requires token authentication, even when the bind address is loopback. See [Browser editor](surfaces.md#browser-editor). |

See [Research flags](flags.md) for additional environment variables, including `OPENCODE_MEMORY_FIX_CLAIM`.
