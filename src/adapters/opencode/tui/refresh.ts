import type {
  BlockedRow,
  StatusPayload,
} from "opencode-self-improvement/status";

// A session can change during either file read, even A -> B -> A.
export function createStatusRefresh(view: {
  read: (sid?: string) => Promise<StatusPayload | null>;
  readBlocked: (sid?: string) => Promise<BlockedRow[]>;
  status: (snapshot: StatusPayload | null) => void;
  storeSize: (active: number | undefined) => void;
  blocked: (
    rows: BlockedRow[],
    sid: string | undefined,
    fresh: BlockedRow[],
  ) => void;
  clearBlocked: () => void;
}) {
  let active: string | undefined;
  let sequence = 0;
  let lastStatus = 0;
  let lastBlocked = 0;
  let lastSize = 0;
  let disposed = false;
  const seen = new Map<string, Set<string>>();
  const key = (row: BlockedRow) =>
    JSON.stringify([row.sid, row.ts, row.reason]);
  async function refresh() {
    if (disposed) return;
    const sid = active;
    const request = ++sequence;
    // Compare completed reads independently. A busy watcher starting the
    // next poll must not starve a slower blocked-write scan.
    await Promise.all([
      view.read().then((snapshot) => {
        if (request <= lastSize) return;
        lastSize = request;
        view.storeSize(snapshot?.store?.active);
      }),
      sid &&
        view.read(sid).then((snapshot) => {
          if (request <= lastStatus) return;
          lastStatus = request;
          view.status(snapshot?.sessionID === sid ? snapshot : null);
        }),
      view.readBlocked(sid).then((rows) => {
        if (request <= lastBlocked) return;
        lastBlocked = request;
        // Each view has its own visibility. Its first scan establishes a
        // baseline, even after older views leave this bounded cache.
        const id = sid ?? "";
        const previous = seen.get(id);
        seen.delete(id);
        seen.set(id, new Set(rows.map(key)));
        if (seen.size > 32) seen.delete(seen.keys().next().value ?? "");
        view.blocked(
          rows,
          sid,
          previous ? rows.filter((row) => !previous.has(key(row))) : [],
        );
      }),
    ]);
  }
  function select(sid?: string) {
    if (disposed || active === sid) return;
    active = sid;
    lastStatus = lastBlocked = sequence;
    view.status(null);
    view.clearBlocked();
    return refresh();
  }
  return {
    refresh,
    select,
    dispose: () => {
      disposed = true;
      lastStatus = lastBlocked = lastSize = sequence;
    },
  };
}
