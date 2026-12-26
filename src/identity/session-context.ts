// Per-setup session binding and caller context. Adapters provide normalized
// identities and directory lookups; ownership and lookup ordering stay here.
import type { SessionDirectories, ToolCallContext } from "../host/contracts.ts";
import type { GateContext } from "../gate/gate.ts";
import { captureEvidenceContext, record } from "../telemetry/record.ts";
import { unresolvedWriteMessage } from "../store/files/append.ts";
import { readerFromSid } from "../store/model/visibility.ts";
import { getCurrent } from "../core/state.ts";
import { SESSION_CAP, SessionLru } from "../core/lru.ts";
import {
  writeEvidence,
  hasGateCheck,
  hasEngagement,
} from "../capture/triggers.ts";
import {
  bindSessionProvisional,
  bindSessionStandIn,
  writeTarget,
  sessionDir,
  sessionDirFirm,
  rememberSessionDir,
} from "./repokey.ts";
export function createSessionContext(
  initialDirectories: SessionDirectories,
  {
    instanceDir,
    liveRoot,
    duringRegistration,
  }: {
    instanceDir: string | undefined;
    liveRoot: string;
    duringRegistration?: () => SessionDirectories;
  },
) {
  // A detached method on the same port can still supply a better stand-in
  // than the setup directory. Never wait on it to admit a write.
  const pendingStandIns = new Map<string, Set<Lookup>>();
  const awaitingStandIn = (sid: string) =>
    pendingStandIns.has(sid) && !sessionDirFirm(sid);
  function targetFor(sid?: string): ReturnType<typeof writeTarget> {
    if (sid && awaitingStandIn(sid)) return { ok: false, sid };
    return writeTarget(sid);
  }

  const gateContext = (sid?: string): GateContext => {
    // Every session-scoped member resolves for the CALLER's session when it
    // knows one: capture awaits a model call between setCurrent and
    // persistence, and on a multi-session server the global current moves
    // during that await. Falling back to getCurrent() is exactly today's
    // behavior for callers whose current IS their session (tool hooks).
    const bound = sid ?? getCurrent().sid;
    return {
      sessionID: sid,
      reader: readerFromSid(sid),
      writeAt: targetFor(bound),
      evidenceContext: captureEvidenceContext(sid),
      // NOTE (re-review): this one lookup is intentionally NON-firm — a
      // provisional binding may supply the gate's verification TREE. The
      // tree is where a referenced file is checked to exist, not who the
      // caller is: "as far as the flow can know" is the right confidence
      // level, and a wrong guess fails a code-reference gate loudly rather
      // than leaking across repositories. Identity itself never resolves
      // through here (readers and stamps use the firm-or-provisional split
      // in repokey/memory); do not mistake this for one.
      liveRoot: sessionDir(bound) ?? liveRoot,
      ...writeEvidence(bound),
      hasGateCheck: hasGateCheck(bound),
      hasEngagement: hasEngagement(bound),
    };
  };

  // A durable write needs an OWNER. Reads already fail closed for a
  // session whose repository never resolved — it sees global rows and nothing
  // else — so such a session may not write either: the alternatives were the
  // last setup's repository or an unstamped (hence global) row. This answers
  // at the entry, where the model can be told what to do, and records the
  // refusal so "why is nothing stored" is answerable from memory_evidence.
  // appendMemory throws the same rule at the choke point; the two share one
  // message so they cannot drift.
  const ownerlessWriter = (sid: string | undefined): string | null => {
    const target = targetFor(sid);
    return target.ok ? null : target.sid;
  };

  const refuseOwnerlessWrite = async (
    sid: string,
    op: string,
  ): Promise<{ content: string }> => {
    await record("write_refused", { op }, true, sid);
    return { content: unresolvedWriteMessage(sid) };
  };

  // Identity of a tool call, captured SYNCHRONOUSLY at the tool's entry —
  // the first await of the call comes after this. Adapters supply per-call
  // identity. A legacy caller may omit it only when the before-tool hook set
  // the ambient current immediately before entry, with no intervening await.
  // Never re-read the global after an await to learn who is calling.
  const toolIds = (
    context?: ToolCallContext,
  ): { sid: string; call: string } => {
    const { sessionID: fromCtx, callID: call } = context ?? {};
    // Entry binding: a session this instance has never seen is resolved to
    // THIS workspace (provisional — a firm event/API identity still
    // replaces it), so the tool's reader partitions by the repository the
    // call reached, not by the last setup's module scope.
    if (fromCtx && fromCtx !== "?") {
      bindSessionProvisional(fromCtx, instanceDir);
    }
    return {
      sid: fromCtx ?? getCurrent().sid,
      call: call ?? getCurrent().call,
    };
  };

  // Identity-event race backstop: a resumed session's FIRST turn can write
  // before the subscription has delivered its execution.started, and the
  // module-scope fallback is the last setup instance — possibly another
  // workspace. Bind once from the session context API for unmapped sids —
  // but note host 2.1.4 sends message payloads WITHOUT any location field,
  // so this path is a legacy-shape best-effort; the session-row fallback
  // below is what actually resolves serve-host sessions.
  // One-shot: never overwrites an event-bound entry.
  let directories = initialDirectories;
  // Bumped once registration returns. A host can change its methods, or attach
  // an API behind them, without replacing the port.
  let epoch = 0;
  const liveDirectories = () =>
    epoch === 0 && duringRegistration ? duringRegistration() : directories;
  // At most one read per session and current method runs at a time.
  interface Lookup {
    started: number;
    samePort: (port: SessionDirectories) => boolean;
    firstReader?: boolean;
    retry?: ReturnType<typeof Promise.withResolvers<undefined>>;
    current: (port: SessionDirectories) => boolean;
    done: Promise<"replaced" | undefined>;
  }
  function lookUp(
    pending: Map<string, Lookup>,
    method: keyof SessionDirectories,
    sid: string,
  ): Lookup {
    let source = directories;
    let read: SessionDirectories[typeof method] | null = null;
    const lookup: Lookup = {
      started: epoch,
      samePort: (port) => source === port,
      current: (port) =>
        source === port && (read === null || source[method] === read),
      // Published below before the host is called: concurrent callers must
      // await this identity source rather than fall through to a provisional one.
      done: Promise.resolve().then(async () => {
        try {
          if (epoch === 0) source = liveDirectories();
          read = source[method];
          const dir = await read?.call(source, sid);
          if (dir === undefined) return;
          // A firm row released every waiter on this retry. Its late
          // transcript must not replace the directory those callers used.
          if (
            lookup.retry &&
            !lookup.firstReader &&
            pending.get(sid) !== lookup
          )
            return;
          // Before registration returns, the host can already have replaced
          // the port or method even though the epoch has not changed.
          const live = liveDirectories();
          if ((epoch > 0 && lookup.started === epoch) || lookup.current(live)) {
            rememberSessionDir(sid, dir);
            pendingStandIns.delete(sid);
            if (method === "fromSession") {
              const transcript = messageBindings.get(sid);
              if (transcript?.retry) {
                transcript.retry.resolve(undefined);
                if (!transcript.firstReader) messageBindings.delete(sid);
              }
            }
            return;
          }
          if (source === live) {
            bindSessionStandIn(sid, dir);
            pendingStandIns.delete(sid);
          }
          if (epoch === 0) {
            if (method === "fromSession") apiBindTried.delete(sid);
            return "replaced" as const;
          }
        } catch {
          // no lookup on this host, or an unknown session: stay unbound
        } finally {
          if (pending.get(sid) === lookup) pending.delete(sid);
          const detached = pendingStandIns.get(sid);
          if (detached?.delete(lookup) && !detached.size)
            pendingStandIns.delete(sid);
        }
      }),
    };
    pending.set(sid, lookup);
    return lookup;
  }
  const messageBindings = new Map<string, Lookup>();
  // Readers return their starting epoch, or "replaced" when the host changed
  // the source before registration could advance the epoch.
  async function askTranscript(sid: string, retryAfterRow: boolean) {
    const lookup =
      messageBindings.get(sid) ??
      lookUp(messageBindings, "fromTranscript", sid);
    // Only a caller repeating a transcript after a row miss can yield to
    // a concurrent row. A first reader sharing the call keeps precedence.
    if (!retryAfterRow) {
      lookup.firstReader = true;
      return (await lookup.done) ?? lookup.started;
    }
    lookup.retry ??= Promise.withResolvers<undefined>();
    return (
      (await Promise.race([lookup.done, lookup.retry.promise])) ??
      lookup.started
    );
  }

  // Serve-host reality (recorded on 2.1.4 `serve --service`): the plugin
  // instance loads AFTER the session was created, so `session.created` — the
  // only event carrying a location — is never delivered; `execution.started`
  // arrives with just {sessionID}. The session ROW is the remaining source
  // of truth: the host's session get returns `location.directory`. One
  // lookup per session; a miss is remembered so a host without the API is
  // not re-asked on every turn (bounded LRU, same cap as the scope cache).
  const apiBindTried = new Set<string>();
  const apiBindOrder = new SessionLru(SESSION_CAP, (evicted) =>
    apiBindTried.delete(evicted),
  );
  const apiBindings = new Map<string, Lookup>();
  // Keep a pending read whose method the host kept, and drop the others so the
  // new method is asked. Misses are forgotten; firm bindings stand.
  function useRegisteredDirectories(port: SessionDirectories) {
    directories = port;
    epoch++;
    apiBindTried.clear();
    for (const pending of [messageBindings, apiBindings])
      for (const [sid, lookup] of pending) {
        if (lookup.current(port)) continue;
        pending.delete(sid);
        if (lookup.samePort(port)) {
          const detached = pendingStandIns.get(sid) ?? new Set<Lookup>();
          detached.add(lookup);
          pendingStandIns.set(sid, detached);
        }
      }
  }

  async function askRow(sid: string) {
    // An event may already be fetching this row. Join it before consulting
    // the completed-attempt cache, which also records attempts still in flight.
    let lookup = apiBindings.get(sid);
    if (!lookup) {
      if (apiBindTried.has(sid)) return epoch;
      apiBindTried.add(sid);
      apiBindOrder.touch(sid);
      lookup = lookUp(apiBindings, "fromSession", sid);
    }
    return (await lookup.done) ?? lookup.started;
  }

  async function bindSessionFromApi(sid: string | undefined): Promise<void> {
    if (!sid || sid === "?" || sessionDirFirm(sid)) return;
    const started = epoch;
    const asked = await askRow(sid);
    // Joined a read from before registration, which found nothing.
    if (asked !== "replaced" && asked < started && !sessionDirFirm(sid))
      await askRow(sid);
  }

  // Identity must resolve BEFORE a row is stamped or a read is partitioned:
  // try the (legacy) message payloads, then the session row. A session the
  // host cannot describe (fresh, or a host without the lookup) is bound to
  // THIS instance's workspace — the caller's repository as the flow knows
  // it, and strictly better than an unbound read inheriting the module
  // scope of whoever loaded last (multi-setup residue).
  async function bindSessionIdentity(sid: string | undefined): Promise<void> {
    if (!sid || sid === "?" || sessionDirFirm(sid)) return;
    // Registration can return while either is pending. Ask the transcript, then
    // the row, until both have answered for the host as it is now.
    let transcript: number | "replaced" = -1;
    let row: number | "replaced" = -1;
    let retried = false;
    while (!sessionDirFirm(sid)) {
      if (transcript !== epoch)
        transcript = await askTranscript(sid, row !== -1);
      else if (row !== epoch) row = await askRow(sid);
      else break;
      if (transcript === "replaced" || row === "replaced") {
        // Restart at the transcript once. A getter may return a different
        // function on every read, so it cannot drive an endless retry.
        if (retried && epoch === 0) break;
        retried = true;
        transcript = row = -1;
      }
    }
    bindSessionProvisional(sid, instanceDir);
  }

  return {
    useRegisteredDirectories,
    gateContext,
    ownerlessWriter,
    awaitingStandIn,
    refuseOwnerlessWrite,
    toolIds,
    bindSessionFromApi,
    bindSessionIdentity,
  };
}
