# Premise certificates: the verified-memory tier

A memory row can carry a premise: a claim about the code that was true when
the row was captured. The verified tier re-checks that premise at render time
— the engine runs a script the row names, against the live tree, and the
`[code-checked]` vouch is the script's verdict, not the capture's memory of
it. A row that fails the check renders STALE with the script's own message;
a row whose certificate cannot run renders plain.

Execution is opt-in: a certificate runs only when
OPENCODE_MEMORY_ALLOW_CERT_EXEC is truthy in the plugin process's own
environment. The check rides the shared executor every certificate passes
through, so it covers every render channel, and it is read per call — off by
default, a row carrying a certificate renders plain until the operator grants
it.

## What produces a certificate

Two sources, both engine-side:

- **The capture producer** (issue #681). When capture's numeric-claim check
  reads a row's claim against the tree and the claim AGREES, the engine
  materialises a check script under the store root (`certs/`) and the row
  carries its store-relative reference. The script re-derives the check: the
  declaration site must still carry the same literal at render time. The
  script content is engine-owned — the model never authors it; the symbol,
  the literal and the file are tree-observed facts. A claim outside the
  catalog keeps the row plain: coverage stops at the catalog's edge by design.
- **The owner, out of band.** A script seeded into the store by hand or by
  owner tooling. The write path accepts a reference to it like any other.

The write choke point (`appendMemory`) validates every reference before it
lands: store-relative, confined to the memory root, an existing regular file.
Junk drops the field, never the row. That validation is hygiene, not a vouch —
the store is editable out-of-band, so the render path re-confines every
reference and never trusts that a writer validated. Model-facing tools never
carry the field: a model must not be able to point a row at a certificate.

## What the vouch means

| Certificate outcome | Rendered row |
| --- | --- |
| Clean exit | `[code-checked]` plus the certificate's on-disk path; the block carries the "rely on it, do not re-derive" instruction |
| Non-zero exit | A STALE line quoting the script's own output; the row's code-checked tag is stripped, so a failed row never wears the vouch |
| Missing script, unreadable file, overrun, or the render's aggregate budget spent | The row renders plain — fail open, never fail-shut on delivery |

The same helper serves every model-facing channel — injection, the recall
tool, the contextual pull — so a verified row is vouched for wherever it is
delivered.

## What the engine measures, and what it does not

- **Confinement** is enforced at render: an absolute reference, a `..`
  segment, or a symlink laundering a path outside the store root is refused
  and the row renders plain.
- **Open-time integrity** (issue #681 R7): the certificate's bytes are read
  through a pinned no-follow descriptor of the file the confinement check
  validated, and the copy that executes is frozen at that point. A store
  writer racing the check cannot substitute the file the certificate runs —
  check-time and open-time see the same bytes.
- **The cost gate does not assume the child's cooperation** (R8): the
  ceiling kills with SIGKILL, which a trapping script cannot survive. A
  certificate that ignores SIGTERM died at the gate in the measured repro
  (8018ms block before the fix; ~5s after). The child's output is
  redirected to a file, not a pipe: the render waits for the certificate's
  exit and for nothing else, so a process the certificate backgrounds — or
  an orphan of a killed script — may outlive the render and cannot hold it.
  The pipe shape this replaced did exactly that: measured, a
  `sleep 6 & exit 0` certificate cost the render 5004-5006ms and its vouch,
  because the spawn waited for stdio close. The gate still prices a direct
  child that overruns: it costs the full gate and the row renders plain.
- **The render's cost is bounded** (R3): the per-script gate (5s) is not the
  render's budget. One render spends at most an aggregate ceiling (10s) across
  the fan-out; rows whose turn comes after it render plain. Within a render,
  each distinct certificate content runs once, however many rows name it.
  Verdicts are re-derived on every render: a lifetime cache would vouch a
  premise the tree has since drifted — the one thing a certificate exists to
  catch.
- **The child's environment is minimal**: `PATH` and `REPO_DIR`, nothing the
  host injected.
- **Read-only is a convention the script author keeps, not a property the
  engine measures.** The engine confines the path and the environment; nothing
  checks what the script does between those walls. An exit code cannot measure
  read-only.

## The residual, accepted

The declaration-site certificate pins the literal text the capture check
observed. Cosmetic drift — the same value reformatted, the symbol moved to
another file — fails the certificate and renders the row STALE, degrading to
the pre-tier behaviour (the model re-verifies) rather than vouching a premise
the tree no longer carries verbatim. A false STALE costs one re-verify; a
false vouch costs the tier's meaning. The trade goes to the re-verify.

The `[code-checked]` tag has two producers — the capture-time numeric-agrees
verdict and a passing certificate — and a row rendered where no certificate
ran can still wear the capture-time tag. That ambiguity predates the writer;
the certificate shrinks it (the render now re-checks instead of trusting the
capture) without closing it.

Code: `src/recall/verify.ts` (render-time engine), `src/store/files/append.ts`
(the write choke point), `src/capture/checked.ts` (the producer), pinned in
`test/recall/verified-tier.test.ts`.