import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { memoryRoot, memoryRootKey } from "../../src/core/config/paths.ts";
import { safeErrorMessage } from "../../src/telemetry/record.ts";
import { setPrivateWriteForTests } from "../../src/core/runtime/fs.ts";
import {
  appendLog,
  ensureDir,
  writeAtomic,
} from "../../src/core/logfmt/publish.ts";
import { preparePrivateFile } from "../../src/core/permissions.ts";
import type { StatusPayload } from "../../src/status/payload.ts";
import {
  readStatus,
  sessionStatusFile,
  statusFile,
  writeStatus,
} from "../../src/status/write.ts";
import { loadAll } from "../../src/store/files/load.ts";
import { snapshotFiles } from "../../src/store/files/snapshots.ts";
import {
  LOCK_WRITE,
  lockDatabaseFor,
  withStoreLock,
} from "../../src/store/lock.ts";
import { removeStore } from "../helpers/remove-store.ts";

// Windows chmod does not represent ACL privacy. Exercise these guarantees on
// POSIX with a permissive umask, rather than passing vacuous Windows checks.
describe.skipIf(process.platform === "win32")("private store modes", () => {
  let parent: string;
  let root: string;
  let oldDir: string | undefined;
  let oldMask: number;
  const mode = (path: string) => statSync(path).mode & 0o777;
  beforeEach(() => {
    oldDir = process.env.OPENCODE_MEMORY_DIR;
    oldMask = process.umask(0);
    parent = mkdtempSync(join(tmpdir(), "osi218-"));
    chmodSync(parent, 0o755);
    root = join(parent, "store");
    process.env.OPENCODE_MEMORY_DIR = root;
  });
  afterEach(() => {
    process.umask(oldMask);
    if (oldDir === undefined) delete process.env.OPENCODE_MEMORY_DIR;
    else process.env.OPENCODE_MEMORY_DIR = oldDir;
    removeStore(parent);
  });

  test("resolving an existing store protects its root without changing its parent or rewriting history", () => {
    mkdirSync(root, { mode: 0o755 });
    const old = join(root, "old.logfmt");
    writeFileSync(old, "old private history\n", { mode: 0o644 });
    expect(memoryRoot()).toBe(root);
    expect(mode(root)).toBe(0o700);
    expect(mode(parent)).toBe(0o755);
    expect(readFileSync(old, "utf8")).toBe("old private history\n");
    // The root blocks traversal; this is not a recursive migration of old files.
    expect(mode(old)).toBe(0o644);
  });

  test("new intermediate store directories and appended ledgers are private", async () => {
    const dir = join(root, "evidence", "nested");
    const file = join(dir, "events.logfmt");
    await appendLog(file, "event=first");
    for (const path of [root, join(root, "evidence"), dir])
      expect(mode(path)).toBe(0o700);
    expect(mode(file)).toBe(0o600);
    chmodSync(dir, 0o755);
    chmodSync(file, 0o644);
    await appendLog(file, "event=second");
    expect(mode(dir)).toBe(0o700);
    expect(mode(file)).toBe(0o600);
    expect(readFileSync(file, "utf8")).toBe("event=first\nevent=second\n");
    expect(mode(parent)).toBe(0o755);
  });

  test("atomic publication and snapshots are private before sensitive bytes are written", async () => {
    mkdirSync(root, { mode: 0o755 });
    const file = join(root, "2026-01-01.logfmt");
    writeFileSync(file, "old\n", { mode: 0o644 });
    const observed: string[] = [];
    setPrivateWriteForTests(async (destination, data) => {
      if (typeof destination === "string" && destination.startsWith(root)) {
        observed.push(destination);
        expect(mode(destination)).toBe(0o600);
      }
      await fs.promises.writeFile(destination, data);
    });
    try {
      await writeAtomic(file, "new\n");
      const [snapshot] = await snapshotFiles([file]);
      expect(observed).toHaveLength(2);
      expect(mode(file)).toBe(0o600);
      expect(mode(snapshot)).toBe(0o600);
      expect(mode(join(root, "snapshots"))).toBe(0o700);
      expect(readFileSync(snapshot, "utf8")).toBe("new\n");
    } finally {
      setPrivateWriteForTests();
    }
  });

  test("the first lock creates a private store directory and lock file", async () => {
    const file = join(root, "day.logfmt");
    await withStoreLock(
      file,
      async () => {
        expect(mode(root)).toBe(0o700);
        // One file per lock: the lock transaction dirties no page, so a
        // rollback-mode database grows no journal and no WAL sidecars. Were it
        // ever to run in WAL, a world-readable -wal would leak the store while
        // the lock is held — so the assertion is that neither exists.
        const db = lockDatabaseFor(file);
        expect(mode(db)).toBe(0o600);
        expect(existsSync(db + "-wal")).toBe(false);
        expect(existsSync(db + "-shm")).toBe(false);
      },
      LOCK_WRITE,
    );
  });

  test("status publication prepares private new and existing files without truncating first", () => {
    const file = join(root, "status", "session.json");
    preparePrivateFile(file);
    expect(mode(file)).toBe(0o600);
    expect(mode(root)).toBe(0o700);
    expect(mode(join(root, "status"))).toBe(0o700);
    writeFileSync(file, "existing");
    chmodSync(file, 0o644);
    preparePrivateFile(file);
    expect(mode(file)).toBe(0o600);
    expect(readFileSync(file, "utf8")).toBe("existing");
  });

  test("tightening directory modes preserves owner read-only intent", async () => {
    mkdirSync(root, { mode: 0o555 });
    try {
      await ensureDir(root);
      expect(mode(root)).toBe(0o500);
    } finally {
      chmodSync(root, 0o700);
    }
  });

  test.each(["EPERM", "EROFS", "EOPNOTSUPP", "ENOSYS"])(
    "a readable root remains usable when directory chmod reports %s",
    async (code) => {
      mkdirSync(root, { mode: 0o755 });
      writeFileSync(
        join(root, "2026-01-01.logfmt"),
        'ts=2026-01-01T00:00:00.000Z type=learning scope=build content="existing memory"\n',
      );
      const spy = spyOn(fs, "fchmodSync").mockImplementation(() => {
        throw Object.assign(new Error(code), { code });
      });
      try {
        expect(memoryRoot()).toBe(root);
        await ensureDir(root);
        expect((await loadAll()).map((row) => row.content)).toEqual([
          "existing memory",
        ]);
        expect(spy).toHaveBeenCalled();
        expect(mode(root)).toBe(0o755); // The fallback cannot promise a private traversal barrier.
      } finally {
        spy.mockRestore();
      }
    },
  );

  test("unexpected directory chmod failures still propagate", () => {
    mkdirSync(root, { mode: 0o755 });
    const spy = spyOn(fs, "fchmodSync").mockImplementation(() => {
      throw Object.assign(new Error("disk failure"), { code: "EIO" });
    });
    try {
      expect(() => memoryRoot()).toThrow("disk failure");
    } finally {
      spy.mockRestore();
    }
  });

  test("the status writer publishes both private files and tightens existing ones before writing", async () => {
    const sessionID = "ses_private";
    const payload: StatusPayload = {
      at: "2026-01-01T00:00:00Z",
      sessionID,
      reason: "first",
      recomputes: 1,
      block: "private memory",
      blockChars: 14,
      budget: 1200,
      store: { active: 1, superseded: 0, open: 0, scopes: 1, malformed: 0 },
    };
    let writes = 0;
    setPrivateWriteForTests(async (destination, data) => {
      if (typeof destination === "string" && destination.startsWith(root)) {
        writes++;
        expect(mode(destination)).toBe(0o600);
      }
      await fs.promises.writeFile(destination, data);
    });
    try {
      await writeStatus(payload);
      expect(writes).toBe(2);
      for (const file of [statusFile(), sessionStatusFile(sessionID)])
        chmodSync(file, 0o644);
      await writeStatus({ ...payload, block: "updated" });
      expect(writes).toBe(4);
      expect((await readStatus())?.block).toBe("updated");
      expect((await readStatus(payload.sessionID))?.block).toBe("updated");
      expect(mode(root)).toBe(0o700);
      expect(mode(join(root, "status"))).toBe(0o700);
    } finally {
      setPrivateWriteForTests();
    }
  });

  test("a root symlink or appended file symlink cannot chmod an outside target", async () => {
    const outside = join(parent, "outside");
    mkdirSync(outside, { mode: 0o755 });
    symlinkSync(outside, root);
    expect(() => memoryRoot()).toThrow();
    expect(mode(outside)).toBe(0o755);
    rmSync(root);
    mkdirSync(root, { mode: 0o700 });
    const target = join(outside, "target.logfmt");
    writeFileSync(target, "unchanged\n", { mode: 0o644 });
    const link = join(root, "link.logfmt");
    symlinkSync(target, link);
    await expect(appendLog(link, "changed")).rejects.toThrow();
    expect(mode(target)).toBe(0o644);
    expect(readFileSync(target, "utf8")).toBe("unchanged\n");
  });
});

// The root-shape guard. Resolution only: every case is decided on the
// configured string before any filesystem call, so the default-root
// assertions resolve readOnly and never reach the home store.
describe("a relative store root is refused at resolve time", () => {
  let oldDir: string | undefined;
  beforeEach(() => {
    oldDir = process.env.OPENCODE_MEMORY_DIR;
  });
  afterEach(() => {
    if (oldDir === undefined) delete process.env.OPENCODE_MEMORY_DIR;
    else process.env.OPENCODE_MEMORY_DIR = oldDir;
  });

  test("unset and empty name the default store, unrefused", () => {
    const expected = join(homedir(), ".config", "opencode", "memory");
    delete process.env.OPENCODE_MEMORY_DIR;
    expect(memoryRoot({ readOnly: true })).toBe(expected);
    process.env.OPENCODE_MEMORY_DIR = "";
    expect(memoryRoot({ readOnly: true })).toBe(expected);
  });

  test("the refusal text is exact and its instruction survives a capped mirror", () => {
    process.env.OPENCODE_MEMORY_DIR = "undefined";
    let message = "";
    try {
      memoryRoot({ readOnly: true });
    } catch (err) {
      message = String((err as Error).message);
    }
    expect(message).toBe(
      'OPENCODE_MEMORY_DIR must be an absolute path: a relative store root resolves against the process working directory and can create store files inside a checkout. Refused value: "undefined"',
    );
    // The status panel slices at 160: the operative clause has to sit inside
    // that slice, which it does because the fixed text leads the message.
    expect(message.slice(0, 160)).toContain("must be an absolute path");
    // The drop receipt mirrors at a shared cap, and the configured value is
    // whatever length the mistake happens to be. The instruction is fixed text
    // ahead of the value, so it reaches every mirror; only the tail of a name
    // the reader already holds is ever lost.
    for (const length of [1, 64, 300, 2000]) {
      const previous: string | undefined = process.env.OPENCODE_MEMORY_DIR;
      process.env.OPENCODE_MEMORY_DIR = "y".repeat(length);
      let refusal = "";
      try {
        memoryRoot({ readOnly: true });
      } catch (err) {
        refusal = String((err as Error).message);
      } finally {
        process.env.OPENCODE_MEMORY_DIR = previous;
      }
      const mirrored = safeErrorMessage(new Error(refusal));
      expect(mirrored).toContain(
        "OPENCODE_MEMORY_DIR must be an absolute path",
      );
      expect(mirrored).toContain("can create store files inside a checkout.");
    }
  });

  test("the refusal applies to a readOnly resolve as well", () => {
    process.env.OPENCODE_MEMORY_DIR = "./store";
    expect(() => memoryRoot({ readOnly: true })).toThrow(
      "must be an absolute path",
    );
    expect(() => memoryRoot()).toThrow("must be an absolute path");
  });

  test.each(["undefined", "null", "   ", "memory", "./m", "~store"])(
    // The coercion artefacts and the deliberate relative spellings share one
    // predicate — absoluteness — so a blacklist would pass this only by
    // accident and could not stay honest.
    "a configured root that is not absolute (%j) is refused",
    (value) => {
      process.env.OPENCODE_MEMORY_DIR = value;
      expect(() => memoryRoot({ readOnly: true })).toThrow(
        "must be an absolute path",
      );
    },
  );

  test("memoryRootKey names a refused store without deriving a path", () => {
    process.env.OPENCODE_MEMORY_DIR = "undefined";
    expect(memoryRootKey()).toBe("undefined");
    delete process.env.OPENCODE_MEMORY_DIR;
    expect(memoryRootKey()).toBe("");
    process.env.OPENCODE_MEMORY_DIR = "";
    expect(memoryRootKey()).toBe("");
  });
});
