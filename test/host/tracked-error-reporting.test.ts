import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ohMyPiRuntimeDriver } from "../adapters/oh-my-pi-runtime-driver.ts";
import { piRuntimeDriver } from "../adapters/pi-runtime-driver.ts";
import { withTempStore } from "../helpers/temp-store.ts";
import type {
  RuntimeDriver,
  RuntimeDriverFactory,
} from "./runtime-contract.ts";

const store = withTempStore({ prefix: "osi-tracked-error-reporting-" });

// The core error handler's console line, counted at the sink instead of
// replacing the handler.
const CORE_ERROR_WARNING =
  "[opencode-self-improvement] lifecycle subscription or cleanup failed (ignored):";

function listenForUnhandledRejections(): {
  readonly seen: unknown[];
  stop(): void;
} {
  const seen: unknown[] = [];
  const listener = (reason: unknown) => {
    seen.push(reason);
  };
  process.on("unhandledRejection", listener);
  return { seen, stop: () => process.off("unhandledRejection", listener) };
}

// An escaping rejection surfaces only once the microtask queue drains, so the
// absence assertion below needs two event-loop turns first. Fake timers cannot
// drive this wait: unhandled-rejection tracking is delivered by the runtime
// itself, not through a timer callback.
async function drainEventLoop(): Promise<void> {
  for (let turn = 0; turn < 2; turn++) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
}

function trackedErrorReportingContract(
  name: string,
  create: RuntimeDriverFactory,
) {
  const drivers: RuntimeDriver[] = [];
  afterEach(async () => {
    await Promise.allSettled(drivers.splice(0).map((driver) => driver.close()));
  });
  async function seat(): Promise<RuntimeDriver> {
    const directory = join(store.root, name);
    mkdirSync(directory, { recursive: true });
    const driver = await create({
      directory,
      options: { autoCapture: true },
    });
    drivers.push(driver);
    return driver;
  }

  test(`${name}: a tracked rejection with a throwing message getter reports once without escaping a second rejection`, async () => {
    const driver = await seat();
    let reads = 0;
    const failure = new Error("tracked work rejected");
    // The core reporter renders this failure by reading `err.message` before
    // its own try/catch, so the read throws inside the reporting call.
    Object.defineProperty(failure, "message", {
      configurable: true,
      get(): never {
        reads++;
        throw new Error("message accessor failed");
      },
    });
    const rejections = listenForUnhandledRejections();
    let hostReason: unknown;
    try {
      hostReason = await driver.emit("error", failure).then(
        () => undefined,
        (reason: unknown) => reason,
      );
      await drainEventLoop();
    } finally {
      rejections.stop();
    }
    // The host keeps the rejection it was handed; the unprintable message is
    // attempted once and the reporter's own failure stays contained.
    expect(hostReason).toBe(failure);
    expect(reads).toBe(1);
    expect(rejections.seen).toHaveLength(0);
  });

  test(`${name}: a tracked rejection against a throwing console.warn sink reports once without escaping a second rejection`, async () => {
    const driver = await seat();
    const failure = new Error("tracked work rejected");
    let attempts = 0;
    // The core reporter's only other escape: its console line itself throws.
    const warn = spyOn(console, "warn").mockImplementation((...args) => {
      if (
        typeof args[0] === "string" &&
        args[0].startsWith(CORE_ERROR_WARNING)
      ) {
        attempts++;
        throw new Error("warn sink failed");
      }
    });
    const rejections = listenForUnhandledRejections();
    let hostReason: unknown;
    try {
      hostReason = await driver.emit("error", failure).then(
        () => undefined,
        (reason: unknown) => reason,
      );
      await drainEventLoop();
    } finally {
      warn.mockRestore();
      rejections.stop();
    }
    expect(hostReason).toBe(failure);
    expect(attempts).toBe(1);
    expect(rejections.seen).toHaveLength(0);
  });
}

describe("oh-my-pi tracked error reporting", () => {
  trackedErrorReportingContract("oh-my-pi", ohMyPiRuntimeDriver);
});

describe("pi tracked error reporting", () => {
  trackedErrorReportingContract("pi", piRuntimeDriver);
});
