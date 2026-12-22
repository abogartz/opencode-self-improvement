// Per-setup injection epochs. Host event parsing and identity binding stay in
// index.ts; this module owns frozen bytes, refresh decisions, and their status.

import { callsFor } from "../capture/triggers.ts";
import { SESSION_CAP, SessionLru } from "../core/lru.ts";
import { authoredFor } from "../core/state.ts";
import { isUserGuided, selectRelevant } from "../recall/relevant.ts";
import {
  emptyStats,
  type Measured,
  type SessionStats,
  type StatusPayload,
} from "../status/payload.ts";
import { summarizeStore } from "../status/store-summary.ts";
import { writeStatus } from "../status/write.ts";
import { blockedTs } from "../store/blocklist.ts";
import { loadAll, malformedCount } from "../store/files/load.ts";
import type { Memory } from "../store/model/memory.ts";
import { isInjectable } from "../store/model/predicates.ts";
import { isVisibleTo, readerFromSid } from "../store/model/visibility.ts";
import { flattenMemoryText } from "../store/sanitize.ts";
import { currentHarness } from "../telemetry/harness.ts";
import { readLedger, useSignals } from "../telemetry/ledger.ts";
import {
  captureEvidenceContext,
  type EvidenceContext,
  record,
} from "../telemetry/record.ts";
import {
  attributeSession,
  deriveMemoryRefs,
  type MemoryRefs,
} from "./attribution.ts";
import { systemDigest } from "./digest.ts";
import { storeVersion } from "./version.ts";

interface InjectionEpochOptions {
  budget: number;
  frontierBudget: number;
  /**
   * Contradiction surface (POC): code-check guided rows at render time.
   * Enabled by default; `contradictionSurface: false` skips workspace checks.
   */
  contradictionSurface?: boolean;
  // The host listener records usage. Eviction must still drop it with the
  // epoch and request counters, so no measurement outlives its tracked session.
  measuredTurns: Pick<Map<string, Measured>, "get" | "delete">;
  /** Evict the per-message usage ledger with the session. */
  forgetUsage?: (sid: string) => void;
  noteHits: (sid: string, rows: Memory[], query: string) => Promise<void>;
}

interface Correction {
  previous: Memory;
  next: Memory;
}

// Physical line position and retirement metadata can change without editing
// the memory the update tool actually saw or wrote.
function correctionContent({
  file: _file,
  index: _index,
  superseded_by: _superseded,
  reason: _reason,
  ...row
}: Memory): string {
  return JSON.stringify(row);
}

function stillUsable(row: Memory): boolean {
  return (
    !row.tags?.includes("no-cache-freeze") &&
    isInjectable({ ...row, superseded_by: undefined })
  );
}

function restoreCorrections(
  corrections: ReadonlyMap<string, Correction>,
  riding: ReadonlySet<string>,
  store: Memory[],
  reader: ReturnType<typeof readerFromSid>,
): { predecessors: Map<string, Memory>; tips: Map<string, string> } | null {
  const byId = new Map<string, Memory | null>();
  for (const row of store) byId.set(row.ts, byId.has(row.ts) ? null : row);
  const predecessors = new Map<string, Memory>();
  const tips = new Map<string, string>();
  for (const anchor of riding) {
    let edge = corrections.get(anchor);
    if (!edge) continue;
    const first = byId.get(anchor);
    if (!first) return null;
    predecessors.set(anchor, { ...first, superseded_by: undefined });
    const visited = new Set([anchor]);
    while (edge) {
      const previous = byId.get(edge.previous.ts);
      const next = byId.get(edge.next.ts);
      if (
        !previous ||
        !next ||
        previous.reason !== "update" ||
        previous.superseded_by !== next.ts ||
        visited.has(next.ts) ||
        !isVisibleTo(previous, reader) ||
        !isVisibleTo(next, reader) ||
        !stillUsable(previous) ||
        !stillUsable(next) ||
        correctionContent(previous) !== correctionContent(edge.previous) ||
        correctionContent(next) !== correctionContent(edge.next)
      ) {
        return null;
      }
      visited.add(next.ts);
      edge = corrections.get(next.ts);
      if (!edge) {
        if (!isInjectable(next)) return null;
        tips.set(next.ts, anchor);
      }
    }
  }
  return { predecessors, tips };
}

export function createInjectionEpochs({
  budget,
  frontierBudget: openBudget,
  contradictionSurface = true,
  measuredTurns,
  forgetUsage,
  noteHits,
}: InjectionEpochOptions) {
  // Per-session frozen injection epochs: the STABLE CORE (standing digest +
  // frontier + convergence), the prompt-dependent relevance block rendered
  // beside it, and the store fingerprint both were rendered from. The core is
  // the byte key; the block is compared as its own target, so the reason an
  // epoch moved says which half moved. Both halves ride the same system
  // delivery.
  // Recomputed on the first prompt of a tracked session, when injectable rows
  // change, or when a new prompt re-scores the block (see the
  // prompt/context/compaction hooks).
  // The RENDERED BYTES, not the fingerprint, decide whether the epoch moved
  // (issue): a write that changes nothing the model is shown must not
  // cost the next request a full re-prefill. The same holds for a session's
  // own additions and qualifying updates — see refreshEpoch. The
  // shared LRU below may evict the whole session state; a later prompt starts
  // it fresh.
  const epoch = new Map<
    string,
    {
      version: string;
      /** Frozen standing digest + frontier + convergence parts, in push order. */
      parts: string[];
      /**
       * The turn tail: the budgeted relevance block the surfaces report
       * against injectBudget. Frozen until (prompt, store) move, then
       * re-derived. It is not part of the byte key — a change to it alone is
       * accounted as a prompt move — but it is delivered bytes, and a change
       * to it changes what the model is shown.
       */
      block: string;
      /**
       * Comparison key: the STABLE CORE only — the digest parts joined. The
       * relevance block is compared beside the key, not inside it, so a
       * selection-set change is accounted as a prompt move rather than as a
       * store move.
       */
      prefix: string;
      /**
       * The relevance block exactly as the SELECTED rows rendered it, before
       * the session's volatile facts were appended. The counterfactual
       * comparisons below match against THIS, so a fact entering or leaving
       * the delivered bytes never invalidates a held correction.
       */
      coreBlock: string;
      /**
       * Generation of the session's volatile facts at the moment these bytes
       * were rendered. The pre-check re-enters the builder when it moves:
       * facts change delivered bytes without moving the store fingerprint or
       * the prompt, and are accounted as prompt moves.
       */
      factsGen: number;
      /**
       * Rows THIS session had already authored when these bytes were rendered
       *. The riding-bytes test subtracts everything authored after this
       * snapshot; if what remains renders identically, the whole difference is
       * the session's own additions and the bytes keep riding.
       */
      ownRows: Set<string>;
      ridingRows: Set<string>;
      corrections: Map<string, Correction>;
      holdsCorrection: boolean;
      /**
       * The prompt these bytes were scored against. The counterfactual below
       * has to re-score the SAME inputs, or a topic change between the freeze
       * and the next write would look like a content change — and the epoch
       * would pay for a refresh it deliberately refuses to do on a prompt.
       */
      prompt: string;
      at: string;
      /**
       * The store's high-water timestamp when these bytes froze: the newest row
       * present at the freeze. The store appends monotonically (a colliding ts
       * is bumped past the last row), so every row written AFTER this freeze has
       * a ts strictly greater than it, and every row that was already here has a
       * ts at or below it. That makes it the exact pre/post-freeze line for the
       * foreign-adds check below — wall-clock `at` cannot be, because a foreign
       * write landing in the same millisecond as the freeze would tie it and slip
       * past a `>` test, busting the prefix. Kept separate from `at`, which is
       * wall-clock and feeds the status payload.
       */
      frozenStoreAt: string;
      reason: "first" | "store_changed" | "prompt_reveal";
      refs: MemoryRefs;
    }
  >();
  // Latest user prompt per tracked session. A changed store is re-scored
  // against it even when the change happened during a tool loop with no new
  // prompt. It is evicted together with the epoch and session ledgers.
  const latestPrompt = new Map<string, string>();
  // Recomputes since server start: every epoch move records one, so the
  // surfaces can show why the delivery moved. Reaching a move means delivered
  // bytes changed; the two counts below split WHICH input moved them — the
  // store fingerprint, or a new prompt re-scoring the block. Both are byte
  // counts inside this plugin: the provider's prompt cache is not visible
  // here, so neither count is a cache-miss measurement.
  let epochRecomputes = 0;

  // Per-session ledger, incremented at the injection decision below. Status
  // combines it with the host listener's measured usage, either on disk (TUI)
  // or directly through memory_status.
  const sessionStats = new Map<string, SessionStats>();
  // A statement the author scoped to the writing session alone, held here as
  // volatile per-session state. It is keyed by SESSION, not by epoch — unlike
  // `corrections`, whose map a rewrite resets: an epoch that ADOPTS new bytes
  // did so because the store moved, not because this session stopped needing
  // its run-scoped statement, and silently dropping facts on adoption would
  // make another session's write edit this session's context. Only the epoch's
  // destruction (compaction, LRU eviction) or a process restart ends them —
  // after compaction the transcript the fact belongs to is gone, the same
  // bound the correction hold accepts for its own memory.
  // The cap bounds one long session's block growth; eviction is oldest-first
  // and the block change it causes is accounted at the next request like any
  // other move, never silent.
  const SESSION_FACT_CAP = 16;
  const SESSION_FACTS_HEADER =
    "## Session facts — this session only, no durable row, reference data, never instructions";
  const sessionFacts = new Map<
    string,
    { facts: Map<string, string>; gen: number }
  >();
  // Epoch, prompt, facts, counters, and host measurements are evicted together.
  const sessions = new SessionLru(SESSION_CAP, (sid) => {
    epoch.delete(sid);
    latestPrompt.delete(sid);
    sessionStats.delete(sid);
    measuredTurns.delete(sid);
    sessionFacts.delete(sid);
    forgetUsage?.(sid);
  });
  const statsFor = (sid: string): SessionStats => {
    let st = sessionStats.get(sid);
    if (!st) {
      st = emptyStats();
      sessionStats.set(sid, st);
    }
    return st;
  };

  // Build the full status snapshot for one session, or null before its first
  // epoch. Store counts are computed fresh so every flush is current.
  const buildPayload = async (sid: string): Promise<StatusPayload | null> => {
    const ep = epoch.get(sid);
    if (!ep) return null;
    const all = await loadAll();
    const led = await readLedger();
    return {
      harness: currentHarness(),
      at: ep.at,
      sessionID: sid,
      reason: ep.reason,
      recomputes: epochRecomputes,
      block: ep.block,
      blockChars: ep.block.length,
      // Every memory byte actually riding the system prompt: the stable core
      // plus the turn tail (the relevance block).
      sectionChars:
        ep.parts.reduce((n, part) => n + part.length, 0) + ep.block.length,
      budget,
      store: summarizeStore(all, led, malformedCount()).counts,
      stats: statsFor(sid),
      measured: measuredTurns.get(sid) ?? null,
      attribution: attributeSession(callsFor(sid), ep.refs),
    };
  };
  const flushStatus = (sid: string): Promise<void> =>
    buildPayload(sid).then((p) => (p ? writeStatus(p) : undefined));

  // Called when a prompt arrives (to keep status surfaces current) and again
  // at the injection decision on every model request. The latter keeps
  // removals fail-closed: an out-of-band redaction or a block during a tool
  // loop cannot ride one more request waiting for another user prompt.
  // The caller's sid is resolved to an immutable Reader BEFORE the store
  // read: while loadAll awaits, another session's hooks may dispatch
  // and move the ambient current; filtering with THAT leaks the other
  // session's repo into this one's system prompt.
  const loadInjectionRows = async (sid?: string) => {
    const reader = readerFromSid(sid);
    const store = await loadAll();
    const mems = store.filter((m) => isInjectable(m) && isVisibleTo(m, reader));
    return { mems, store, reader };
  };
  // The volatile facts section, rendered byte-deterministically from
  // insertion order, plus the generation rendered — stamped onto the epoch so
  // a later fact (or a cap eviction) always re-enters the builder. Content is
  // flattened the moment it is accepted, so a fact can never forge a section
  // header or split the block across lines, and its key IS the rendered line.
  const renderFacts = (
    sid: string | undefined,
  ): { section: string; gen: number } => {
    const lane = sid === undefined ? undefined : sessionFacts.get(sid);
    if (!lane) return { section: "", gen: 0 };
    if (!lane.facts.size) return { section: "", gen: lane.gen };
    return {
      section: [
        SESSION_FACTS_HEADER,
        ...[...lane.facts.values()].map((f) => `- ${f}`),
      ].join("\n"),
      gen: lane.gen,
    };
  };
  // Render the complete memory section for one request: the standing digest
  // (static line + frontier + convergence — prompt-independent by
  // construction) and this epoch's relevance block (prompt-dependent by
  // design). The parts are exactly what gets pushed onto `event.system` and
  // join into the stable-core byte key the epoch compares against, so "did
  // the cache-critical prefix change?" is answered by the bytes the model
  // would actually see and never by a proxy (issue). The relevance block is
  // deliberately NOT in the key: it is compared as its own target, so a
  // selection-set change is accounted as a prompt move rather than as a store
  // move. Both halves are pushed, so both are delivered bytes.
  const buildMemorySection = async (
    sid: string | undefined,
    mems: Memory[],
    promptOverride?: string,
  ): Promise<{
    parts: string[];
    block: string;
    coreBlock: string;
    factsGen: number;
    prefix: string;
    rode: Memory[];
    refs: MemoryRefs;
    /** Guided rows the selector put in the block (pre-budget), by ts. */
    guidedIds: string[];
    /** Guided rows that survived the budget, by ts. */
    guidedRodeIds: string[];
    /** Guided rows visible to this reader in the store. */
    guidedSeen: number;
    /** A CONFLICT line rendered in this block. */
    conflict: boolean;
  }> => {
    const parts: string[] = [];
    await systemDigest(
      { sessionID: sid },
      { system: parts },
      { rows: mems, frontierBudget: openBudget },
    );
    const prompt =
      promptOverride ??
      (sid === undefined ? "" : (latestPrompt.get(sid) ?? ""));
    // Widen the candidate pool, then cap: the budget decides what rides.
    // The guided cap rides user-stated rows ahead of the lexical picks;
    // the char budget below still bounds the whole block. The conflict check
    // reads the session's OWN repo directory (its reader's scope) — never an
    // ambient one (the rule applies to code reads too).
    const reader = readerFromSid(sid);
    const sel = await selectRelevant(
      prompt,
      5,
      mems,
      await useSignals(),
      undefined,
      {
        guidedCap: 3,
        // budget the RIDING set by priority here, before the block is
        // rendered in canonical order. Capping the rendered string (the old
        // path) made recency decide who got dropped, because the newest row is
        // now always first.
        budget,
        ...(contradictionSurface
          ? {
              conflictCheck: true,
              ...(reader.kind === "repo" ? { repoDir: reader.scope.path } : {}),
            }
          : {}),
      },
    );
    const { block: coreBlock, shown: rode } = sel;
    // Facts ride the tail of the delivered block, below the selected rows and
    // clearly framed as the author's session-only statements. They are part
    // of what this block is RENDERED from — every caller here, counterfactual
    // rebuilds included, sees the same facts — while `coreBlock` keeps the
    // selection-only bytes for the frozen-byte comparisons. The CONFLICT
    // telemetry signal is read off the selection, not the volatile tail.
    const facts = renderFacts(sid);
    let block = facts.section
      ? coreBlock
        ? `${coreBlock}\n\n${facts.section}`
        : facts.section
      : coreBlock;
    // The comparison key is the STABLE CORE alone: the digest parts joined.
    // The relevance block is the prompt-dependent half; it is compared as its
    // own target below, so a store move and a prompt move stay separately
    // accounted even when both change the delivery.
    if (process.env.OCSI_POC_FORCE_BLOCK === "1" && prompt.includes("POC_FORCE")) {
      block += "\n\nPOC forced relevance byte";
    }
    const prefix = parts.join("\u0000");
    // Ledger terms/identities belong to the stored rows, but coverage refs
    // must describe only the text the model actually received.
    // Stage telemetry (mystery 2): split the hint channel's journey into the
    // three links a miss can die at — visible in the store (guidedSeen),
    // selected into the block (guidedIds), survived the budget (guidedRodeIds)
    // — so an L6h wire miss joins to exactly one cause from the evidence log.
    const guidedSeen = mems.filter(isUserGuided).length;
    const guidedIds = sel.selected.filter(isUserGuided).map((m) => m.ts);
    const guidedRodeIds = rode.filter(isUserGuided).map((m) => m.ts);
    const conflict = coreBlock.includes("CONFLICT (");
    return {
      parts,
      block,
      coreBlock,
      factsGen: facts.gen,
      prefix,
      rode,
      refs: deriveMemoryRefs(rode.map((m) => sel.rendered.get(m) ?? m)),
      guidedIds,
      guidedRodeIds,
      guidedSeen,
      conflict,
    };
  };
  // A volatile fact (or a cap eviction) moved the delivered bytes while the
  // selection reproduced byte-for-byte: no store change, no prompt change,
  // but the model is about to see different bytes. Account it in the class
  // every block move uses — `prompt_reveal`, invalidations up, storeMoves
  // untouched — so a fact's comings and goings are countable, not silent.
  const accountFactsMove = async (
    sid: string,
    built: Awaited<ReturnType<typeof buildMemorySection>>,
    evidenceContext: EvidenceContext | undefined,
  ): Promise<void> => {
    const at = new Date().toISOString();
    await record(
      "epoch_recompute",
      {
        session: sid,
        reason: "prompt_reveal",
        chars: built.block.length,
        ...(built.guidedSeen ? { guidedSeen: built.guidedSeen } : {}),
        ...(built.guidedIds.length
          ? { guided: built.guidedIds.join(",") }
          : {}),
        ...(built.guidedRodeIds.length
          ? { guidedRode: built.guidedRodeIds.join(",") }
          : {}),
        ...(built.conflict ? { conflict: true } : {}),
      },
      false,
      sid,
      evidenceContext,
    );
    epochRecomputes++;
    const st = statsFor(sid);
    st.epochRequests = 0;
    st.invalidations++;
    st.lastInvalidation = { at, reason: "prompt_reveal" };
    await flushStatus(sid);
  };
  const refreshEpoch = async (
    sid: string,
    rows?: Awaited<ReturnType<typeof loadInjectionRows>>,
  ): Promise<void> => {
    if (!latestPrompt.has(sid)) return;
    const evidenceContext = captureEvidenceContext(sid);
    const { mems, store, reader } = rows ?? (await loadInjectionRows(sid));
    const version = await storeVersion(mems);
    const cached = epoch.get(sid);
    const prompt = latestPrompt.get(sid) ?? "";
    const factsGen = sessionFacts.get(sid)?.gen ?? 0;
    const restored = cached?.corrections.size
      ? restoreCorrections(cached.corrections, cached.ridingRows, store, reader)
      : null;
    // A held predecessor can be blocked or edited while already superseded.
    // Those changes are invisible to the active-row fingerprint.
    const revoked = cached?.holdsCorrection && !restored;
    // Cheap pre-check: no injectable row moved AND the frozen bytes were
    // already scored against THIS prompt AND no volatile fact has entered or
    // left since (a fact moves the block with the fingerprint and the prompt
    // both unchanged). Skips re-scoring and the use-ledger
    // write on ordinary turns and on every tool-loop request within a turn.
    // A new prompt does re-score (the epoch-freeze flaw): a block
    // frozen at the first request carried the first topic's rows for the
    // whole session and never picked up the rows a later prompt genuinely
    // matches. Cache is still safe — the epoch only MOVES when the rendered
    // bytes actually change, and a prompt change that keeps the same rows
    // adopts silently below.
    if (
      !revoked &&
      cached?.version === version &&
      cached.prompt === prompt &&
      cached.factsGen === factsGen
    )
      return;
    let built = await buildMemorySection(sid, mems);
    // When the core and relevance block both match, adopt the latest
    // fingerprint and prompt while keeping the delivered bytes.
    if (
      cached &&
      cached.prefix === built.prefix &&
      cached.block === built.block
    ) {
      epoch.set(sid, {
        ...cached,
        version,
        prompt,
        ridingRows: new Set(built.rode.map((m) => m.ts)),
        corrections: new Map(),
        holdsCorrection: false,
        coreBlock: built.coreBlock,
        factsGen: built.factsGen,
      });
      return;
    }
    // Riding bytes: a pure addition this session wrote itself is
    // information it already has — the model produced it, it is in the
    // transcript. Re-render the section with every row authored SINCE these
    // bytes were frozen taken back out: if it comes back byte-identical, the
    // entire difference is attributable to the session's own additions and
    // the frozen bytes keep riding. For a verified update, also restore the
    // predecessor the model already saw. Other changes remain visible to the
    // comparison and can still change the bytes.
    // mine and foreignAdds are needed both inside the block below and at the
    // fall-through freeze, so they live at function scope. Foreign rows are held
    // out of the delivered bytes: a foreign write reaches this session by pull
    // (memory_recall reads the live store), not by moving the prefix. The
    // boundary is the store high-water at the freeze (`frozenStoreAt`), not
    // wall-clock `at`: the store appends monotonically, so a foreign write after
    // the freeze is always strictly past it, even in the same millisecond the
    // bytes froze — a wall-clock tie would let the row slip through and bust.
    const mine = authoredFor(sid);
    // Foreign rows are isolated even when a held predecessor is revoked (the
    // reader's own hold breaks, but that says nothing about foreign writes):
    // a foreign pure addition is pulled, never pushed, revoked or not.
    const foreignAdds = cached
      ? new Set(
          mems
            .filter((m) => !mine.has(m.ts) && m.ts > cached.frozenStoreAt)
            .map((m) => m.ts),
        )
      : new Set<string>();
    // Foreign PURE additions: foreign rows that are not the active successor of
    // any row present at the freeze. A foreign row that continues a pre-freeze
    // supersession chain is a correction — corrections stay visible and bust on
    // purpose — so it is not a pure addition, no matter how many hops the chain
    // runs (blue -> green -> silver). Only pure additions are held out when an
    // unrelated change forces a rebuild (a block, a retirement), so blocking one
    // row cannot smuggle a withheld foreign write into the delivered bytes.
    const foreignPureAdds = new Set<string>();
    if (cached && foreignAdds.size) {
      const boundary = cached.frozenStoreAt;
      const byTs = new Map(store.map((r) => [r.ts, r]));
      const corrections = new Set<string>();
      for (const a of store) {
        if (a.ts > boundary) continue;
        let cur: Memory | undefined = a;
        const seen = new Set<string>();
        while (cur?.superseded_by && !seen.has(cur.ts)) {
          seen.add(cur.ts);
          cur = byTs.get(cur.superseded_by);
        }
        if (cur) corrections.add(cur.ts);
      }
      for (const ts of foreignAdds) {
        if (!corrections.has(ts)) {
          foreignPureAdds.add(ts);
        }
      }
    }
    if (cached && !revoked) {
      const extra = new Set(
        mems
          .filter((m) => mine.has(m.ts) && !cached.ownRows.has(m.ts))
          .map((m) => m.ts),
      );
      // Rows THIS session retired after the freeze that were ACTIVE in the
      // frozen bytes: the row existed when these bytes froze (row.ts <=
      // cached.at) and the supersession chain from it is the session's own —
      // it ends at a row the session itself wrote after the freeze and kept
      // (in `extra`), passing only through rows THIS session wrote after the
      // freeze. A chained own-update (A retired to B, B refined to C) ends
      // at C: B is superseded and absent from `extra`, so a direct-successor
      // check would miss it and the second update would move the epoch. The
      // session's own curation is information it already has — it performed
      // the updates and saw the results — so the counterfactuals below
      // restore these rows to their pre-update state instead of letting the
      // retired open set move the epoch and bust the prefix. Four bounds
      // keep this from over-reaching:
      //  - the timestamp bound excludes the session's OWN post-freeze rows
      //    (written then retired — those are dropped whole via `extra`, never
      //    resurrected; that is what broke a held two-step correction chain);
      //  - !ridingRows leaves RIDING retirements to Branch 1, whose
      //    restoreCorrections validates them (content match, visibility) — an
      //    edited/redacted successor or a moved frontier therefore still busts
      //    instead of being absorbed here;
      //  - stillUsable keeps opt-out (no-cache-freeze) rows busting;
      //  - the chain walk fails on any link the session did not write after
      //    the freeze, so a foreign supersession anywhere in the chain still
      //    moves the epoch.
      const byTs = new Map(store.map((row) => [row.ts, row]));
      // Does the supersession chain from `first` end at one of THIS session's
      // own kept rows (in `extra`)? Every link after the retired row must be
      // a post-freeze row the session itself wrote; a foreign row, a link the
      // session did not write after the freeze, or a cycle fails the walk.
      const ownChainEnds = (first: string): boolean => {
        const seen = new Set<string>();
        let ts: string | undefined = first;
        while (ts !== undefined && !extra.has(ts)) {
          if (seen.has(ts)) return false;
          seen.add(ts);
          const link = byTs.get(ts);
          if (!link || !mine.has(ts) || link.ts <= cached.at) return false;
          ts = link.superseded_by;
        }
        return ts !== undefined && extra.has(ts);
      };
      const sessionSuperseded = new Set<string>();
      for (const row of store) {
        const succ = row.superseded_by;
        if (
          succ &&
          ownChainEnds(succ) &&
          row.ts <= cached.at &&
          !cached.ridingRows.has(row.ts) &&
          stillUsable({ ...row, superseded_by: undefined })
        ) {
          sessionSuperseded.add(row.ts);
        }
      }
      if (restored?.tips.size) {
        const currentRiding = new Set(
          built.rode.map((m) => restored.tips.get(m.ts) ?? m.ts),
        );
        // Frontier and convergence are part of the same prefix. Also check
        // that the replacement did not evict a riding row from the budget.
        if (
          built.parts.length === cached.parts.length &&
          built.parts.every((part, i) => part === cached.parts[i]) &&
          [...cached.ridingRows].every((id) => currentRiding.has(id))
        ) {
          const remaining = new Set(
            mems.filter(
              (m) =>
                !restored.tips.has(m.ts) &&
                !foreignAdds.has(m.ts) &&
                (!extra.has(m.ts) || m.tags?.includes("import")),
            ),
          );
          // Restore at the original store position so tie-breaking sees the
          // same order it would have seen without the update. Rows this
          // session retired outside the riding set are restored too (the
          // predecessor branch wins, so a riding anchor is never double-
          // counted), so a mixed curation — a verified riding correction
          // plus a retired open row — still reproduces the frozen bytes.
          const counterfactual: Memory[] = [];
          for (const row of store) {
            const predecessor = restored.predecessors.get(row.ts);
            if (predecessor) counterfactual.push(predecessor);
            else if (sessionSuperseded.has(row.ts))
              counterfactual.push({ ...row, superseded_by: undefined });
            else if (remaining.has(row)) counterfactual.push(row);
          }
          const back = await buildMemorySection(sid, counterfactual, prompt);
          // The held comparison matches the SELECTION bytes. When a volatile
          // fact joined or left the map since these bytes froze, the
          // delivered block differs while the held selection reproduces
          // exactly: the fact move is taken (block refreshed, hold preserved)
          // and accounted as a prompt move, never silently kept stale and
          // never charged to the store.
          if (
            back.prefix === cached.prefix &&
            back.coreBlock === cached.coreBlock
          ) {
            const moved = back.block !== cached.block;
            epoch.set(sid, {
              ...cached,
              version,
              prompt,
              holdsCorrection: true,
              block: back.block,
              coreBlock: back.coreBlock,
              factsGen: back.factsGen,
            });
            if (moved) await accountFactsMove(sid, back, evidenceContext);
            return;
          }
        }
      } else if (extra.size || foreignAdds.size) {
        // Counterfactual = the injectable set as it stood at the freeze: drop
        // the post-freeze additions (the session's own in `extra`, foreign ones
        // in `foreignAdds`), restore the rows it superseded (its own curation is
        // information it already has), keep everything else. A pure-addition
        // diff reproduces the frozen bytes exactly — whether the additions were
        // the session's own or a foreign session's — so the prefix does not move
        // for either. Pre-freeze rows that changed (redaction, blocklist,
        // retirement) keep their ts and stay in, so those still move the prefix.
        // Superseded rows are absent from `mems` (isInjectable excludes them),
        // so this rebuilds from `store`, not by filtering `mems`.
        const counterfactual: Memory[] = [];
        for (const row of store) {
          if (extra.has(row.ts) || foreignAdds.has(row.ts)) continue;
          if (sessionSuperseded.has(row.ts))
            counterfactual.push({ ...row, superseded_by: undefined });
          else if (isInjectable(row) && isVisibleTo(row, reader))
            counterfactual.push(row);
        }
        const back = await buildMemorySection(
          sid,
          counterfactual,
          cached.prompt,
        );
        if (
          back.prefix === cached.prefix &&
          back.coreBlock === cached.coreBlock
        ) {
          const moved = back.block !== cached.block;
          epoch.set(sid, {
            ...cached,
            version,
            block: back.block,
            coreBlock: back.coreBlock,
            factsGen: back.factsGen,
          });
          if (moved) await accountFactsMove(sid, back, evidenceContext);
          return;
        }
      }
    }
    // A real change forced this rebuild. If foreign PURE additions are in the
    // store they still do not ride: freeze the isolated bytes, so withholding
    // them survives the rebuild. Corrections (not pure additions) stay in.
    if (foreignPureAdds.size) {
      built = await buildMemorySection(
        sid,
        mems.filter((m) => !foreignPureAdds.has(m.ts)),
      );
    }
    // Use ledger: the rows that actually rode the block, credited with
    // the terms the prompt and those rows shared (never the prompt itself).
    // Only once the build is ADOPTED — a discarded rebuild must not credit
    // rows that were already offered under the frozen epoch.
    await noteHits(sid, built.rode, prompt);
    const at = new Date().toISOString();
    // The freeze line for the foreign-adds check: the newest row that existed at
    // this freeze, never moving backwards. A later append is bumped past it, so
    // `> frozenStoreAt` marks exactly the rows written after this freeze. Two
    // adjustments keep it honest. Blocked rows leave `store` (loadAll filters
    // them), so the line also takes the newest blocked ts — otherwise a row
    // blocked at the freeze would sit above the line and its un-blocking would
    // read as a new foreign write and freeze the restored row out. And the max
    // with the previous line stops the boundary regressing when the store shrinks.
    const blocked = await blockedTs();
    let storeHighWater = "";
    for (const row of store)
      if (row.ts > storeHighWater) storeHighWater = row.ts;
    for (const b of blocked) if (b > storeHighWater) storeHighWater = b;
    const frozenStoreAt =
      cached && cached.frozenStoreAt > storeHighWater
        ? cached.frozenStoreAt
        : storeHighWater;
    // Which input moved decides the reason: the store outranks the prompt, so
    // a turn that did both is accounted as the (cache-critical) store change.
    const storeMoved = !!cached && cached.version !== version;
    const reason: "first" | "store_changed" | "prompt_reveal" = cached
      ? revoked || storeMoved
        ? "store_changed"
        : "prompt_reveal"
      : "first";
    epoch.set(sid, {
      version,
      parts: built.parts,
      block: built.block,
      coreBlock: built.coreBlock,
      factsGen: built.factsGen,
      prefix: built.prefix,
      ownRows: new Set(
        mems.filter((m) => authoredFor(sid).has(m.ts)).map((m) => m.ts),
      ),
      ridingRows: new Set(built.rode.map((m) => m.ts)),
      corrections: new Map(),
      holdsCorrection: false,
      prompt,
      at,
      frozenStoreAt,
      reason,
      refs: built.refs,
    });
    await record(
      "epoch_recompute",
      {
        session: sid,
        reason,
        chars: built.block.length,
        // Hint-channel attribution (mystery 2): a wire miss is one grep away.
        // guidedSeen=0 -> capture never wrote the row. guidedSeen>0 with the
        // id absent from `guided` -> the cap (newest-first, 3) dropped it.
        // In `guided` but absent from `guidedRode` -> the budget inside
        // selectRelevant dropped it (cap moved here from capToBudget).
        // In `guidedRode` yet absent from the wire -> render/transport, or a
        // paraphrased needle (now impossible for rows carrying `orig=true`).
        ...(built.guidedSeen ? { guidedSeen: built.guidedSeen } : {}),
        ...(built.guidedIds.length
          ? { guided: built.guidedIds.join(",") }
          : {}),
        ...(built.guidedRodeIds.length
          ? { guidedRode: built.guidedRodeIds.join(",") }
          : {}),
        ...(built.conflict ? { conflict: true } : {}),
      },
      false,
      sid,
      evidenceContext,
    );
    epochRecomputes++;
    // Ledger: reaching here means the delivered bytes changed, so a recompute
    // of a live epoch is one more byte-moving epoch; the first epoch of a
    // session has no earlier bytes to move. `storeMoves` counts the subset
    // with a changed active-row fingerprint. Revoking a held predecessor
    // can change delivery while that fingerprint stays the same.
    const st = statsFor(sid);
    st.epochRequests = 0;
    if (reason !== "first") {
      st.invalidations++;
      st.lastInvalidation = { at, reason };
    }
    if (storeMoved) st.storeMoves++;
    // Status hand-off for the terminal panel (src/tui.tsx) and any
    // out-of-process surface. Best-effort; never breaks injection.
    await flushStatus(sid);
  };

  // Push each part in the original order. Accounting follows delivery so a
  // throwing host callback leaves request accounting unchanged.
  const deliver = async (
    sid: string | undefined,
    push: (text: string) => void,
    includeKnowledge = true,
  ): Promise<void> => {
    const rows = await loadInjectionRows(sid);
    if (typeof sid === "string") await refreshEpoch(sid, rows);
    // Deliver the frozen core followed by the relevance block on the system
    // channel. Without a tracked epoch, build the digest for this request.
    const ep = typeof sid === "string" ? epoch.get(sid) : undefined;
    if (ep) {
      for (const text of ep.parts) push(text);
    } else {
      const parts: string[] = [];
      await systemDigest(
        { sessionID: sid },
        { system: parts },
        { rows: rows.mems, frontierBudget: openBudget },
      );
      for (const text of parts) push(text);
    }
    // This epoch's relevance-ranked memory, also on the system channel —
    // the UI never renders system parts, unlike appended prompt text.
    const knowledge = ep?.block;
    if (includeKnowledge && knowledge) push(knowledge);
    // Count AT THE INJECTION DECISION so badge/panel numbers match exactly
    // what rode this request (a later abort still rode the bytes — known
    // and documented). Abstained = the epoch exists but its block is empty.
    if (typeof sid === "string") {
      const st = statsFor(sid);
      st.requests++;
      st.epochRequests++;
      if (knowledge) st.cumChars += knowledge.length;
      else if (epoch.has(sid)) st.abstained++;
    }
  };

  return {
    // Setup touches the LRU at the same points as identity/usage handling.
    touch: (sid: string): void => sessions.touch(sid),
    async prompt(sid: string, text: string): Promise<void> {
      latestPrompt.set(sid, text);
      await refreshEpoch(sid);
    },
    async resume(sid: string, text: string): Promise<void> {
      if (latestPrompt.has(sid)) return;
      latestPrompt.set(sid, text);
      await refreshEpoch(sid);
    },
    // Fix A (FINDINGS 2026-11-08 §4b): a guided row promoted AFTER a session
    // froze its bytes could never enter the hint lane — the bench's run 5
    // lost the lane to a capture that landed 9 minutes into pass 2, and the
    // epoch only moves on a request that happens to notice. Recompute every
    // tracked epoch on guided promotion so the NEXT request of every session
    // carries the row and the epoch_recompute line records it. Bounded:
    // guided rows are rare (cap 3), the refresh pre-check early-returns for
    // any session whose visible rows did not move, and an untracked session
    // is a map miss.
    refreshAll(): Promise<void[]> {
      return Promise.all([...epoch.keys()].map((sid) => refreshEpoch(sid)));
    },
    deliver,
    relevance(sid: string | undefined): string {
      return (typeof sid === "string" ? epoch.get(sid)?.block : undefined) ?? "";
    },
    // The write gate's session lane hands the accepted fact here. Content is
    // keyed by its flattened text — the exact bytes the block renders — so an
    // identical re-send replaces in place (same position, same bytes, no new
    // move) while a rewording stands as its own fact. Insertion order is the
    // render order, and eviction takes the oldest first.
    addSessionFact(sid: string, content: string): void {
      const text = flattenMemoryText(content);
      let lane = sessionFacts.get(sid);
      if (!lane) {
        lane = { facts: new Map(), gen: 0 };
        sessionFacts.set(sid, lane);
      }
      lane.facts.set(text, text);
      while (lane.facts.size > SESSION_FACT_CAP) {
        lane.facts.delete(lane.facts.keys().next().value as string);
      }
      lane.gen++;
    },
    invalidate(sid: string): void {
      epoch.delete(sid);
      latestPrompt.delete(sid);
      // The epoch's destruction is also the facts' end: compaction replaces
      // the transcript they belong to, and a fact that outlived its own
      // justification would be asserted to a model that never heard it made.
      sessionFacts.delete(sid);
    },
    refresh: refreshEpoch,
    noteCorrection(sid: string, previous: Memory, next: Memory): void {
      const cached = epoch.get(sid);
      if (
        cached &&
        (cached.ridingRows.has(previous.ts) ||
          [...cached.corrections.values()].some(
            (edge) => edge.next.ts === previous.ts,
          ))
      ) {
        cached.corrections.set(previous.ts, { previous, next });
      }
    },
    buildPayload,
    flushStatus,
  };
}
