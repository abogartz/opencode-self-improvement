import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  type CaptureSkipReason,
  type MemoryCommand,
  memoryDirectory,
  readMemoryCommand,
  reportCaptureDisabled,
  reportCaptureSkipped,
} from "opencode-self-improvement/host";
import {
  memoryStatusPaths,
  readBlockedWrites,
} from "opencode-self-improvement/status";
import { formatLine } from "../../src/core/logfmt/format.ts";
import { dateStr } from "../../src/core/time.ts";
import { resolveRepo } from "../../src/identity/repokey.ts";
import { readEvidenceLog } from "../helpers/logfmt.ts";
import { withTempStore } from "../helpers/temp-store.ts";

const store = withTempStore();

test("public resources resolve configured storage and ship the exact command text", async () => {
  expect(memoryDirectory()).toBe(store.memoryDir);
  expect(memoryStatusPaths().root).toBe(store.memoryDir);
  for (const name of ["repo-init", "memory-report", "review-memories"] as const)
    expect(await readMemoryCommand(name)).toBe(
      await Bun.file(
        new URL(`../../command/${name}.md`, import.meta.url),
      ).text(),
    );
  expect(() => readMemoryCommand("../package.json" as MemoryCommand)).toThrow(
    "Unknown memory command",
  );
});

test("public capture reporting preserves attribution and restricts reason fields", () => {
  const reasons: CaptureSkipReason[] = [
    "host_shutdown",
    "capture_unavailable",
    "queue_full",
  ];
  for (const reason of reasons)
    reportCaptureSkipped("external-test", "session-public", reason);
  reportCaptureDisabled("external-test");
  expect(() =>
    reportCaptureSkipped(
      "external-test",
      "session-public",
      "raw secret" as CaptureSkipReason,
    ),
  ).toThrow("Unknown capture skip reason");
  const rows = readEvidenceLog();
  expect(rows).toHaveLength(4);
  expect(rows.every((row) => row.harness === "external-test")).toBe(true);
  expect(
    rows
      .filter((row) => row.ev === "auto_capture_skipped")
      .map((row) => [row.sid, row.reason]),
  ).toEqual(reasons.map((reason) => ["session-public", reason]));
  expect(rows.find((row) => row.ev === "auto_capture_disabled")?.reason).toBe(
    "unverified_host_lifetime",
  );
  expect(JSON.stringify(rows)).not.toInclude("raw secret");
});

test("public blocked-write reads are scoped and missing ownership never defaults to admin", async () => {
  const a = join(store.root, "repo-a");
  const b = join(store.root, "repo-b");
  mkdirSync(a);
  mkdirSync(b);
  const evidence = memoryStatusPaths().evidence;
  mkdirSync(evidence, { recursive: true });
  for (const [sid, directory] of [
    ["a", a],
    ["b", b],
    ["?", undefined],
    ["private", undefined],
  ] as const) {
    const scope = directory ? resolveRepo(directory) : undefined;
    appendFileSync(
      join(evidence, `${dateStr()}.logfmt`),
      formatLine({
        ev: "write_blocked",
        ts: new Date().toISOString(),
        sid,
        reason: "test",
        gate: 1,
        flags: "[]",
        ...(scope ? { repo: scope.key, repoPath: scope.path } : {}),
      }) + "\n",
    );
  }
  expect((await readBlockedWrites({})).map((row) => row.sid)).toEqual(["?"]);
  expect(
    (await readBlockedWrites({ directory: a })).map((row) => row.sid).sort(),
  ).toEqual(["?", "a"]);
  expect(
    (await readBlockedWrites({ sessionID: "private" }))
      .map((row) => row.sid)
      .sort(),
  ).toEqual(["?", "private"]);
});
