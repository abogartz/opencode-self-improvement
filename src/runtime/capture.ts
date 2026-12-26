// Opt-in capture configuration and dispatch. Cooldowns remain process-wide;
// subscriptions and dispatch closures belong to one setup instance.
import type {
  CompactCapture,
  CaptureTranscript,
  MemoryCaptureHost,
  TurnCapture,
} from "../host/capture.ts";
import type { SessionUsage } from "../host/observations.ts";
import {
  parseGenerateSampling,
  toCaptureGenerateOptions,
} from "../host/sampling.ts";
import { existsSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
  CaptureRequestError,
  captureRequestTimeout,
  createCaptureRequest,
} from "../capture/request.ts";
import { cmpTs } from "../core/cmp-ts.ts";
import { evidenceDir } from "../core/config/paths.ts";
import type { guarded as Guarded } from "../core/hooks.ts";
import { session, setCurrent } from "../core/state.ts";
import {
  AUTO_CAPTURE_TAG,
  CODE_CHECKED_TAG,
  USER_GUIDED_TAG,
} from "../core/tags.ts";
import { type GateContext, runWriteGate } from "../gate/gate.ts";
import {
  bindSessionProvisional,
  sessionBindingToken,
  writeTarget,
} from "../identity/repokey.ts";
import { loadAll } from "../store/files/load.ts";
import { isInjectable } from "../store/model/predicates.ts";
import {
  type Reader,
  readerFromSid,
  visibleTo,
} from "../store/model/visibility.ts";
import { quarantineCandidate } from "../store/quarantine/quarantine.ts";
import { flattenMemoryText } from "../store/sanitize.ts";
import { redactSecrets } from "../store/secrets.ts";
import {
  recordBestEffort,
  recordCaptureLagBestEffort,
  recordSyncBestEffort,
  safeErrorMessage,
} from "../telemetry/record.ts";
import {
  type AvailabilityIndex,
  availabilityIndex,
} from "../capture/available.ts";
import { ledgerText, withholdUngroundedGuidance } from "../capture/attest.ts";
import {
  parseCandidatesDecoded,
  parseModelRef,
} from "../capture/candidates.ts";
import { touchedFiles } from "../capture/triggers.ts";
import {
  claimVerdictFromContent,
  materializePremiseCertificate,
} from "../capture/checked.ts";
import {
  findGuidedQuotes,
  mergeGuidedCandidates,
  normWs,
  validateGuidedQuotes,
} from "../capture/guided-rules.ts";
import {
  buildAttestedCommands,
  fixClaimEnabled,
  unverifiedFixClaim,
} from "./fix-claim.ts";
import { lagSince } from "../capture/lag.ts";
import {
  advanceCaptureCursor,
  attestedGateFailures,
  attestedFindings,
  captureCursor,
  captureSignalSince,
  deltaMessages,
  guidedStatementInWindow,
  hasLateCaptureEvidence,
  prefixFingerprint,
  transcriptReplaced,
} from "../capture/policy.ts";
import {
  buildCapturePrompt,
  MAX_FINDING_CITATION_CHARS,
  MAX_FINDING_COMMAND_CHARS,
} from "../capture/prompt.ts";
import {
  classifyProviderRefusal,
  PERMANENT_REFUSAL_REASONS,
  type CaptureRefusalReason,
} from "../capture/refusal.ts";
import {
  modelRefTag,
  sessionModel,
  type SessionModelRef,
} from "../capture/session-model.ts";
import {
  admitCaptureSeat,
  describeGateError,
  GLOBAL_SEAT_KEY,
  releaseSeatClaim,
} from "../capture/seat-gate.ts";
import {
  flattenTranscript,
  splitTranscript,
  userTurnText,
} from "./transcript.ts";

interface CaptureDependencies {
  subscriptionFailed?: (subsystem: "capture") => void;
  instanceDir: string | undefined;
  gateContext: (sid?: string) => GateContext;
  guarded: typeof Guarded;
  /**
   * Fix A (FINDINGS 2026-11-08 §4b): called after a guided row is promoted,
   * so every tracked session recomputes its epoch and the NEXT request of
   * each session carries the row. Absent (or failing) changes nothing: the
   * row is stored either way and a later request re-reads the store.
   */
  onGuidedPromoted?: (sid: string) => void | Promise<void>;
}

// Tag on store rows captured by the COMPACTION trigger. Rows keep
// the shared "auto-capture" provenance tag (src/inject.ts renders it) and add
// this one so decay/status can tell which trigger wrote them — the same
// distinction the auto_capture_compaction_* evidence lines carry.
const CAPTURE_COMPACT_TAG = "auto_capture_compaction";

async function knownRowsFor(reader: Reader): Promise<string> {
  try {
    const rows = visibleTo(await loadAll(), reader)
      .filter(isInjectable)
      .sort((a, b) => cmpTs(b.ts, a.ts))
      .slice(0, 15);
    const lines: string[] = [];
    let length = 0;
    for (const row of rows) {
      // Scrub complete legacy values before cropping, or a token prefix can
      // fall outside the window and leave an unrecognizable secret fragment.
      const scope = flattenMemoryText(redactSecrets(row.scope));
      const content = flattenMemoryText(redactSecrets(row.content)).slice(
        0,
        90,
      );
      const line = `- ${scope}: ${content}`;
      if (length + line.length > 1400) break;
      lines.push(line);
      length += line.length + 1;
    }
    return lines.join("\n");
  } catch {
    // The write gate still deduplicates when this optional context is absent.
    return "";
  }
}

// Auto-capture cooldown, shared by EVERY setup() registration: setup
// runs for more than one location, and per-closure cooldown maps made those
// registrations strangers - one compaction could pay for two model calls on
// one transcript. Same module-level shape as `turns` in src/lock.ts; the key
// names the trigger, so measuring one trigger is still not confounded by the
// other having fired moments ago. The turn-cadence trigger below is the
// third consumer of this rule: setupMemory may run more than once per
// process, and every trigger that computes per-session state must compute it
// once for the process, not once per registration.
const lastCaptureRun = new Map<string, number>();

const CAPTURE_COOLDOWN_MS = 5 * 60_000;

/** True if this trigger may fire for this session now; records the fire. */
function captureCooldownPasses(
  trigger: "idle" | "compaction",
  sid: string,
  now: number,
): boolean {
  const key = `${trigger}:${sid}`;
  if (now - (lastCaptureRun.get(key) ?? 0) < CAPTURE_COOLDOWN_MS) return false;
  // Sessions churn and a long-lived server must not grow one entry per
  // session forever; oldest-inserted go first (the ledger throttle's rule).
  if (lastCaptureRun.size > 2000) {
    for (const k of [...lastCaptureRun.keys()].slice(0, 1000))
      lastCaptureRun.delete(k);
  }
  lastCaptureRun.set(key, now);
  return true;
}

/** Clear the cooldown windows (tests; also what a process restart does). */
export function resetCaptureCooldowns(): void {
  lastCaptureRun.clear();
}

// Turn-cadence state, shared by EVERY setup() registration for the same
// reason as the cooldown above: the host bus delivers each usage receipt to
// every live registration, and per-closure counters, freshness memory, and
// in-flight flags made two registrations strangers - one turn boundary could
// pay for two identical model calls. All three live together per session:
// freshness is the single dedupe point (the first registration to handle a
// receipt marks it seen, and every other registration's copy of the same
// receipt is not fresh), the counter fires the modulo once process-wide, and
// the active map suppresses ticks from any registration while a pass
// runs - including the capture's own usage. No time cooldown: the counter is
// the cadence.
type TurnCadenceEntry = {
  count: number;
  seen: { totals: Set<string>; messages: Set<string> };
};

const activeCadence = new Map<string, TurnCadenceEntry>();
const turnCadenceState = new Map<string, TurnCadenceEntry>();

// Idle and cadence read the same live session, even across registrations.
// Keep only active passes. A later, non-overlapping trigger remains independent.
type LiveWindow = {
  turn: number;
  model: string;
  calls: number;
  messages: CaptureTranscript;
  policy: readonly unknown[];
  order: number;
  cursor: ReturnType<typeof captureCursor>;
};
type LiveCapture = {
  key: object | string;
  done: PromiseWithResolvers<LiveWindow | undefined>;
  waiters: number;
};
const liveCaptures = new Map<object | string, LiveCapture>();
let captureOrder = 0;

function turnCadenceEntry(sid: string): TurnCadenceEntry {
  let entry = activeCadence.get(sid) ?? turnCadenceState.get(sid);
  if (!entry) {
    entry = {
      count: 0,
      seen: { totals: new Set(), messages: new Set() },
    };
    rememberIdleCadence(sid, entry);
  }
  return entry;
}

// Bound only idle history. A running pass keeps its receipts across all
// registrations and returns to the bounded cache as soon as it settles.
function rememberIdleCadence(sid: string, entry: TurnCadenceEntry): void {
  if (turnCadenceState.size > 2000) {
    for (const k of [...turnCadenceState.keys()].slice(0, 1000))
      turnCadenceState.delete(k);
  }
  turnCadenceState.set(sid, entry);
}

/** Clear the shared turn-cadence state (tests; also what a process restart does). */
export function resetTurnCadenceState(): void {
  activeCadence.clear();
  turnCadenceState.clear();
}

// Provider-refusal suppression, module-level like the cooldown map above:
// setup runs for more than one location, and a per-closure map would let a
// second registration retry a model the first one just proved dead. Keyed by
// session; the entry names the resolved ref that was refused, so a session
// that moves to a different model resumes instead of inheriting the old
// verdict — the ref change IS the resume trigger.
interface RefusalEntry {
  ref: string;
  reason: CaptureRefusalReason;
  at: number;
}
const refusedModels = new Map<string, RefusalEntry>();

// A rate limit is the one class that retries on its own: the backoff window
// reuses the cooldown's, the only backoff window this repo has.
const RATE_LIMIT_BACKOFF_MS = CAPTURE_COOLDOWN_MS;

// Exported for tests to fill the cache without issuing thousands of calls.
export function rememberRefusal(sid: string, entry: RefusalEntry): void {
  // Sessions churn and a long-lived server must not grow one entry per
  // session forever; oldest-inserted go first (the cooldown's rule).
  if (refusedModels.size > 2000) {
    for (const k of [...refusedModels.keys()].slice(0, 1000))
      refusedModels.delete(k);
  }
  refusedModels.set(sid, entry);
}

/**
 * True when this pass must not reach the model for this (session, ref): a
 * permanent refusal stops attempts until the resolved ref changes; a rate
 * limit backs off for the window and retries. The entry is dropped when the
 * session's model moves or the window expires, so the resume triggers are
 * the ref change and the clock, never a guess.
 */
function refusalSuppresses(
  sid: string,
  model: SessionModelRef,
  now: number,
): boolean {
  const entry = refusedModels.get(sid);
  if (!entry) return false;
  if (entry.ref !== modelRefTag(model)) {
    // A different model is a different condition: the old verdict does not
    // transfer, and the entry is stale the moment the ref moves.
    refusedModels.delete(sid);
    return false;
  }
  if (PERMANENT_REFUSAL_REASONS.includes(entry.reason)) return true;
  if (now - entry.at < RATE_LIMIT_BACKOFF_MS) return true;
  // The window expired and the retry is owed; the stale entry must not
  // survive into the next refusal's bookkeeping.
  refusedModels.delete(sid);
  return false;
}

/** Clear the refusal suppression (tests; also what a process restart does). */
export function resetCaptureRefusals(): void {
  refusedModels.clear();
}

// Seat-gate bounds. The claim TTL must exceed the request deadline that
// bounds a legitimate hold: the request timer starts at runPass, before the
// gate, and the claim is inserted after it, so TTL = request timeout + margin
// covers the model call with room for clock steps and transaction delays.
// Never tighten the margin below zero: a TTL shorter than the request timeout
// expires a LIVE holder's claim mid-call and a sibling admits under it — the
// seat runs 2, and no single-process test ever sees it. The legitimate-hold
// test pins this bound.
const SEAT_GATE_TTL_MARGIN_MS = 5_000;

// The admission wait gets its OWN budget — a named fraction of the request
// timeout — because the request timer starts at runPass, before the gate. A
// wait charged against that deadline would eat the model call's budget and
// turn contention into request_timeout refusals. The remainder still covers
// the known-rows read and the call itself.
const SEAT_ADMISSION_WAIT_FRACTION = 0.5;

export function configureAutoCapture(
  host: MemoryCaptureHost,
  options: Record<string, unknown>,
  {
    instanceDir,
    gateContext,
    guarded,
    onGuidedPromoted,
    subscriptionFailed,
  }: CaptureDependencies,
) {
  let onCompactCapture: CompactCapture | undefined;
  let onTurnCapture: TurnCapture | undefined;
  let captureCleanup: (() => Promise<void>) | undefined;
  let settings:
    | {
        requestTimeoutMs: number;
        captureEveryNTurns: number;
        lookupSource: "session" | "host_default" | "host_resolved";
      }
    | undefined;
  if (options.autoCapture !== false) {
    const captureModelOpt = options.captureModel;
    // an OMITTED captureModel does not disable the subscription. It
    // resolves per capture — the per-session ref last seen on session.context,
    // else the host default — and only when both are missing does the pass
    // skip. autoCapture is on by default, so the switch itself is the consent;
    // requiring a second config string would be a syntax tax whose failure mode
    // is a console.warn nobody reads. An explicit but INVALID captureModel
    // keeps the fail-closed setup behaviour: silently substituting another
    // model than the one the user typed is worse than the tax it replaces.
    const omitted = captureModelOpt === undefined;
    // The sampling-lock policy is evaluated HERE, once at setup, from the
    // shared core parse — the same one the opencode adapter's route and
    // wire hook import, so policy cannot drift between them. A malformed
    // knob warns once and stays off (the bounded arm pays nothing); only a
    // valid lock on the omitted route rides the capture calls as the
    // semantic options block. Adapters translate the block to their host's
    // vocabulary or ignore it; an explicit captureModel skips the knob by
    // design, so its lock is never computed.
    const samplingParse = parseGenerateSampling(options);
    if (samplingParse.kind === "malformed") {
      console.warn(
        `[opencode-self-improvement] ${samplingParse.message}; the generate sampling rewrite is off.`,
      );
    }
    const captureGenerateOptions =
      omitted && samplingParse.kind === "lock"
        ? toCaptureGenerateOptions(samplingParse.sampling)
        : undefined;
    const captureMax = Number(options.captureMax) || 3;
    // Deterministic guided-candidate pre-pass (POC): default OFF, the bench
    // picks the default-on arm (FINDINGS 2026-11-08 §4.4).
    const guidedRules = options.captureGuidedRules === true;
    const captureOnCompact = options.captureOnCompact !== false;
    // two cost levers, both OFF by default until the benchmark says which
    // way to set them. `captureOnSignal` skips a capture whose turn produced
    // nothing durable; `captureDelta` mines only the turns since the last
    // capture instead of re-reading the whole session every time.
    const captureOnSignal = options.captureOnSignal === true;
    const captureDelta = options.captureDelta === true;
    // Turn-cadence trigger: fire a capture pass every N usage receipts
    // that are new to the session's accounting, per session. Default on at
    // 5, the cadence the knob was benchmarked at, so auto-capture is
    // observable mid-run; a headless run delivers its single turn-end
    // event only at process exit, where the pass is cut off before it
    // finishes. An explicit 0 stays the off switch.
    const turnCadenceRaw = options.captureEveryNTurns;
    // A positive integer or nothing. Booleans are excluded on purpose:
    // Number(true) is 1, the most aggressive cadence there is, and a typo
    // must not buy it. A numeric string is accepted like every other
    // numeric option. An explicit invalid value still fails closed to off
    // with one warning - a visible off, like an explicit 0 - and never
    // substitutes the default silently, the captureModel rule above:
    // guessing what the user typed is worse than the tax it replaces.
    const turnCadenceValue =
      typeof turnCadenceRaw === "number" ||
      (typeof turnCadenceRaw === "string" && turnCadenceRaw.trim() !== "")
        ? Number(turnCadenceRaw)
        : Number.NaN;
    const captureEveryNTurns =
      turnCadenceRaw === undefined
        ? 5
        : Number.isSafeInteger(turnCadenceValue) && turnCadenceValue > 0
          ? turnCadenceValue
          : 0;
    if (
      turnCadenceRaw !== undefined &&
      turnCadenceRaw !== 0 &&
      !captureEveryNTurns
    ) {
      console.warn(
        "[opencode-self-improvement] captureEveryNTurns is not a positive integer. Turn-cadence capture is off.",
      );
    }
    const modelRef = omitted ? null : parseModelRef(captureModelOpt);
    // Cross-process seat gate: the bound on concurrent capture passes per
    // seat across EVERY process sharing this store root. Default 1 — the
    // owner's shape is three terminals on one local seat. 0 is unlimited
    // (today's behavior, the gate never touches the database). The gate keys
    // on the resolved model ref and applies uniformly: no endpoint is ever
    // classified, because the plugin layer cannot see one. An explicit but
    // INVALID value disables the gate with one startup warning rather than
    // guessing — the gate's failure mode must never be "capture stops", so
    // invalid means unlimited, the same direction a mechanism failure takes.
    const seatLimitRaw = options.captureSeatLimit;
    const seatLimitValue =
      typeof seatLimitRaw === "number" ||
      (typeof seatLimitRaw === "string" && seatLimitRaw.trim() !== "")
        ? Number(seatLimitRaw)
        : Number.NaN;
    const seatLimitValid =
      Number.isSafeInteger(seatLimitValue) && seatLimitValue >= 0;
    const captureSeatLimit =
      seatLimitRaw === undefined ? 1 : seatLimitValid ? seatLimitValue : 0;
    if (seatLimitRaw !== undefined && !seatLimitValid) {
      console.warn(
        "[opencode-self-improvement] captureSeatLimit is not a non-negative integer. The cross-process seat gate is off (every capture pass runs ungated).",
      );
    }
    if (!omitted && !modelRef) {
      // Invalid explicit model: skip registering the whole subscription
      // rather than guess (and warn once, at setup).
      console.warn(
        '[opencode-self-improvement] autoCapture is on but captureModel is invalid (expected "provider/id"). Auto-capture disabled.',
      );
    } else if (
      !host.turnEndEvents ||
      !host.generateText ||
      !host.readTranscript
    ) {
      console.warn(
        "[opencode-self-improvement] autoCapture is on but this host lacks turn-end events, model generation, or transcript access; auto-capture disabled.",
      );
    } else {
      const controller = new AbortController();
      const requestTimeoutMs = captureRequestTimeout(options);
      // Legacy adapters can resolve a session snapshot through defaultModel.
      // A lookup alone cannot distinguish that from a host default.
      const source = host.defaultModelSource;
      const lookupSource =
        source === "session" || source === "host_default"
          ? source
          : "host_resolved";
      settings = { requestTimeoutMs, captureEveryNTurns, lookupSource };
      const windowPolicy = [
        captureDelta,
        captureOnSignal,
        captureMax,
        guidedRules,
        captureGenerateOptions,
      ];
      const inFlight = new Set<Promise<unknown>>();
      let turnEndSeen = 0;
      let passesStarted = 0;
      function track<T>(pass: Promise<T>): Promise<T> {
        const wrapped = pass.finally(() => inFlight.delete(wrapped));
        inFlight.add(wrapped);
        return wrapped;
      }
      // Stop admission separately from request cancellation. Disposal joins each
      // pass, including its terminal evidence and any gate already in progress.
      async function drainInFlight(): Promise<void> {
        await Promise.allSettled([...inFlight]);
      }
      type CapturePass = {
        request: ReturnType<typeof createCaptureRequest>;
        started: boolean;
        /** The resolved model, once resolution finished. The refusal writer
         * keys its suppression state by it, so the entry names the ref that
         * was actually refused. */
        model?: SessionModelRef;
        /** True from the moment the provider call starts until it returns:
         * the catch site treats an error as a provider refusal only while
         * this is set, so a preparation failure never suspends a healthy
         * model. */
        inProviderCall?: boolean;
        /** The seat claim this pass holds, once admitted through the
         * cross-process gate. Released in the finally below — on every exit
         * path, including a throw, so a claim is never stranded on a pass
         * that ended. */
        seatClaim?: string;
        live?: LiveCapture;
        consumed?: LiveWindow;
      };
      async function runPass(
        sid: string,
        trigger: "idle" | "compaction" | "turn",
        gate: GateContext,
        messages?: CaptureTranscript,
      ): Promise<void> {
        const grant = host.requestGrantMs?.(sid);
        if (
          grant !== undefined &&
          grant !== null &&
          (!Number.isSafeInteger(grant) ||
            grant <= requestTimeoutMs ||
            host.lifetime?.shutdownGrantMs == null ||
            grant > host.lifetime.shutdownGrantMs)
        ) {
          await recordBestEffort(
            "auto_capture_refused",
            {
              session: sid,
              trigger,
              reason: "insufficient_host_grant",
              request_timeout_ms: requestTimeoutMs,
              host_grant_ms: grant,
            },
            true,
            sid,
            gate.evidenceContext,
          );
          return;
        }
        const pass: CapturePass = {
          request: createCaptureRequest(requestTimeoutMs, host.cancellation),
          started: false,
        };
        let reason = "completed";
        try {
          await captureSession(
            sid,
            flattenTranscript(messages),
            trigger,
            messages,
            gate,
            pass,
          );
        } catch (error) {
          // Only what the provider call itself threw is a provider refusal:
          // a transcript-read or preparation failure never reached the
          // provider, and blaming its credentials for that would suspend a
          // healthy model for the session.
          const refusal =
            !pass.inProviderCall || error instanceof CaptureRequestError
              ? null
              : classifyProviderRefusal(safeErrorMessage(error));
          reason =
            error instanceof CaptureRequestError
              ? error.reason
              : (refusal ?? "capture_threw");
          // Include preparation failures, even when generation never started.
          await recordBestEffort(
            "auto_capture_refused",
            { session: sid, trigger, reason },
            true,
            sid,
            gate.evidenceContext,
          );
          if (refusal && pass.model) {
            // The suppression is keyed to the ref that was actually refused:
            // the session resumes when its model ref changes, and never on a
            // guess. Recorded before the compaction rethrow below, so the
            // state survives the trigger that rethrows.
            rememberRefusal(sid, {
              ref: modelRefTag(pass.model),
              reason: refusal,
              at: Date.now(),
            });
          }
          if (!(error instanceof CaptureRequestError)) {
            if (trigger === "compaction") throw error;
            console.warn(
              `[opencode-self-improvement] auto-capture (${trigger}) hook failed (ignored): ${reason}`,
            );
          }
        } finally {
          pass.request.finish();
          try {
            if (pass.seatClaim !== undefined)
              await releaseSeatClaim(pass.seatClaim);
          } finally {
            if (pass.live) {
              liveCaptures.delete(pass.live.key);
              pass.live.done.resolve(pass.consumed);
            }
          }
          if (pass.started)
            await recordBestEffort(
              "auto_capture_finish",
              {
                session: sid,
                trigger,
                reason,
              },
              true,
              sid,
              gate.evidenceContext,
            );
        }
      }
      const turnEndEvents = host.turnEndEvents;
      const generateText = host.generateText;
      const readTranscript = host.readTranscript;

      // model resolution: explicit option (captured above) wins; else the
      // ref this session's context hook last carried; else the host default.
      // Warn-once per setup when even the last resort is empty — a per-event
      // warn would spam the log for every turn of a model-less session.
      let warnedNoModel = false;
      // Bind the capturing session and freeze its evidence context in ONE sync
      // step, before the capture's first await. Binding is not enough on its
      // own: record() resolves a session's repository at CALL time, so a
      // `session.moved` delivered during the model call moves it, and every
      // receipt appended after that await carries the NEW repository. The
      // failure of repo A's capture would then be readable only from repo B
      // and invisible to the session that actually failed. Callers freeze
      // here and thread the result through, including into their own failure
      // receipt.
      function bindCapture(sid: string): GateContext {
        // Bind the capturing session for the synchronous stretches of this
        // path - but NOT as a promise: the awaits below let another session
        // move current, so the gate context and the persisted rows thread
        // `sid` explicitly instead of reading it back from the global.
        setCurrent({ sessionID: sid });
        // The capture's dedup reads and the rows it writes partition by the
        // CAPTURED session's repository — an unbound sid would otherwise
        // read global-only and mine duplicates into the store (in
        // production the prompt hook already bound it firmly, so this is a
        // no-op there). SYNC only: a lookup call here would break the
        // zero-token promise of the capture tests.
        bindSessionProvisional(sid, instanceDir);
        return gateContext(sid);
      }

      // ONE capture pass, shared by both triggers. `seeded` is a transcript
      // already in hand — the compaction hook carries the PRE-compaction
      // messages, which is the whole point (Compaction Cliff: one round
      // retains 53% of exact-wording rules); when it is absent (older host
      // shapes) or too thin, the session context is read instead, the same
      // source the idle trigger mines.
      async function captureSession(
        sid: string,
        seeded: string,
        trigger: "idle" | "compaction" | "turn",
        seededMsgs: CaptureTranscript | undefined,
        // Frozen before the first await so a session move cannot re-stamp receipts.
        gate: GateContext,
        pass: CapturePass,
      ): Promise<void> {
        const captureGate = gate;
        // A compaction seed is already frozen when model lookup begins.
        const seedOrder = seeded.length >= 200 ? ++captureOrder : undefined;
        const binding = sessionBindingToken(sid);
        const bindingChanged = () => {
          if (sessionBindingToken(sid) === binding) return false;
          recordSyncBestEffort(
            "auto_capture_skipped",
            { session: sid, trigger, reason: "session_moved" },
            true,
            sid,
            captureGate.evidenceContext,
          );
          return true;
        };
        const captureReader = captureGate.reader ?? readerFromSid(sid);
        // resolve the model BEFORE any skip so every capture evidence
        // line below can carry model= (cost attributable to a named model —
        // the real answer to the cost-surprise concern that justified the
        // required captureModel). Resolution itself is token-free.
        // Freeze the inherited model before waiting on another pass.
        const inherited = modelRef ? null : sessionModel(sid);
        // Wait before reading the cursor or taking a seat. Cancellation and
        // timeout belong to this waiter and cannot release another pass.
        // Compaction owns a separate, pre-replacement transcript.
        let seatWaitBudgetMs = Math.floor(
          requestTimeoutMs * SEAT_ADMISSION_WAIT_FRACTION,
        );
        let prior: LiveWindow | undefined;
        if (trigger !== "compaction") {
          const key = binding ?? sid;
          for (;;) {
            const active = liveCaptures.get(key);
            if (!active) break;
            const started = performance.now();
            recordSyncBestEffort(
              "auto_capture_deferred",
              {
                session: sid,
                trigger,
                reason: "session_busy",
                wait_budget_ms: seatWaitBudgetMs,
                wait_ms: seatWaitBudgetMs,
              },
              true,
              sid,
              captureGate.evidenceContext,
            );
            active.waiters++;
            try {
              const result = await pass.request.waitForAdmission(
                active.done.promise,
                seatWaitBudgetMs,
              );
              seatWaitBudgetMs -= Math.ceil(performance.now() - started);
              if (result === null || seatWaitBudgetMs <= 0 || bindingChanged())
                return;
              prior = result;
            } finally {
              active.waiters--;
            }
          }
          pass.live = {
            key,
            done: Promise.withResolvers<LiveWindow | undefined>(),
            waiters: 0,
          };
          liveCaptures.set(key, pass.live);
        }
        // The waiter's window starts after admission. Later turns during
        // lookup or generation still belong to a subsequent pass.
        const turnAtStart = session(sid).turns;
        const model =
          modelRef ??
          inherited ??
          (await pass.request.run(() => host.defaultModel?.(sid)));
        // The resolved ref rides the pass: the refusal writer in runPass keys
        // the suppression state by it.
        pass.model = model ?? undefined;
        // Ownership is frozen, but the transcript has not been read yet.
        if (bindingChanged()) return;
        const modelTag = model ? modelRefTag(model) : undefined;
        // an instance with no workspace cannot say which repository the
        // mined rows belong to, and rows with no owner are exactly what the
        // store refuses. Skip BEFORE the model call — no tokens spent on a
        // capture that cannot be stored — and leave the reason in evidence.
        if (!writeTarget(sid).ok) {
          await recordBestEffort(
            "auto_capture_refused",
            { session: sid, trigger, ...(modelTag ? { model: modelTag } : {}) },
            true,
            sid,
            captureGate.evidenceContext,
          );
          return;
        }
        if (!model) {
          // Both inheritance sources empty: today's last resort, warn + skip.
          if (!warnedNoModel) {
            warnedNoModel = true;
            console.warn(
              "[opencode-self-improvement] autoCapture is on but captureModel is omitted and neither the session nor the host default names a model; capture skipped (warned once).",
            );
          }
          await recordBestEffort(
            "auto_capture_refused",
            {
              session: sid,
              trigger,
              reason: "no_model",
              model_source: "unavailable",
            },
            true,
            sid,
            captureGate.evidenceContext,
          );
          return;
        }
        // A refusal already on file for this resolved model stops the pass
        // before any transcript read: re-mining the context to ask the same
        // model that just refused is the waste the refusal state exists to
        // prevent, and the one refusal on file already names the condition.
        if (refusalSuppresses(sid, model, Date.now())) return;
        // the signal gate. The PORT moved it AFTER the context read
        // (the POC ran it before): a user-stated spec with no tool activity
        // is exactly the hint channel and must not be skipped, and
        // detecting it needs the messages. The read is a local host call;
        // the expensive artifact the gate saves — the capture model call —
        // is still saved.
        // Compaction can finish ahead of a live pass, even with a shorter transcript.
        const order = seedOrder ?? ++captureOrder;
        const policy = [...windowPolicy, host.captureProfile?.(model)];
        const overlap =
          prior &&
          prior.model === modelTag &&
          isDeepStrictEqual(prior.policy, policy)
            ? prior
            : undefined;
        const latest = captureCursor(sid);
        // Reopen only the live owner's advance. A compaction that
        // superseded it keeps its own cursor.
        const cursor =
          prior && !overlap && latest.order === prior.order
            ? prior.cursor
            : latest;
        // Compaction may have already captured a failure that arrived
        // after the live prompt. Use both prompt boundaries for this waiter.
        const newerSeed =
          prior && (latest.order ?? 0) > prior.order ? latest : undefined;
        const sinceCalls =
          overlap && Math.max(overlap.calls, newerSeed?.calls ?? 0);
        let transcript = seeded;
        let msgs = seededMsgs;
        // The array AS READ, before any delta slice: the cursor's fingerprint
        // covers the consumed prefix of that array, not of the window.
        let readMsgs = seededMsgs;
        // A compaction seed is mined whole. Live reads check whether
        // the current transcript still contains the consumed prefix.
        let deltaRestart = false;
        if (seedOrder === undefined) {
          msgs = await pass.request.run(() => readTranscript(sid));
          if (bindingChanged()) return;
          readMsgs = msgs;
          transcript = flattenTranscript(msgs);
          // Told in BOTH modes. With the delta off the pass mines the whole
          // context anyway, and the guidance window further down has to follow
          // the same array the pass reads.
          deltaRestart = transcriptReplaced(msgs, cursor);
          if (captureDelta && !deltaRestart) {
            const before = msgs;
            msgs = deltaMessages(msgs, cursor.msgs);
            if (msgs !== before) transcript = flattenTranscript(msgs);
          }
        }
        if (captureOnSignal) {
          let verdict = captureSignalSince(
            session(sid),
            cursor.turn,
            sinceCalls,
          );
          if (
            !verdict.ok &&
            guidedStatementInWindow(
              msgs,
              captureDelta || deltaRestart ? 0 : cursor.msgs,
            )
          )
            verdict = { ok: true, why: "guidedStatement" };
          if (!verdict.ok) {
            await recordBestEffort(
              "auto_capture_skipped",
              {
                session: sid,
                trigger,
                reason: verdict.why,
                since_turn: cursor.turn,
                ...(modelTag ? { model: modelTag } : {}),
              },
              true,
              sid,
              captureGate.evidenceContext,
            );
            return; // nothing durable this window; the cursor does NOT advance
          }
        }
        const freshEvidence =
          sinceCalls !== undefined &&
          hasLateCaptureEvidence(session(sid), sinceCalls);
        // Late tool evidence may have no new text. Reuse context only
        // after the signal check so old guidance cannot trigger a pass.
        if (
          captureDelta &&
          !deltaRestart &&
          overlap &&
          freshEvidence &&
          transcript.length < 200
        ) {
          msgs = transcriptReplaced(readMsgs, overlap.cursor)
            ? readMsgs
            : deltaMessages(readMsgs, overlap.cursor.msgs);
          transcript = flattenTranscript(msgs);
        }
        if (transcript.length < 200) {
          // This return used to be silent, and that silence is why a dead
          // auto-capture looked like a working one: "the transcript was too
          // thin to mine" and "the host never emitted the event" produced
          // byte-identical stores. Record the skip with its size so the two
          // are distinguishable from the evidence file alone.
          await recordBestEffort(
            "auto_capture_skipped",
            {
              session: sid,
              trigger,
              reason: "transcript_too_thin",
              chars: transcript.length,
              ...(modelTag ? { model: modelTag } : {}),
            },
            true,
            sid,
            captureGate.evidenceContext,
          );
          return; // too thin to mine reliably
        }
        // Compare the unsliced transcript. A newer compaction can
        // change the shared cursor without changing either live read.
        const sameRead =
          prior &&
          readMsgs &&
          prior.messages.length === readMsgs.length &&
          prior.messages.every(
            (m, i) =>
              m.role === readMsgs[i].role && m.text === readMsgs[i].text,
          );
        if (
          overlap &&
          sameRead &&
          !freshEvidence &&
          overlap.turn === session(sid).turns
        ) {
          pass.consumed = overlap;
          await recordBestEffort(
            "auto_capture_skipped",
            {
              session: sid,
              trigger,
              reason: "overlapping_capture",
              model: modelTag,
            },
            true,
            sid,
            captureGate.evidenceContext,
          );
          return;
        }
        // The cross-process seat gate. Every decision above is in-process:
        // this pass can still wait for a seat the OTHER processes of this
        // store root are already using. The key is a CONSTANT — one seat
        // for the whole install: every session and every capture model in
        // the store root competes for the same claim, so a dual-model
        // session consumes no more than one concurrent pass. No endpoint is
        // classified — with a constant key there is nothing to classify.
        // The evidence model= lines keep the resolved ref (modelTag); the
        // gate no longer consumes it. Placement is after every skip
        // decision — a deduped, cooled-down, suspended, model-less, or thin
        // pass returns above and cannot consume a slot — and before the
        // auto_capture_start receipt: the receipt still means exactly one
        // thing, the pass reached the model call, and a gated pass must not
        // write it. A deferred pass keeps its window: the cursor advances
        // only on a completed pass, so the next trigger mines everything
        // since the last real pass. The condition is the limit alone: the
        // no-model skip above guarantees a resolved model, and the key does
        // not read it.
        if (captureSeatLimit > 0) {
          const admission = await admitCaptureSeat({
            seatKey: GLOBAL_SEAT_KEY,
            limit: captureSeatLimit,
            ttlMs: requestTimeoutMs + SEAT_GATE_TTL_MARGIN_MS,
            waitBudgetMs: seatWaitBudgetMs,
            signal: pass.request.signal,
            onWaitStart: (holders) => {
              // The named line at WAIT START, not at the deferral's end: a
              // pass that passed every skip and is now waiting for a seat
              // would otherwise be byte-identical to a pass cut before the
              // model call. It lands whether the wait ends admitted or
              // deferred — the start receipt that follows an admitted wait
              // is what tells the two apart.
              recordSyncBestEffort(
                "auto_capture_deferred",
                {
                  session: sid,
                  trigger,
                  model: modelTag,
                  wait_budget_ms: seatWaitBudgetMs,
                  // Older log readers use wait_ms for the same budget.
                  wait_ms: seatWaitBudgetMs,
                  ...(holders !== undefined ? { holders } : {}),
                },
                true,
                sid,
                captureGate.evidenceContext,
              );
            },
          });
          if (admission.outcome === "failed_open") {
            // Fail open: the gate mechanism is down, so the pass runs UNGATED
            // — today's behavior — and the degradation is named. One
            // rendering feeds the console (the primary trace: the evidence
            // log can be the broken channel) and the evidence mirror, and
            // nothing rethrows: a compaction trigger's rethrow must never
            // see a gate failure.
            // The full error shape, not the bare message: a misroute must
            // self-diagnose from this line — which classifier field was
            // absent is the difference between a lock and a mechanism
            // failure, and a bare message cannot show it.
            const failure = describeGateError(admission.error);
            console.warn(
              `[opencode-self-improvement] auto-capture (${trigger}) seat gate failed open (ignored): ${failure}`,
            );
            await recordBestEffort(
              "auto_capture_gate_failed",
              {
                session: sid,
                trigger,
                model: modelTag,
                reason: "gate_unavailable",
                error: failure,
              },
              true,
              sid,
              captureGate.evidenceContext,
            );
          } else if (admission.outcome === "deferred") {
            // The wait budget ran out (or the request died). Return with the
            // cursor untouched — no work is lost, the window waits for the
            // next trigger. The cooldown is NOT refunded: it was recorded at
            // fire time, and refunding it would re-open event-loop churn.
            return;
          } else {
            pass.seatClaim = admission.claimId;
          }
          // Both continuing paths awaited inside the gate block — the wait
          // itself, or the fail-open rendering — and this is a new await
          // between bindCapture and the receipts: a session.moved during it
          // must not stamp the start and cost lines into the NEW repo's
          // evidence. Same recheck as after the transcript read.
          if (bindingChanged()) return;
        }
        // how stale is a capture? Distance from the newest message of
        // the mined transcript to this instant - measured on whatever the
        // trigger actually mined (the hook payload for compaction, the
        // session context for idle), so both triggers' lag is comparable.
        const lagMs = lagSince(msgs);
        // partition what was mined, so the user's brief is labelled as
        // the brief instead of blending into the evidence. Falls back to the
        // single un-partitioned block when the work lines alone are too thin
        // (a seeded transcript with no message array behind it), which keeps
        // the old prompt shape rather than silently dropping the prose.
        const split = splitTranscript(msgs);
        const partitioned = split.work.length >= 200;
        const work = partitioned ? split.work : transcript;
        const userProse = partitioned ? split.user : "";
        // The user's turns, decoded from the message array rather than read back
        // out of rendered text. Everything that vouches for "these
        // are the user's own words" goes through this.
        const userTurns = userTurnText(msgs);
        // Read known rows within the request deadline, before calling the model.
        const knownRows = await pass.request.run(() =>
          knownRowsFor(captureReader),
        );
        // S1: the ledger's unrecovered gate failures, in the same window the
        // signal policy just approved. Rendered into the prompt so the model
        // can cite one, and kept here so the citation can be checked against
        // the ledger rather than against the model's retelling. `undefined`,
        // not `[]`, means "this caller does not know about lessons" and leaves
        // the prompt byte-identical to before; an empty array is a statement
        // that nothing failed, and the prompt says so.
        const { callsTotal, turns } = session(sid);
        const attested = attestedGateFailures(
          session(sid),
          cursor.turn,
          sinceCalls,
        ).map((f) =>
          // Ledger args are raw tool input. A failing
          // `bun test --token=sk-...` put the credential verbatim into the
          // ATTESTED FAILURES block — the transcript scrub does not cover
          // this input. Redact at construction, so the prompt renders the
          // safe string AND the citation check compares against the same
          // representation the model was shown (docs/adr/0006).
          redactSecrets(f.arg ? `${f.cmd} — ${f.arg}` : f.cmd),
        );
        // A lesson citation must copy a COMPLETE displayed field. Substring
        // presence cannot establish that the cited command ran:
        // `includes("tsc")` accepted a lesson citing `tsc` when the only
        // failure was `bun test --test-name-pattern tsc`. The list renders
        // `cmd — arg`; membership is tested against each whole entry, its
        // cmd, and its arg — never a fragment. `tsc` is none of those for
        // that failure and is refused; the cmd-only citation the prompt's own
        // example uses still passes.
        const lessonSet = new Set<string>();
        for (const f of attested) {
          lessonSet.add(normWs(f).toLowerCase());
          const sep = f.lastIndexOf(" — ");
          if (sep > 0) {
            lessonSet.add(normWs(f.slice(0, sep)).toLowerCase());
            lessonSet.add(normWs(f.slice(sep + 3)).toLowerCase());
          }
        }
        // Redact and flatten complete ledger fields before truncating them.
        // The displayed observation is also the exact citation key.
        const findings = attestedFindings(
          session(sid),
          cursor.turn,
          sinceCalls,
        ).map(({ finding, arg }) => ({
          observation: flattenMemoryText(redactSecrets(finding))
            .trim()
            .slice(0, MAX_FINDING_CITATION_CHARS)
            .trimEnd(),
          command: flattenMemoryText(redactSecrets(arg ?? ""))
            .trim()
            .slice(0, MAX_FINDING_COMMAND_CHARS)
            .trimEnd(),
        }));
        const findingSet = new Set(findings.map((f) => f.observation));
        // Fix-claim verification: whole-field membership keys of every
        // PASS run's recorded arg in this session's ledger. Built once per pass
        // so a fix-claim row can be checked against the repo's own verdict, not
        // the model's retelling. Gated on the escape hatch so a disabled rule
        // pays nothing.
        const fixClaimOn = fixClaimEnabled();
        const fixAttested = fixClaimOn
          ? buildAttestedCommands(session(sid).calls)
          : new Set<string>();
        // Hoisted so its length can be billed below.
        // Redact the COMPLETE transcript, THEN apply the character budget
        //. Cropping first can start the window INSIDE a credential:
        // a PEM body whose BEGIN marker fell off, or a token whose prefix
        // fell off, matches no pattern — buildCapturePrompt's own scrub
        // (kept, defense in depth) cannot recognize a fragment.
        const capturePrompt = buildCapturePrompt(
          redactSecrets(work).slice(-7000),
          captureMax,
          redactSecrets(userProse).slice(-1500),
          knownRows,
          attested,
          findings,
        );
        const promptChars = capturePrompt.length;
        // The receipt that a capture pass began, written SYNCHRONOUSLY at the
        // last point before the model call — after every skip decision, so a turn
        // that deliberately skipped (no signal, thin transcript) records
        // `auto_capture_skipped` and never this line. `auto_capture_start` means
        // exactly one thing: the pass reached the model call. It must not be
        // async: an async write here yields the event loop several times and
        // measurably shrinks the window the model call has to finish before the
        // host exits. It sits after the context read and the known-rows read on
        // purpose, so a start line with no `capture_cost` is a pass cut AT the
        // model call — the state otherwise byte-identical to "disabled" or "ran
        // and found nothing." The cost of that placement: a pass cut DURING the
        // context read or the known-rows read, before this line, still leaves no
        // trace, so that band is silent by design (see the evidence doc). The
        // write is best-effort: an unwritable evidence log (read-only mount,
        // foreign owner, ENOSPC) must never abort the pass before its model
        // call — observability cannot be allowed to cause the loss it exists to
        // detect.
        const modelSource = modelRef
          ? "explicit"
          : inherited
            ? "session"
            : lookupSource;
        passesStarted++;
        pass.started = true;
        recordSyncBestEffort(
          "auto_capture_start",
          {
            trigger,
            model: modelTag,
            model_source: modelSource,
            default_reason:
              modelSource === "host_default"
                ? "no_recorded_session_model"
                : undefined,
          },
          true,
          sid,
          captureGate.evidenceContext,
        );
        // File keys snapshot at submission: edits landing DURING generation
        // must not replace the paths the captured row files.
        const submittedFiles = touchedFiles(sid);
        // The flag the catch site reads: set immediately before the call,
        // cleared the moment it returns, so an error thrown after a healthy
        // answer is not a refusal either. run() throws nothing but
        // CaptureRequestError outside the callback.
        pass.inProviderCall = true;
        const text = await pass.request.run((signal) =>
          generateText({
            sessionID: sid,
            model,
            prompt: capturePrompt,
            signal,
            // Undefined unless a valid generateOverrides lock rides the
            // omitted route: hosts that cannot use it ignore it, hosts that
            // can translate it to their generation vocabulary.
            options: captureGenerateOptions,
          }),
        );
        pass.inProviderCall = false;
        pass.request.finish();
        // bill our own call. `generate.text` resolves to `{ text }` and
        // nothing else — no `usage`, no `tokens` (probed against the running
        // host) — and capture is not part of any session's event stream, so a
        // meter reading the session reports zero for it. chars/4 is an
        // estimate and the line says `receipt=none` so it can never be quoted
        // as a provider number.
        //
        await recordBestEffort(
          "capture_cost",
          {
            session: sid,
            trigger,
            prompt_chars: promptChars,
            text_chars: text.length,
            est_tokens: Math.ceil((promptChars + text.length) / 4),
            receipt: "none",
            ...(modelTag ? { model: modelTag } : {}),
          },
          true,
          sid,
          captureGate.evidenceContext,
        );
        // One call, one verdict: `decoded` is the candidate JSON decoder's
        // answer about the span it selected to parse, recorded here once so
        // the lag outcome further down labels from the SAME decision that
        // produced these candidates. The label must never re-ask the
        // scanner whether a span closed — a closed span is not an answer
        // (`Draft [analysis].` closes and decodes to nothing).
        let { candidates, decoded } = parseCandidatesDecoded(text, captureMax);
        let writeFailed = false;
        // Deterministic guided pre-pass (POC, FINDINGS 2026-11-08 §4, option
        // `captureGuidedRules`): the user's own lines decide what is guided —
        // the model phrases it but cannot veto it, and a quote the user never
        // wrote is refused at the write boundary (retriable, not silent).
        // The scanned text is the structured USER turns and nothing else
        // assistant output never enters the haystack, so a stored
        // quote can only be what the user said. Filtering rendered lines by a
        // `user:` prefix did not do this — it accepted a `user:` label quoted
        // INSIDE an assistant message as provenance.
        if (guidedRules) {
          const ruleUserText = redactSecrets(userTurns);
          if (!ruleUserText.trim()) {
            // No user turn in what was mined (a seeded transcript with no message
            // array, or a session that has only said nothing). Fail closed: with
            // no roles there is nothing to vouch for, so the lane stays shut
            // rather than minting a row from prose of unknown origin.
            //
            // the receipt alone does not shut it. A guided
            // candidate the MODEL supplied would still have been stored with its
            // unverified quote, so with no user turn nothing is attributable and
            // the guided flag plus the quote come off. The distilled prose stays:
            // an ordinary capture row is what the same model output produces with
            // the option off, and dropping the row would trade a provenance fix
            // for a recall loss the plugin has no licence to make here.
            let withheld = 0;
            for (const c of candidates) {
              if (c.guided !== true) continue;
              c.guided = false;
              c.original = undefined;
              withheld++;
            }
            await recordBestEffort(
              "auto_capture_rules",
              {
                session: sid,
                trigger,
                quotes: 0,
                refused: 0,
                withheld,
                skipped: "no_user_turn",
                model: modelTag,
              },
              false,
              sid,
              captureGate.evidenceContext,
            );
          } else {
            const quotes = findGuidedQuotes(ruleUserText);
            const checked = validateGuidedQuotes(candidates, ruleUserText);
            candidates = mergeGuidedCandidates(quotes, checked.kept);
            await recordBestEffort(
              "auto_capture_rules",
              {
                session: sid,
                trigger,
                quotes: quotes.length,
                refused: checked.refused.length,
                model: modelTag,
              },
              false,
              sid,
              captureGate.evidenceContext,
            );
          }
        } else {
          // Lenient check (default): a guided "original" must appear in the
          // user's own turns. The prompt asks for a quote "copied VERBATIM from
          // a user: line or the REQUESTS block", so the haystack is exactly that
          // (review: the mined WORK text used to be in here too, which
          // vouched for a quote lifted out of assistant output). Whitespace is
          // normalised — the model may collapse runs of spaces. A failed check
          // drops the field, never the row: the distilled prose still
          // deserved storage, it just cannot be vouched for as the user's
          // own words.
          const quoteHay = redactSecrets(userTurns).replace(/\s+/g, " ");
          for (const c of candidates) {
            if (
              c.original !== undefined &&
              !quoteHay.includes(normWs(c.original))
            )
              c.original = undefined;
          }
        }
        // The hint channel is granted, not inherited. A quote found in a user
        // turn establishes that the user typed the words; it cannot establish
        // that the words are about THIS repository, because the task brief is a
        // user turn and a brief carries instructions written for the harness as
        // well as facts about the code. A row that always rides every later
        // session has to carry something a later session can check — a value, or
        // a name the session actually used — so the ledger decides here, the
        // same way it decides what a failure lesson may be about.
        const echoes = withholdUngroundedGuidance(
          candidates,
          ledgerText(session(sid).calls),
        );
        if (echoes)
          await recordBestEffort(
            "auto_capture_brief_echo",
            {
              session: sid,
              trigger,
              withheld: echoes,
              candidates: candidates.length,
              ...(modelTag ? { model: modelTag } : {}),
            },
            false,
            sid,
            captureGate.evidenceContext,
          );
        // availability before authority. A candidate that restates a
        // tracked file, or names a command the project already declares, is
        // readable by the next session without a row — and capture costs about a
        // third of a session's own generation.
        //
        // Built on FIRST USE, not on every pass. The build is a
        // synchronous `git ls-files` plus a read of every tracked text file —
        // measured here at 108 ms for 218 files and 2.11 MB — and the pass that
        // needs it least is the one that would pay for it: a model answer of
        // `[]` still scanned the tree. One build per pass is kept, so the cost is
        // now bounded by the candidates that exist.
        let availableIndex: AvailabilityIndex | undefined;
        let availableMs = 0;
        const availability = (): AvailabilityIndex => {
          if (!availableIndex) {
            const t0 = Date.now();
            availableIndex = availabilityIndex(
              captureReader.kind === "repo"
                ? captureReader.scope.path
                : undefined,
            );
            availableMs = Date.now() - t0;
          }
          return availableIndex;
        };
        // S1 (learn-from-failure): a row that CITES a failing command is
        // claiming to be a lesson, and the claim is checked against the ledger,
        // not against the model's retelling. ReMe (Findings ACL 2026) found
        // selective addition beats full addition because one failed trajectory
        // rarely carries enough context for a correct analysis — so the way
        // this feature fails is by storing a wrong rule, and a rule about a
        // failure that never happened (or that the agent already fixed) is the
        // worst version of it: it rides every later session as an instruction.
        //
        // The gate is monotone. Only a row carrying `failure` makes the claim,
        // so an ordinary `blocker` note — a type this capture path has always
        // written — is untouched. Refusing every uncited blocker would delete
        // rows the store has always kept, and a provenance fix does not buy a
        // recall loss here.
        //
        // The findings gate extends the same contract to `finding` citations: a `learning` row
        // that cites an attested finding is checked against the findings
        // recorded from the tool ledger, with the same whole-field membership
        // and the same monotone contract — a row without the field is
        // untouched.
        let lessonsKept = 0;
        let lessonsRefused = 0;
        let findingsKept = 0;
        let findingsRefused = 0;
        // `availVerdicts` counts candidates the availability check matched;
        // `restatements` counts candidates refused because of it. Two numbers
        // because they answer different questions — one about the check, one
        // about the store — and a future consequence that is not refusal must
        // not silently reuse the count.
        let availVerdicts = 0;
        let restatements = 0;
        candidates = candidates.filter((c) => {
          if (c.failure !== undefined) {
            const cite = normWs(c.failure).toLowerCase();
            if (cite && lessonSet.has(cite)) {
              lessonsKept++;
              return true;
            }
            lessonsRefused++;
            return false;
          }
          if (c.finding !== undefined) {
            if (c.finding !== null && findingSet.has(c.finding)) {
              findingsKept++;
              return true;
            }
            findingsRefused++;
            return false;
          }
          return true;
        });
        if (lessonsKept || lessonsRefused)
          await recordBestEffort(
            "auto_capture_lessons",
            {
              session: sid,
              trigger,
              kept: lessonsKept,
              refused: lessonsRefused,
              attested: attested.length,
              ...(modelTag ? { model: modelTag } : {}),
            },
            false,
            sid,
            captureGate.evidenceContext,
          );
        // The findings receipt mirrors auto_capture_lessons — attested
        // is the size of the rendered block, kept/refused count the citation
        // verdicts. A pass with no finding citations writes no line, exactly
        // like the lessons line.
        if (findingsKept || findingsRefused)
          await recordBestEffort(
            "auto_capture_findings",
            {
              session: sid,
              trigger,
              kept: findingsKept,
              refused: findingsRefused,
              attested: findings.length,
              ...(modelTag ? { model: modelTag } : {}),
            },
            false,
            sid,
            captureGate.evidenceContext,
          );
        for (const c of candidates) {
          // Fix-claim enforcement: a decision/learning row that asserts a
          // fix must cite a verification that actually passed in this session's
          // ledger. Checked FIRST so a compound row (fix-asserting and
          // order-shaped) records unverified_fix_claim here — the gate's order
          // rule never sees a row this path refuses. Monotone: a row with no
          // fix-asserting shape, or one that cites no command, is untouched.
          // The refusal is a capture receipt, not a write_blocked line: the gate
          // never sees these rows, so this line IS the refusal record, the same
          // channel lessons/findings restatements use.
          if (fixClaimOn && (c.type === "decision" || c.type === "learning")) {
            const unverified = unverifiedFixClaim(c.content, fixAttested);
            if (unverified) {
              await recordBestEffort(
                "auto_capture_fix_claim",
                {
                  session: sid,
                  trigger,
                  type: c.type,
                  scope: redactSecrets(c.scope),
                  reason: "unverified_fix_claim",
                  // The unattested command, flattened so model prose cannot put
                  // a control character into the day log (same discipline as the
                  // restatement receipt's `matched`).
                  missing: flattenMemoryText(unverified.missing),
                  // The whole candidate, redacted then flattened: this line IS
                  // the refusal record, so the audit line alone must be able to
                  // replay the refused row (same discipline as the restatement
                  // receipt's `content`).
                  content: flattenMemoryText(redactSecrets(c.content)),
                  ...(modelTag ? { model: modelTag } : {}),
                },
                false,
                sid,
                captureGate.evidenceContext,
              );
              continue;
            }
          }
          // A candidate the working tree already states, or whose only content
          // is a command the project already declares, is REFUSED here — before
          // the gate, before the store. The next session can read it from the
          // file named in the refusal line, so the row buys nothing, and a
          // capture pass costs about a third of a session's own generation.
          //
          // The refusal is the hardened matcher's, not the original rule's: it
          // fires only when EVERY assertion in the candidate is restatable
          // verbatim modulo formatting, in a sentence of the same polarity,
          // with no figure the tree does not carry. Every uncertainty — no
          // git, an unreadable file, a byte cap, a dropped negation, one new
          // number, one new clause — keeps the candidate. Fail-open is what
          // protects the transport case: a fact the tree does not hold cannot
          // match, so the store keeps everything only the store can carry. A
          // wrong keep costs one redundant row; a wrong refusal costs a fact,
          // and that is the direction the matcher's vetoes exist to make rare.
          // History: docs/adr/.
          const avail = availability().check(c.content);
          if (avail) {
            availVerdicts++;
            restatements++;
            await recordBestEffort(
              "auto_capture_restatable",
              {
                session: sid,
                trigger,
                type: c.type,
                scope: redactSecrets(c.scope),
                reason: avail.reason,
                where: avail.where,
                // `matched` is a slice of the CANDIDATE, not of the tree, so it
                // carries model prose too: measured, `Ship with \`npm run deploy\`.<NUL>`
                // yields `matched` ending in the NUL. Flattened for the reason
                // below.
                matched: flattenMemoryText(avail.matched),
                // The whole candidate: the refusal is a judgement about the
                // tree, so the audit line alone must be able to replay or
                // rebuild it. This line IS the refusal record — a restatable
                // candidate never reaches the gate, so there is no adjacent
                // `auto_capture_<action>` line for it, and `restatements` on
                // the scan line counts exactly these.
                //
                // Both free-text fields here are flattened, which nothing else on
                // this path does: `candidates.ts` checks type and scope for control
                // characters but not content, `scrubFields` only redacts
                // credentials, and the logfmt writer escapes `\ " \n \r \t` and
                // nothing else. Without this, a NUL or U+2028 from model prose
                // lands raw in the day log and `memory_evidence` hands it straight
                // back to a model. Redact FIRST: flattening a PEM body would break
                // the pattern that recognises it. The systemic version — flattening
                // every string field in `scrubFields` — is deliberately NOT done
                // here, because it would change the meaning of existing audit
                // lines that carry multi-line values.
                content: flattenMemoryText(redactSecrets(c.content)),
                ...(c.guided ? { guided: true } : {}),
                ...(modelTag ? { model: modelTag } : {}),
              },
              false,
              sid,
              captureGate.evidenceContext,
            );
            continue;
          }
          // a numeric claim capture INFERRED (the user did not state
          // it) that names a constant the tree also names is checked before it
          // is stored. Only a contradiction refuses; "undecidable" is the
          // transport case and keeps the row, labelled.
          const claimRepoDir =
            captureReader.kind === "repo"
              ? captureReader.scope.path
              : undefined;
          const claim = c.guided
            ? { verdict: "undecidable" as const }
            : claimVerdictFromContent(claimRepoDir, c.content);
          const verdict = claim.verdict;
          if (verdict === "contradicts") {
            await recordBestEffort(
              "auto_capture_contradiction",
              {
                session: sid,
                trigger,
                type: c.type,
                scope: redactSecrets(c.scope),
                reason: "claim_contradicts_tree",
                where: claim.ref ?? "",
                matched: claim.claim ?? "",
                ...(modelTag ? { model: modelTag } : {}),
              },
              false,
              sid,
              captureGate.evidenceContext,
            );
            continue;
          }
          // Verified-tier writer: an agreed numeric claim also
          // earns a render-time premise certificate — the engine materialises
          // the check script (catalog: numeric-claim) and the row carries its
          // store-relative reference. A claim outside the catalog keeps the
          // row plain; the write choke point validates whatever rides through.
          const premiseCert = materializePremiseCertificate(
            claimRepoDir,
            claim,
          );
          const original = c.original;
          // Capture-time file keys (POC): the files this session touched,
          // snapshotted at pass submission. Deterministic — never a model claim.
          const durable: string[] = [];
          let outcome: Awaited<ReturnType<typeof runWriteGate>>;
          try {
            outcome = await runWriteGate(
              quarantineCandidate({
                type: c.type,
                scope: c.scope,
                content: c.content,
                ...(c.status ? { status: c.status } : {}),
                ...(c.kw ? { kw: c.kw } : {}),
                ...(submittedFiles.length ? { files: submittedFiles } : {}),
                ...(c.ref ? { ref: c.ref } : {}),
                ...(c.claim ? { claim: c.claim } : {}),
                ...(c.klass ? { klass: c.klass } : {}),
                // Verified verbatim utterance (see quoteHay above): injection
                // renders it so the user's exact words ride the next session's
                // request bytes.
                ...(original ? { original } : {}),
                ...(premiseCert ? { verify: premiseCert } : {}),
                tags: [
                  AUTO_CAPTURE_TAG,
                  // the ONE case that earns `[code-checked]` — an inferred
                  // numeric claim that agreed with the tree. Absent everywhere
                  // else, which is what makes `[unverified]` mean something
                  // instead of decorate everything.
                  ...(verdict === "agrees" ? [CODE_CHECKED_TAG] : []),
                  ...(trigger === "compaction" ? [CAPTURE_COMPACT_TAG] : []),
                  ...(c.guided ? [USER_GUIDED_TAG] : []),
                ],
              }),
              { ...captureGate, durable },
            );
          } catch (err) {
            writeFailed = true;
            // A refused write must not disappear into the hook's fail-soft
            // wrapper. Preserve any earlier gate retirements in the receipt.
            await recordBestEffort(
              durable.length ? "auto_capture_partial" : "auto_capture_refused",
              {
                session: sid,
                trigger,
                type: c.type,
                scope: redactSecrets(c.scope),
                reason: String(err),
                retired: durable.join(",") || undefined,
                model: modelTag,
              },
              false,
              sid,
              captureGate.evidenceContext,
            );
            continue;
          }
          await recordBestEffort(
            trigger === "compaction"
              ? `auto_capture_compaction_${outcome.action}`
              : `auto_capture_${outcome.action}`,
            // A blocked credential-shaped scope must not reach the evidence log either.
            // The promoted line also carries the audit fault when the
            // write_promoted line fell (review — capture has no
            // reply to caveat, so this line is the trail's only note).
            {
              session: sid,
              trigger,
              type: c.type,
              scope: redactSecrets(c.scope),
              reason: outcome.reason ?? "",
              audit_error: outcome.evidenceError,
              model: modelTag,
              ...(outcome.action === "promoted" && c.guided
                ? {
                    conflict:
                      c.ref && c.claim && c.klass
                        ? "full"
                        : c.ref || c.claim || c.klass
                          ? "partial"
                          : "absent",
                  }
                : {}),
              // Stage telemetry (mystery 2): the row's identity and guided
              // standing at the moment of storage, so a later L6h miss can be
              // joined to the exact row that did or did not enter the hint
              // channel, and to whether its verbatim quote survived the
              // substring check.
              ...(outcome.action === "promoted" ? { row: outcome.ts } : {}),
              ...(c.guided ? { guided: true } : {}),
              ...(original ? { orig: true } : {}),
            },
            false,
            sid,
            captureGate.evidenceContext,
          );
          // Fix A (FINDINGS 2026-11-08 §4b): a guided row promoted after a
          // session froze its bytes could never enter the hint lane (bench
          // run 5: capture landed 9 min into pass 2, epoch never moved).
          // Recompute every tracked epoch now, so the next request of each
          // session carries the row. Fail-soft: the row is stored either way,
          // and a later request re-reads the store on its own.
          if (c.guided && outcome.action === "promoted" && onGuidedPromoted) {
            try {
              await onGuidedPromoted(sid);
            } catch {
              /* fail-soft — see above */
            }
          }
        }
        // The scan is visible in the trail. A synchronous tree read must
        // never run every pass with no record that it happened: one line per
        // pass that had candidates, naming how many it saw and what the index
        // read — files, bytes, milliseconds. `candidates` is the denominator
        // that separates a dead matcher from an honest one: `verdicts=0` at
        // `candidates>0`, across passes, is matcher death, and an empty
        // session — no candidates, no line — never produces it. When the
        // index was never built (a pass abandoned before its first
        // candidate), the read fields are zero and `tracked=false` says so.
        if (availableIndex || candidates.length) {
          const scan = availableIndex
            ? availableIndex.scanned()
            : { files: 0, bytes: 0, tracked: false, capped: false };
          await recordBestEffort(
            "auto_capture_scan",
            {
              session: sid,
              trigger,
              candidates: candidates.length,
              files: scan.files,
              bytes: scan.bytes,
              ms: availableMs,
              tracked: scan.tracked,
              capped: scan.capped,
              // `verdicts` counts candidates the check matched, `restatements`
              // candidates refused as restatements. Equal while refusal is the
              // verdict's only consequence; kept apart because they count the
              // check and the store's fate, and a future consequence that is
              // not refusal must not silently reuse the count.
              verdicts: availVerdicts,
              restatements,
              ...(modelTag ? { model: modelTag } : {}),
            },
            false,
            sid,
            captureGate.evidenceContext,
          );
        }
        // Zero candidates has two very different causes, and the split is
        // the JSON decoder's verdict on the first span within the walk that
        // decoded — not a second look at the text. A reply whose span parsed
        // as an array DID answer (the prompt makes a genuine empty the
        // literal `[]`, and an array whose items all fail validation is
        // still an answer); a
        // reply that never decoded ran out of room mid-array, never
        // produced an array, or only closed a prose bracket —
        // `Draft [analysis].`, a Markdown link — that is not JSON, and
        // says nothing about what it would have saved. Record them apart:
        // an honest empty and a truncated pass must not blur into the same
        // line, and a span predicate would blur exactly the bracketed-
        // preamble shape. A response with no text at all is not this
        // guard's case and keeps the empty outcome it always had.
        const lagOutcome =
          candidates.length > 0
            ? "candidates"
            : !text.trim() || decoded
              ? "empty"
              : "unparsed";
        await recordCaptureLagBestEffort(
          sid,
          lagMs,
          lagOutcome,
          captureGate.evidenceContext,
          modelTag,
        );
        // Only an already waiting trigger can retry an unusable answer.
        // Otherwise even a model that always returns prose consumes its window.
        const handled = decoded && !writeFailed;
        if (pass.live?.waiters && !handled) return;
        if (sessionBindingToken(sid) !== binding) return;
        if (captureDelta || captureOnSignal) {
          // A different model can need its own pass over unchanged text.
          // Only a changed live read can replace a newer seed's prefix.
          const preserve = sameRead ? newerSeed : undefined;
          const total = preserve?.msgs ?? readMsgs?.length ?? cursor.msgs;
          advanceCaptureCursor(
            sid,
            total,
            Math.max(turnAtStart, preserve?.turn ?? 0),
            preserve ? preserve.fp : prefixFingerprint(readMsgs, total),
            order,
            handled ? callsTotal : undefined,
          );
        }
        if (handled && pass.live && readMsgs && modelTag) {
          pass.consumed = {
            turn: turns,
            calls: callsTotal,
            model: modelTag,
            messages: readMsgs,
            policy,
            order,
            cursor,
          };
        }
      }

      void (async () => {
        try {
          for await (const event of turnEndEvents(controller.signal)) {
            // The iterator may still yield an event queued before abort.
            if (controller.signal.aborted) break;
            // One event's failure stays that event's failure. The guard covers
            // the whole body, including the receipt that reports a failure,
            // because this loop is the only thing that hands capture every later
            // turn: a throw that reaches it ends auto-capture for the life of
            // the process, and the log that would say so is the thing that
            // broke. Only abort or the subscription ending may leave the loop.
            // Named in the outer scope because the catch reports it: a failure
            // before the id is read has no session to name.
            let sid: string | undefined;
            // Freeze the operation's evidence context before its first await.
            // The catch below runs after the model call, where a
            // `session.moved` may already have re-pointed this session at
            // another repository; resolving it there would stamp the failure
            // receipt of repo A's capture as repo B's evidence.
            let opGate: GateContext | undefined;
            try {
              // The turn-end event reached this subscription. Counted before
              // the session-id and cooldown checks so a delivered-but-cooled event
              // still proves the event arrived — only a zero here means no turn-end
              // event reached this instance, the only case the disposal flush records.
              turnEndSeen++;
              // The arrival receipt: one line per delivered event, written
              // synchronously before any check below can skip it, so a
              // delivered turn never leaves this loop without a trace.
              // `discard` names the loop's own skip (`no_sid`, `cooldown`);
              // `none` means the event proceeded, so a proceeding arrival
              // with no `auto_capture_start` is a cut in the band between
              // this receipt and that line — a named state, not a silence.
              // Sync best-effort like the start receipt: the line must land
              // before the host can cut the handler, and an unwritable log
              // must not cost a pass its model call. The session rides as
              // the context argument so the stamp resolves inside this
              // synchronous stretch, not after an await.
              sid = event.sessionID;
              if (sid === undefined) {
                recordSyncBestEffort("auto_capture_seen", {
                  discard: "no_sid",
                });
                continue;
              }
              setCurrent({ sessionID: sid });
              const now = Date.now();
              if (!captureCooldownPasses("idle", sid, now)) {
                recordSyncBestEffort(
                  "auto_capture_seen",
                  { discard: "cooldown" },
                  true,
                  sid,
                );
                continue; // 5-min cooldown, shared across setups
              }
              recordSyncBestEffort(
                "auto_capture_seen",
                { discard: "none" },
                true,
                sid,
              );
              opGate = bindCapture(sid);
              await track(runPass(sid, "idle", opGate));
            } catch {
              if (controller.signal.aborted) return;
              console.warn(
                "[opencode-self-improvement] auto-capture (idle) hook failed (ignored): capture_threw",
              );
              await recordBestEffort(
                "auto_capture_refused",
                {
                  session: sid ?? "?",
                  trigger: "idle",
                  reason: "capture_threw",
                },
                true,
                sid,
                opGate?.evidenceContext,
              );
            }
          }
        } catch (err) {
          // Teardown is not an anomaly: after cleanup aborted the signal, an
          // iterator ending (returning or throwing) is the contract, not a
          // failure worth a console line.
          if (controller.signal.aborted) return;
          // Without the abort this catch is a subscription that died
          // mid-process: the iterator threw, or a future edit hoists a
          // throwing statement above the inner try. Nothing resubscribes, so
          // auto-capture is dead for the life of the process, and the receipt
          // loop that could say so is dead with it. The console line is the
          // one trace that survives a broken evidence log: a dead
          // subscription names itself there.
          console.warn(
            `[opencode-self-improvement] auto-capture (idle) subscription failed (ignored): ${safeErrorMessage(err)}`,
          );
          subscriptionFailed?.("capture");
        }
      })();
      captureCleanup = async () => {
        // End admission, then await requests, gates and terminal receipts.
        // A request timeout remains measured from request start, not shutdown.
        controller.abort();
        await drainInFlight();
        // Disposal flush: the one capture signal that does not depend on a
        // turn-end event arriving. If an armed instance is disposed having
        // observed no turn-end event and started no pass, record that absence.
        // This line is PREDICTIVE, not observed: on current host versions the
        // turn-end event reaches the subscription in every measured run, and an
        // idle instance restarted between turns produces it too — so it names the
        // state the original report inferred, never an accusation of where a
        // dispatched event went. Best-effort and existence-checked: a disposed
        // instance must not resurrect a store its caller removed (the teardown
        // contract), and a failed heartbeat must never turn cleanup into a
        // throw.
        if (turnEndSeen === 0 && passesStarted === 0) {
          try {
            if (existsSync(evidenceDir()))
              await recordBestEffort(
                "auto_capture_dispose",
                {
                  armed: true,
                  turn_end_events: 0,
                  passes: 0,
                  reason: "no_turn_end_observed",
                  subscribed: `[${host.subscribedEvents.join(",")}]`,
                },
                false,
              );
          } catch (err) {
            // The existence check resolves the store root, and a root this
            // process refuses throws while its argument is being evaluated —
            // so the never-throw bound belongs around the whole heartbeat, not
            // around the write inside it. Disposal of a misconfigured runtime
            // completes; the console line is the trace that the heartbeat
            // itself did not land. It names the refusal up to the mirrored
            // error bound every reported message shares, so a long configured
            // value loses its tail there — the refusal class and the value's
            // opening always survive, the trailing fix instruction may not.
            console.warn(
              `[opencode-self-improvement] auto-capture dispose heartbeat failed (ignored): ${safeErrorMessage(err)}`,
            );
          }
        }
      };

      // The compaction trigger needs no extra subscription: the session
      // compaction hook (registered above) calls through this seam. The
      // cooldown names the trigger, so measuring a compaction capture is
      // not confounded by an idle fire moments before - and lives at
      // module level, so a second setup() cannot double-pay one
      // compaction.
      if (captureOnCompact) {
        onCompactCapture = (sid, messages) => {
          if (controller.signal.aborted) return;
          const now = Date.now();
          if (!captureCooldownPasses("compaction", sid, now)) return; // 5-min cooldown
          // Same freeze as the idle trigger, and for the same reason: sync,
          // before guarded() starts awaiting.
          const opGate = bindCapture(sid);
          return track(
            guarded(
              "session.compaction (auto-capture)",
              () => runPass(sid, "compaction", opGate, messages),
              undefined,
              "capture_failed",
            ),
          );
        };
      }

      // Turn-cadence trigger: one capture pass every `captureEveryNTurns`
      // usage receipts that are new to the session's accounting, per
      // session. No time cooldown: the counter IS the cadence (that is the
      // knob under measurement).
      //
      // The cadence state - counter, seen receipts, active passes - is
      // module-level and shared by every registration, like the cooldown:
      // the host bus delivers each receipt to every live registration, and
      // per-closure state made two registrations strangers (one turn
      // boundary, two identical passes).
      //
      // As in src/status/usage.ts, a cumulative (or message-less) receipt is a
      // session total. The cadence counts each distinct total once per session.
      // A message receipt counts once per messageID, so a streaming update
      // that overwrites its own receipt does not count again. That
      // is what keeps the lifecycle re-emissions of a cumulative snapshot -
      // pi reports the session total at session_start, after every agent
      // loop, at session_tree, and at shutdown - from advancing the
      // cadence without a new request behind them.
      //
      // The per-session in-flight rule suppresses ticks while a pass runs,
      // which absorbs the capture's own generateText usage events while it
      // is in flight, from any registration. A usage event delivered after
      // the pass completes is counted like any other, so at cadence 1 a
      // late event can schedule the next pass; that is the most aggressive
      // setting this knob offers, and the reason the parse above accepts a
      // positive integer and nothing else.
      if (captureEveryNTurns > 0) {
        const isFreshUsage = (sid: string, usage: SessionUsage): boolean => {
          const { seen } = turnCadenceEntry(sid);
          if (usage.cumulative || usage.messageID === undefined) {
            const snapshot = [
              usage.input,
              usage.read,
              usage.write,
              usage.output,
              usage.reasoning ?? "",
            ].join("\u0000");
            // Copies can arrive after newer totals, even after a pass ends.
            // Keep each distinct tuple for the life of this cadence entry.
            // A high-water mark would also drop unseen corrections.
            if (seen.totals.has(snapshot)) return false;
            seen.totals.add(snapshot);
            return true;
          }
          if (seen.messages.has(usage.messageID)) return false;
          seen.messages.add(usage.messageID);
          return true;
        };
        onTurnCapture = (sid, usage) => {
          if (controller.signal.aborted) return;
          // Freshness first, so a stale snapshot never counts even when no
          // pass is in flight, and a fresh one dropped mid-pass (the rule
          // below) does not tick again after the pass. This ordering is also
          // what makes the shared state the single dedupe point for bus
          // delivery: the first registration to handle a receipt marks it
          // seen, and every other registration's copy is not fresh.
          if (!isFreshUsage(sid, usage)) return;
          const entry = turnCadenceEntry(sid);
          if (activeCadence.has(sid)) return;
          entry.count += 1;
          if (entry.count % captureEveryNTurns !== 0) return;
          // Same sync freeze as the other triggers: the gate context is
          // resolved before the first await, so a session move mid-pass
          // cannot re-stamp receipts.
          const opGate = bindCapture(sid);
          turnCadenceState.delete(sid);
          activeCadence.set(sid, entry);
          return track(
            runPass(sid, "turn", opGate).finally(() => {
              if (activeCadence.get(sid) !== entry) return;
              activeCadence.delete(sid);
              rememberIdleCadence(sid, entry);
            }),
          );
        };
      }
    }
  } else if (options.captureOnCompact === true) {
    // autoCapture is the master switch, so an explicit false wins over a
    // compaction trigger that was never turned off.
    console.warn(
      "[opencode-self-improvement] captureOnCompact is on but autoCapture is false; compaction capture stays disabled (autoCapture is the master switch).",
    );
  }
  return { onCompactCapture, onTurnCapture, cleanup: captureCleanup, settings };
}
