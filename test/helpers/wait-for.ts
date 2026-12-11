import { sleep } from "./logfmt.ts";

/**
 * Wait for a positive effect, with a budget the shared loop can actually meet.
 *
 * `bun test --parallel` runs every suite file in ONE process, so a capture
 * pipeline that lands in tens of ms idle can stretch 4-8x under a loaded
 * hosted runner (measured there: a 640 ms test at 5083 ms; a 150 ms
 * fixed-sleep control at 0 rows). The 2000 ms the local waits this helper
 * replaces used to guess were harness constants racing that loop — the
 * production capture path has no such deadline. 10 s still fails, loudly and
 * with a real message, when the effect never arrives; bun's own per-test
 * guard is raised to match (package.json `test` script).
 *
 * Semantics are the ones the local `waitFor` definitions had: the predicate
 * is checked first and the wait ends as soon as it is truthy; predicate
 * errors propagate; the bound is an anomaly ceiling checked after each
 * failed sample, never a guess at how long the effect takes. The predicate
 * may be async — the helper awaits it, so a condition needing an async read
 * polls the same way.
 */
export class WaitTimeout extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WaitTimeout";
  }
}

export interface WaitForOptions {
  /** Anomaly ceiling in ms. Default 10_000. */
  boundMs?: number;
  /** Poll interval in ms. Default 5. */
  pollMs?: number;
  /** What the wait is for; included in the timeout error when given. */
  message?: string;
}

const DEFAULT_BOUND_MS = 10_000;
const DEFAULT_POLL_MS = 5;

/**
 * Polls `predicate` until it returns a truthy value (awaited, when async) or
 * the bound expires. Returns the truthy value; throws `WaitTimeout` — a
 * message naming the bound, plus `opts.message` when given — on expiry.
 */
export async function waitFor<T>(
  predicate: () => T | Promise<T>,
  opts: WaitForOptions = {},
): Promise<NonNullable<T>> {
  const boundMs = opts.boundMs ?? DEFAULT_BOUND_MS;
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  const start = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value as NonNullable<T>;
    if (Date.now() - start > boundMs) {
      const base = `timed out after ${boundMs}ms waiting for the condition`;
      throw new WaitTimeout(
        opts.message === undefined ? base : `${base}: ${opts.message}`,
      );
    }
    await sleep(pollMs);
  }
}
