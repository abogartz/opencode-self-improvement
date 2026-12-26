// report — split from src/status.ts. Declaration bodies are unchanged.
import { join } from "node:path";
import { cacheRate, estTok, fmtBytes, fmtCount, fmtMs } from "./format.ts";
import {
  type CaptureHealth,
  captureLag,
  ledgerIsYoung,
  rowsPerDay,
} from "./metrics.ts";
import {
  type BlockedRow,
  type StatusPayload,
  type StoreCounts,
  emptyStats,
} from "./payload.ts";
import type { DroppedEvidenceWrites } from "../telemetry/record.ts";
import type { CaptureDropReason } from "../host/capture.ts";
import {
  CAPTURE_REFUSAL_REASONS,
  type CaptureRefusalReason,
} from "../capture/refusal.ts";
import { EVICT_MIN_RIDES } from "./store-summary.ts";
import { harnessActivityLines, type HarnessActivity } from "./harness-stats.ts";

function ago(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "now";
  const m = Math.floor(ms / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

export function contextLines(p: StatusPayload): string[] {
  const st = p.stats ?? emptyStats();
  const pct = p.budget > 0 ? Math.round((p.blockChars / p.budget) * 100) : 0;
  return [
    `  injected now   ${p.blockChars}c ≈ ${estTok(p.blockChars)} tok · ${pct}% of ${p.budget}c budget`,
    // The budget caps the RELEVANCE BLOCK; the standing digest and the frontier
    // ride the system prompt too. Quoting only the budgeted slice would
    // understate what the request actually carries.
    ...(p.sectionChars === undefined
      ? []
      : [
          `  memory section ${p.sectionChars}c ≈ ${estTok(p.sectionChars)} tok riding the prompt` +
            ` (digest + frontier + the ${p.blockChars}c block above)`,
        ]),
    `  this epoch     ${p.reason} epoch since ${p.at} (${ago(p.at)}) · rode ${st.epochRequests} request(s)`,
    `  session        ${st.requests} request(s) · ${fmtCount(st.cumChars)}c ≈ ${fmtCount(estTok(st.cumChars))} tok rode · abstained ${st.abstained}`,
  ];
}

export function cacheLines(p: StatusPayload): string[] {
  const st = p.stats ?? emptyStats();
  const inv =
    st.invalidations === 0
      ? [
          "  epochs whose bytes moved  0 — memory-section bytes have not moved this session",
        ]
      : [
          `  epochs whose bytes moved  ${st.invalidations} this session · last ${
            st.lastInvalidation
              ? `${st.lastInvalidation.at.slice(11, 19)} (${st.lastInvalidation.reason})`
              : "-"
          }`,
          "                 counts memory-section byte changes, not provider cache misses",
        ];
  const store =
    st.storeMoves === undefined
      ? []
      : [
          `  byte moves with a changed store fingerprint    ${st.storeMoves} this session`,
        ];
  const rate = cacheRate(p.measured);
  const receipts = rate
    ? [
        `  receipts       ${fmtCount(rate.read)}/${fmtCount(rate.prompt)} prompt tok served from cache (${rate.pct}%)`,
        rate.pct >= 90
          ? "                 — observed session-wide cache reuse; memory-only cost is not measured"
          : "                 — lower observed reuse; this receipt does not identify the cause",
      ]
    : [
        "  receipts       provider reports no cache usage yet — byte history only:",
        `                 the block rode ${st.epochRequests} request(s) with ${st.invalidations} byte-moving epochs`,
      ];
  return [
    ...inv,
    ...store,
    ...receipts,
    `  recomputes     ${p.recomputes} block builds since server start (all sessions)`,
  ];
}

/**
 * CONTEXT WINDOW — the "is memory bloating my context?" answer, built ONLY from
 * numbers we trust: the exact injected block (we wrote those bytes), the
 * provider's own cache receipts, and the memory byte-change count. No estimated
 * decomposition of the system prompt or history (we cannot measure those); the
 * one honest share we can state is memory as a slice of what was actually sent.
 */
export function windowLines(p: StatusPayload): string[] {
  const memTok = estTok(p.blockChars);
  const pct = p.budget > 0 ? Math.round((p.blockChars / p.budget) * 100) : 0;
  const out: string[] = [
    `  memory slice   ${p.blockChars}c ≈ ${memTok} tok · ${pct}% of the ${p.budget}c inject budget (hard-capped by design)`,
  ];
  const m = p.measured;
  const used = m ? (m.input || 0) + (m.read || 0) + (m.write || 0) : 0;
  if (used > 0) {
    const share = Math.round((memTok / used) * 1000) / 10;
    const rate = cacheRate(m);
    out.push(
      `  of what you sent  ≈ ${fmtCount(used)} prompt tok · memory is ${share}% of it`,
    );
    out.push(
      rate
        ? `  cache served     ${rate.pct}% of that prompt from cache — provider-reported share, not a memory-only cost estimate`
        : "  cache served     provider has not reported a split yet",
    );
  } else {
    out.push(
      "  of what you sent  not measured yet — receipts appear after the first assistant turn",
    );
  }
  // the completion side. Everything above counts the prompt only, and
  // `input` is the UNCACHED remainder, so neither was ever "what the session
  // cost" — the tokens the model produced were not reported at all. Rendered
  // only when the host reports them: an absent number stays absent rather than
  // showing 0, which reads as "generated nothing".
  const gen = m ? (m.output ?? 0) + (m.reasoning ?? 0) : 0;
  if (gen > 0) {
    out.push(
      m?.reasoning === undefined
        ? `  what it produced  ${fmtCount(gen)} completion tok — reasoning split not reported (host-reported, session-wide)`
        : `  what it produced  ${fmtCount(gen)} completion tok — ${fmtCount(m?.output ?? 0)} answer + ${fmtCount(m?.reasoning ?? 0)} reasoning (provider-reported, session-wide)`,
    );
  }
  const moved = p.stats?.invalidations ?? 0;
  out.push(
    `  epochs whose bytes moved  ${moved} this session${moved ? "" : " — memory-section bytes have not moved"}`,
  );
  return out;
}

/**
 * MEMORY ATTRIBUTION — which answers came from memory instead of re-reading
 * files. Every line is labeled [measured] (an observed tool-call fact) or
 * [inferred] (a coverage statement). Misses are shown alongside saves so the
 * panel reads as an audit, not marketing.
 */
export function attributionLines(p: StatusPayload): string[] {
  const a = p.attribution;
  if (!a) return ["  not computed — no memory was injected this session"];
  if (a.pathsCited === 0 && a.commandsMatched === 0 && a.readsTotal === 0) {
    return [
      "  the injected memory cited no file paths or commands yet — nothing to attribute",
    ];
  }
  return [
    `  Tier A · commands   ${a.commandSaves} lookup(s) avoided [measured] · ran a remembered command with no prior file lookup`,
    `  Tier B · coverage   cited ${a.pathsCited} · re-read ${a.pathsReRead} [measured] · not opened ${a.pathsSkipped} [inferred]`,
    `  new work            ${a.readsNotCovered}/${a.readsTotal} file lookups had no memory coverage [measured]`,
  ];
}

/**
 * One rendering per capture-loss code, keyed by the shared
 * `CaptureDropReason` union so a new code without a line is a type error —
 * the enumeration test repeats the check at runtime. Keying by event as well
 * as code is load-bearing: `host_shutdown` also means a cancelled request on
 * `auto_capture_finish`, and that receipt is rendered from `lastTerminal`,
 * never from this map.
 */
const CAPTURE_DROP_LINES: Record<CaptureDropReason, string> = {
  host_shutdown:
    "host_shutdown — host shutdown dropped queued turns before a pass began",
  capture_unavailable:
    "capture_unavailable — no turn-end listener was attached yet, so a delivered turn was dropped before a pass began",
  queue_full:
    "queue_full — the capture queue was full, so a delivered turn was dropped before a pass began",
  binding_unavailable:
    "binding_unavailable — the turn's capture model could not be resolved, so the turn ran without capture",
};

/**
 * One rendering per provider-refusal reason, keyed by the shared
 * `CaptureRefusalReason` union so a new code without a line is a type error —
 * the enumeration test repeats the check at runtime. The permanent classes
 * name the suspension in the user's words — this replaces the "on, last
 * outcome capture_threw" line that read healthy for a capture whose model
 * refuses every call — and the transient class names the retry.
 */
const CAPTURE_REFUSAL_LINES: Record<CaptureRefusalReason, string> = {
  quota_exhausted:
    "quota_exhausted — capture is off for this session because the provider refused the call: the model's quota is exhausted; attempts stop until the session's model changes",
  auth_failed:
    "auth_failed — capture is off for this session because the provider refused the call: the provider would not accept the credentials; attempts stop until the session's model changes",
  model_unavailable:
    "model_unavailable — capture is off for this session because the provider refused the call: the model is not available; attempts stop until the session's model changes",
  rate_limited:
    "rate_limited — the provider rate-limited the capture call; capture backs off for a window and retries rather than suspending for the session",
};

/**
 * AUTO-CAPTURE line: the chat-facing answer to "is capture off,
 * misconfigured, armed-but-inert, or alive?" — the states the evidence file
 * distinguishes, surfaced so a user never has to read a logfmt file to learn
 * the pipeline never ran. `unknown` distinguishes "no heartbeat in the
 * evidence files" from a heartbeat naming a state this build cannot
 * recognize — old and new copies share evidence files.
 *
 * The host-queue loss line is appended ONCE, after the ladder, never inside a
 * case body: it answers "what was lost", a different fact from the ladder's
 * "why nothing ran", and the two can come from different sessions or plugin
 * versions sharing one 30-day window. An append tucked into one branch hides
 * the loss wherever the ladder lands instead — the `off` heartbeat of the
 * newest session does not erase a queue the older one saturated.
 */
export function captureLines(c: CaptureHealth): string[] {
  const lost = c.lastDropped
    ? [
        `  auto-capture: ${CAPTURE_DROP_LINES[c.lastDropped.reason]}; last lost ${ago(c.lastDropped.at)}`,
      ]
    : [];
  const lines = [...captureStateLines(c), ...lost];
  if (c.state === "on") {
    if (c.lastNoModel)
      lines.push(
        "  Capture skipped because there was no model available. Set captureModel to provider/id or choose a session model.",
      );
    if (c.settings) {
      const { policy, timeoutMs, every, onCompact, triggers } = c.settings;
      const selection = {
        explicit: "Using the configured captureModel.",
        session_only:
          "With captureModel unset, capture uses the session model.",
        session_then_host_lookup:
          "With captureModel unset, capture uses the session model or asks the host to resolve one.",
        session_then_host_default:
          "With captureModel unset, capture uses the session model or, if none is recorded, the host default.",
      }[policy];
      lines.push(
        `  Automatic capture can make an extra model call. ${selection}`,
        `  Eligible triggers (${triggers}) · autoCapture=true · captureOnCompact=${onCompact} · captureEveryNTurns=${every} · captureRequestTimeoutMs=${timeoutMs}`,
      );
    }
  }
  return lines;
}

/** The evidence ladder alone, without the host-queue loss line. */
function captureStateLines(c: CaptureHealth): string[] {
  switch (c.state) {
    case "off":
      return ["  auto-capture: off (autoCapture: false)"];
    case "unverified_host_lifetime":
      return [
        "  auto-capture: unverified_host_lifetime — the plugin disabled capture because the host shutdown contract could not be verified; this is not your autoCapture setting, and tools, recall and injection remain available",
      ];
    case "invalid_model":
      return [
        '  auto-capture: invalid_model — captureModel is malformed, so auto-capture is disabled; expected "provider/id"',
      ];
    case "no_capabilities":
      return [
        "  auto-capture: no_capabilities — the host lacks turn-end events, model generation, or transcript access, so auto-capture is disabled",
      ];
    case "switch_mismatch":
      return [
        "  auto-capture: switch_mismatch — captureOnCompact is on but autoCapture is false; nothing fires",
      ];
    case "on": {
      // A cut is never erased by a later benign receipt: all alive
      // renderings carry the window's cut count, the loss before the cap
      // note (severity before recency, as in the ranking below); the inert
      // branch names the same loss in its own sentence instead.
      const cutClause =
        (c.cutPasses ?? 0) > 0
          ? ` — ${c.cutPasses} cut pass${c.cutPasses === 1 ? "" : "es"} in the window (started, no completion)`
          : "";
      // A classified provider refusal names its condition instead of the
      // generic outcome line: the newest terminal is what the user reads, so
      // a suspended capture must not render "on, last outcome capture_threw".
      // The recency guard is the generic line's: a start newer than the
      // refusal — a pass already running, e.g. for a resumed model — outranks
      // it.
      if (
        c.lastTerminal &&
        (!c.lastStarted || c.lastTerminal.at >= c.lastStarted) &&
        (CAPTURE_REFUSAL_REASONS as readonly string[]).includes(
          c.lastTerminal.reason,
        )
      )
        return [
          `  auto-capture: ${
            CAPTURE_REFUSAL_LINES[c.lastTerminal.reason as CaptureRefusalReason]
          }${cutClause}`,
        ];
      if (
        c.lastTerminal &&
        (!c.lastStarted || c.lastTerminal.at >= c.lastStarted)
      )
        return [
          `  auto-capture: on, last outcome ${c.lastTerminal.reason}, ${c.rows} rows, ${c.blocked} refused` +
            cutClause,
        ];
      // Inert means NO execution evidence at all: no candidate line and no
      // `capture_lag` completion receipt. A successful capture whose model
      // returned `[]` writes only the receipt, and is alive, not inert
      // ( F1).
      if (!c.lastExecuted && c.rows === 0 && c.blocked === 0) {
        // No completion, no promoted row, no refusal in the window. Rank the
        // remaining signals by SEVERITY, never by recency: a later benign line
        // from another instance must not overwrite an earlier loss. These can
        // coexist in one 30-day window (different sessions and instances), so
        // precedence is fixed:
        //   1. a pass reached adapter preparation but recorded no capture outcome (lastStarted)
        //      — the strongest evidence of an interrupted pass;
        //   2. a delivered event was skipped by nothing yet produced no pass
        //      (arrivedWithoutStart) — the arrival receipt makes this an
        //      observed loss too, cut between arrival and start;
        //   3. an armed instance disposed with no turn-end event observed
        //      (lastMissed) — a predictive absence, weaker than an observed
        //      loss;
        //   4. nothing ran at all.
        // A completion anywhere in the window (a `capture_lag` receipt, a
        // promoted row, a refusal) keeps the line alive above, and all
        // alive renderings carry the window's `cutPasses` count there — a
        // later success no longer masks an earlier cut. This branch runs
        // only when the window holds no completion at all, so it names the
        // loss in its own sentence and the count must not repeat it here.
        if (c.lastStarted)
          return [
            "  auto-capture: ARMED — a pass reached adapter preparation but recorded no capture outcome.",
          ];
        if (c.arrivedWithoutStart)
          return [
            "  auto-capture: ARMED BUT NEVER STARTED — a turn-end event reached the plugin and nothing skipped it; no pass began, so the turn was lost between arrival and start.",
          ];
        if (c.lastMissed)
          return [
            "  auto-capture: ARMED BUT NEVER FIRED — no turn-end event was observed before disposal; this state has not been seen on a released host (an idle restart also produces it).",
          ];
        return [
          "  auto-capture: ARMED BUT NEVER FIRED — capture is on, no capture pass or completion evidence in the last 30d",
        ];
      }
      const fired = c.lastFired ?? c.lastExecuted;
      return [
        `  auto-capture: on, last fired ${fired ? ago(fired) : "now"}, ${c.rows} rows, ${c.blocked} refused` +
          cutClause +
          ((c.cappedPasses ?? 0) > 0
            ? ` — corpus truncated on ${c.cappedPasses}/${c.passes} scan passes; scan restatements are a floor and rows an upper bound over a partial corpus`
            : ""),
      ];
    }
    default:
      if (c.ambiguousSetup)
        return [
          "  auto-capture: unknown — multiple setups share the same timestamp and cannot be ordered",
        ];
      // A heartbeat whose capture value this build does not recognize lands
      // here too (an old copy reading a newer plugin's state, or the
      // reverse). Only a window with no heartbeat that NAMED a state — absent
      // evidence, or a `plugin_load` line whose `capture` value is empty — may
      // claim the plugin never loaded.
      return [
        c.heartbeatSeen
          ? "  auto-capture: unknown — the newest plugin_load heartbeat names a capture state this build cannot recognize (another plugin version wrote it)"
          : "  auto-capture: unknown — no plugin_load heartbeat in the evidence files (plugin never loaded here?)",
      ];
  }
}

/**
 * Render the live process counter or the copy saved in the status snapshot.
 */
export function evidenceWriteLines(
  evidence?: DroppedEvidenceWrites | null,
  source: "process" | "snapshot" = "process",
): string[] {
  if (
    !evidence ||
    !Number.isSafeInteger(evidence.dropped) ||
    evidence.dropped <= 0 ||
    typeof evidence.lastEvent !== "string" ||
    typeof evidence.lastError !== "string"
  )
    return [];
  const scope =
    source === "snapshot" ? "as of last status update" : "by this process";
  const line = `  evidence writes dropped: ${evidence.dropped} ${scope} (last ${evidence.lastEvent}: ${evidence.lastError.slice(0, 160)})`;
  if (source === "snapshot") return [line];
  return [
    line,
    // The health lines above are read back out of the log that is losing
    // writes, so they under-report what ran. Without this the reader weighs a
    // missing line as evidence that the pass never happened.
    "                 capture kept running; the auto-capture lines above read from that same log and under-count it",
  ];
}

/**
 * Plain-text rendering shared by the memory_status tool (and any other chat
 * client). Adds cross-harness activity to the terminal panel's session sections.
 */
export function renderMemoryReport(input: {
  harnessActivity?: HarnessActivity;
  captureHarness?: string;
  status: StatusPayload | null;
  store: StoreCounts;
  blocked: BlockedRow[];
  quarantined?: { ts: string; patterns: string[] }[];
  capture?: CaptureHealth;
  /**
   * Evidence writes this process lost for this store. The only report an
   * unwritable log can produce is one that never touches the log, so it arrives
   * from process memory rather than from the lines above it.
   */
  evidence?: DroppedEvidenceWrites | null;
}): string {
  const { status, store, blocked } = input;
  const out: string[] = ["MEMORY STATUS", ""];
  if (input.quarantined?.length) {
    out.push(
      "QUARANTINE",
      `  ${input.quarantined.length} rows withheld from recall and injection; review/release in the memory viewer.`,
    );
    for (const row of input.quarantined.slice(0, 20)) {
      out.push(
        `  ${row.ts}  ${row.patterns.join(", ") || "marked for review"}`,
      );
    }
    out.push("");
  }

  if (!status) {
    out.push(
      "CONTEXT",
      "  no epoch yet — memory has not injected this session (fresh server, or no prompt scored yet)",
    );
  } else {
    out.push("CONTEXT", ...contextLines(status));
    out.push(
      "",
      "CACHE — the receipts on your prompt-cache cost",
      ...cacheLines(status),
    );
    out.push(
      "",
      "CONTEXT WINDOW — is memory bloating your context?",
      ...windowLines(status),
    );
    out.push("", "INJECTED BLOCK (verbatim)");
    if (status.block)
      out.push(...status.block.split("\n").map((l) => `  ${l}`));
    else
      out.push(
        "  abstained — your prompt shares no content vocabulary with any memory, so nothing was injected (by design, no noise).",
      );
    out.push(
      "",
      "MEMORY ATTRIBUTION — answered from memory vs re-reading files",
      ...attributionLines(status),
    );
  }

  out.push("", "RECENT BLOCKED WRITES");
  if (!blocked.length) out.push("  (none today or yesterday)");
  for (const b of blocked) {
    out.push(`  ${b.ts}  session ${b.sid}  ${b.reason}`);
  }
  out.push(
    "  (reasons are logged via memory_evidence; the gate never deletes — it asks for a rephrase)",
  );

  out.push(
    "",
    "STORE",
    `  ${store.active} active · ${store.superseded} superseded · ${store.open} open · ${store.scopes} scopes` +
      (store.malformed
        ? ` · ${store.malformed} malformed (skipped, check ts, type and scope)`
        : "") +
      (store.missingContent
        ? ` · ${store.missingContent} loaded without a content field`
        : ""),
  );
  if (store.neverRetrieved !== undefined) {
    const used = store.active - store.neverRetrieved;
    const share = store.active
      ? Math.round((store.neverRetrieved / store.active) * 100)
      : 0;
    // A ledger younger than the window cannot honestly call anything "never"
    // — it has not been watching long enough. Say what it covers instead of
    // letting day-one readers see 100% dead weight.
    const young = ledgerIsYoung(store.ledgerSince);
    const basis = young
      ? `, ledger only covers since ${store.ledgerSince ? store.ledgerSince.slice(0, 10) : "no lines yet"}`
      : "";
    out.push(
      `  retrieved ${used} rows in the last 30d; never retrieved ${store.neverRetrieved} (${share}%)${basis} — reported, not acted on`,
    );
  }
  if (store.consolidation) {
    const c = store.consolidation;
    out.push(
      `  consolidation  ${c.clusters} cluster${c.clusters === 1 ? "" : "s"} · ${c.provable} provable · ${c.unmeasured} unmeasured` +
        (c.oversized ? ` · ${c.oversized} oversized (skipped)` : "") +
        " — unmeasured clusters are never merged; memory_consolidate lists them",
    );
  }
  if (store.useOutcome) {
    const u = store.useOutcome;
    // Every number here is a floor and a correlation. Say it in the line, not
    // in a footnote nobody reads: only rides that landed on a turn which also
    // ran a gate command (build/test/lint/typecheck) can be scored at all.
    out.push(
      `  outcome-linked ${u.joined} rides over ${u.rowsMeasured} rows: ${u.clean} clean row/turns, ${u.failAfter} failed row/turns (store-wide)`,
      `  ${u.evictCandidates} candidate${u.evictCandidates === 1 ? "" : "s"} at ≥${EVICT_MIN_RIDES} rides with no clean turn — best-effort counts are floors since ${store.ledgerSince ?? "unknown"}; correlation on the ride's own turn, reported, never acted on`,
      ...(u.droppedOutcomeWrites === undefined
        ? []
        : [
            `  outcome writes dropped for this store by this process: ${u.droppedOutcomeWrites}`,
          ]),
    );
    for (const detail of u.details ?? []) out.push(detail);
  }
  const sizing: string[] = [];
  if (store.bytes !== undefined) {
    sizing.push(
      `${fmtBytes(store.bytes)} total · ${fmtBytes(store.bytesPerRow ?? 0)} per row`,
    );
  }
  if (store.rowsPerDay !== undefined)
    sizing.push(`${store.rowsPerDay} rows/day (30d)`);
  if (store.captureLag && store.captureLag.n) {
    sizing.push(
      `capture lag p50 ${fmtMs(store.captureLag.p50)} / p95 ${fmtMs(store.captureLag.p95)}`,
    );
  }
  // Estimates require an answer. A missing estimate says nothing about dispatch.
  if (store.captureCost) {
    const c = store.captureCost;
    sizing.push(
      c.calls
        ? `capture ~${fmtCount(c.estTokens)} tok est. over ${c.calls} call${c.calls === 1 ? "" : "s"} (${fmtCount(c.promptChars)} in / ${fmtCount(c.textChars)} out, ${c.sessions} session${c.sessions === 1 ? "" : "s"}) — estimate, no provider receipt`
        : "capture token estimate unavailable — no completed estimate in the window",
    );
  }
  if (sizing.length) out.push(`  ${sizing.join(" · ")}`);
  const captureSection = [
    ...(input.capture ? captureLines(input.capture) : []),
    ...evidenceWriteLines(input.evidence),
  ];
  if (captureSection.length) {
    out.push(
      "",
      "AUTO-CAPTURE — is it off, misconfigured, armed, or alive?",
      ...(input.captureHarness
        ? [`  configuration and activity for ${input.captureHarness}`]
        : []),
      ...captureSection,
    );
  }
  if (input.harnessActivity)
    out.push("", ...harnessActivityLines(input.harnessActivity));
  switch (input.captureHarness) {
    case "opencode":
      out.push(
        "",
        "In the OpenCode TUI, /memory opens the session panel. Use /memory-report for activity by host.",
      );
      break;
    case "pi":
      out.push(
        "",
        "In Pi, /memory and /memory-report show OCSI status. /memory off does not disable capture.",
        "Edit pi.json in the OCSI memory directory (or the file named by PI_MEMORY_CONFIG). Set autoCapture to false and restart Pi.",
      );
      break;
    case "oh-my-pi":
      out.push(
        "",
        "Use /memory-report for OCSI status. /memory controls Oh My Pi's built-in memory.",
        "/memory clear leaves OCSI memories intact.",
      );
      break;
  }
  return out.join("\n");
}
