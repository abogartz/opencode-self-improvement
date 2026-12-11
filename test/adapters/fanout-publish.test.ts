// The fan-out publisher's dispatch asserts "engine X is published and ready"
// to every adapter repo. If X is not on the npm registry when the dispatch
// goes out, the assertion is false and each receiver races a version that
// does not exist yet. These tests pin the contract: nothing is dispatched
// until the registry resolves the version, and a version that never lands
// exits non-zero without dispatching — a publish-pipeline failure, not a
// fan-out.
//
// "Resolves" means the PACKUMENT — GET /<pkg>, the document `npm install`
// actually reads — carries the version in its versions map. The version
// endpoint's document and the packument can become visible at different
// times, so a 200 on the version endpoint proves nothing; the staggered
// leg below pins that distinction.
//
// The end-to-end legs fake `gh` on PATH, which is POSIX-only on purpose: the
// publisher spawns `gh` via execFileSync, and Windows refuses to spawn .cmd
// shims with an argv array (Bun >= 1.4 throws EINVAL, like Node's
// CVE-2024-27980 guard), so no fake gh can execute there. The publisher
// itself only ever runs on ubuntu-latest; the wait logic gets cross-platform
// coverage from the unit legs below.
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const SCRIPT = join(REPO_ROOT, "scripts", "fanout-publish.mjs");
const PKG = JSON.parse(
  readFileSync(join(REPO_ROOT, "package.json"), "utf8"),
) as {
  name: string;
};

// Loaded through a file URL: the script is a plain .mjs CLI with no type
// declarations, and the unit legs must also load against an unfixed script
// (where waitForPublished does not exist yet) instead of failing resolution.
const mod = (await import(
  new URL("../../scripts/fanout-publish.mjs", import.meta.url).href
)) as {
  waitForPublished?: (
    name: string,
    version: string,
    opts?: { registry?: string; pollMs?: number; timeoutMs?: number },
  ) => Promise<void>;
};

type Registry = {
  url: string;
  hits: string[];
  server: ReturnType<typeof Bun.serve>;
};

// One plan entry per request: `status` is the HTTP status, `hasVersion`
// whether the packument's versions map carries 9.9.9. A bare number keeps
// meaning {status, hasVersion: status === 200} for the simple legs.
type PlanEntry = { status: number; hasVersion: boolean } | number;

// One fake registry: serves plan[i] for request i (the last entry repeats),
// counts every hit. The plan describes PACKUMENT hits — the document the
// installer reads — because that is what the code under test fetches.
// GET /<pkg> serves the packument: with hasVersion false and status 200 the
// body is a valid packument WITHOUT the version, the staggered-visibility
// case. GET /<pkg>/<version> keeps serving the version document for
// fidelity even though the code under test no longer reads it.
function startRegistry(plan: PlanEntry[]): Registry {
  const entries = plan.map((entry) =>
    typeof entry === "number"
      ? { status: entry, hasVersion: entry === 200 }
      : entry,
  );
  const hits: string[] = [];
  let i = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const entry = entries[Math.min(i, entries.length - 1)] ?? {
        status: 404,
        hasVersion: false,
      };
      i += 1;
      hits.push(`HTTP ${entry.status}`);
      if (entry.status !== 200) {
        return new Response(`mock: HTTP ${entry.status}`, {
          status: entry.status,
        });
      }
      const { pathname } = new URL(req.url);
      if (pathname === `/${PKG.name}`) {
        return Response.json({
          name: PKG.name,
          versions: entry.hasVersion ? { "9.9.9": { version: "9.9.9" } } : {},
        });
      }
      return Response.json({ name: PKG.name, version: "9.9.9" });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, hits, server };
}

describe("waitForPublished", () => {
  const registries: Registry[] = [];
  const stalled: { server: Server; sockets: Set<Socket> }[] = [];
  afterAll(() => {
    for (const r of registries) r.server.stop();
    for (const s of stalled) {
      for (const sock of s.sockets) sock.destroy();
      s.server.close();
    }
  });

  test("returns on the first 200 — one registry hit, no polling", async () => {
    const reg = startRegistry([{ status: 200, hasVersion: true }]);
    registries.push(reg);
    await mod.waitForPublished?.(PKG.name, "9.9.9", {
      registry: reg.url,
      pollMs: 50,
      timeoutMs: 5_000,
    });
    expect(reg.hits).toHaveLength(1);
  });

  test("keeps polling through 404s and returns once the version lands", async () => {
    const reg = startRegistry([
      { status: 404, hasVersion: false },
      { status: 404, hasVersion: false },
      { status: 200, hasVersion: true },
    ]);
    registries.push(reg);
    await mod.waitForPublished?.(PKG.name, "9.9.9", {
      registry: reg.url,
      pollMs: 20,
      timeoutMs: 5_000,
    });
    expect(reg.hits.length).toBeGreaterThanOrEqual(3);
  });

  test("treats a 500 as not-yet-published and keeps waiting", async () => {
    const reg = startRegistry([
      { status: 500, hasVersion: false },
      { status: 200, hasVersion: true },
    ]);
    registries.push(reg);
    await mod.waitForPublished?.(PKG.name, "9.9.9", {
      registry: reg.url,
      pollMs: 20,
      timeoutMs: 5_000,
    });
    expect(reg.hits).toHaveLength(2);
  });

  test("throws once the deadline passes while the version is absent", async () => {
    const reg = startRegistry([{ status: 404, hasVersion: false }]);
    registries.push(reg);
    await expect(
      mod.waitForPublished?.(PKG.name, "9.9.9", {
        registry: reg.url,
        pollMs: 20,
        timeoutMs: 200,
      }),
    ).rejects.toThrow(/not on the npm registry/);
    // The bound fires only after real polling, not on the first miss.
    expect(reg.hits.length).toBeGreaterThanOrEqual(2);
  });

  // The fail-before witness. The version endpoint and the packument can
  // become visible at different times: a 200 on the version endpoint says
  // nothing about installability, because `npm install` resolves from the
  // packument and ETARGETs when the version is absent from its versions
  // map. A gate that stops at a status code completes here and re-creates
  // the receiver race; the gate must keep polling until the packument
  // itself carries the version.
  test("a packument that lacks the version keeps waiting even when it answers 200", async () => {
    const reg = startRegistry([
      { status: 200, hasVersion: false },
      { status: 200, hasVersion: false },
      { status: 200, hasVersion: true },
    ]);
    registries.push(reg);
    await mod.waitForPublished?.(PKG.name, "9.9.9", {
      registry: reg.url,
      pollMs: 20,
      timeoutMs: 3_000,
    });
    // Completion happened only after the flip: two not-ready packuments,
    // then the ready one — and nothing served beyond the plan.
    expect(reg.hits.length).toBeGreaterThanOrEqual(3);
    expect(reg.hits).toHaveLength(3);
  });

  // Kills the mutant that drops the per-attempt AbortSignal. A registry that
  // accepts the connection and never responds is the one case the loop's own
  // deadline math cannot bound: without the signal the fetch hangs on
  // undici's minutes-long defaults, so the mutant would keep this suite green.
  // With the signal the attempt aborts at the deadline and the loop throws
  // within bound + epsilon.
  test("a registry that accepts but never responds still hits the bound", async () => {
    const sockets = new Set<Socket>();
    const server = createServer((sock) => {
      sockets.add(sock);
      sock.on("close", () => sockets.delete(sock));
      // Deliberately never respond: the connection stays open, so the fetch
      // is waiting on response headers, not on a refused connection.
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    stalled.push({ server, sockets });

    const startedAt = Date.now();
    await expect(
      mod.waitForPublished?.(PKG.name, "9.9.9", {
        registry: `http://127.0.0.1:${port}`,
        pollMs: 20,
        timeoutMs: 500,
      }),
    ).rejects.toThrow(/not on the npm registry/);
    // Bound + generous epsilon: the signal must abort the stalled fetch at
    // the deadline, not let it run to undici's defaults.
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });
});

const NODE = Bun.which("node");
const IS_WINDOWS = process.platform === "win32";

describe.skipIf(IS_WINDOWS || !NODE)("fanout-publish CLI, end to end", () => {
  const temps: string[] = [];
  const registries: Registry[] = [];
  afterAll(() => {
    for (const r of registries) r.server.stop();
    for (const t of temps) rmSync(t, { recursive: true, force: true });
  });

  function setup(plan: PlanEntry[]) {
    const reg = startRegistry(plan);
    registries.push(reg);
    const dir = mkdtempSync(join(tmpdir(), "osi-fanout-"));
    temps.push(dir);
    const binDir = join(dir, "bin");
    mkdirSync(binDir);
    const ghLog = join(dir, "gh.log");
    const ghPath = join(binDir, "gh");
    // The fake logs to $GH_LOG at runtime, not to a path baked in at setup:
    // the probes and the leg each point GH_LOG at their own log file, and
    // the never-seen leg's "nothing was dispatched" assertion stays honest.
    //
    // It drains stdin before exiting because the CLI writes the dispatch
    // body to the fake's stdin (--input -): a fake that exits without
    // reading can lose the race against node's write under CI load (measured
    // on ubuntu-latest: spawnSync gh EPIPE on one dispatch of three while
    // the others succeeded). The real gh always reads the body, so the fake
    // must too.
    writeFileSync(
      ghPath,
      [
        "#!/bin/sh",
        "cat > /dev/null 2>/dev/null",
        'printf \'%s\\n\' "$*" >> "$GH_LOG"',
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(ghPath, 0o755);
    // Probe the fake gh by exec'ing it directly. If this runner cannot
    // execute the fake (noexec mount, lost +x, bad shebang), fail here with
    // the exact errno instead of letting it surface as an opaque exit 1
    // several assertions downstream.
    const probeLog = join(dir, "probe.log");
    const probe = Bun.spawnSync([ghPath], {
      env: { GH_LOG: probeLog },
      // stdin ignore, not inherit: the fake drains its stdin, and an
      // inherited TTY would block the drain forever.
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    if (probe.exitCode !== 0) {
      throw new Error(
        `fake gh at ${ghPath} will not execute (exit ${probe.exitCode}): ${probe.stderr.toString()}`,
      );
    }
    // Probe 2: does PATH resolution land on the fake and not the runner's
    // real gh? The fake logs its argv; the real gh --version prints a banner
    // and logs nothing. An empty log means execvp("gh") skipped the fake —
    // which is exactly how a dispatch leg fails anonymously on a runner that
    // ships a real gh.
    const resolveLog = join(dir, "resolve.log");
    const resolved = Bun.spawnSync(["gh", "--version"], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        GH_LOG: resolveLog,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const fakeRan =
      existsSync(resolveLog) && readFileSync(resolveLog, "utf8").trim() !== "";
    if (!fakeRan) {
      throw new Error(
        `PATH resolution for "gh" did not land on the fake at ${ghPath}: exit ${resolved.exitCode}, stdout ${resolved.stdout.toString().slice(0, 200)}`,
      );
    }
    console.log(`fanout CLI legs: fake bin ${binDir}, registry ${reg.url}`);
    return { reg, ghLog, binDir };
  }

  // Bun.spawn, not Bun.spawnSync: the registry server lives in THIS process,
  // and a synchronous wait would freeze the event loop that has to answer the
  // CLI's fetches — the CLI and its registry would deadlock each other.
  async function runCli(env: Record<string, string>) {
    const proc = Bun.spawn([NODE!, SCRIPT, "--engine-version", "9.9.9"], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
  }

  // A failing leg must name the CLI's own output: an exit code alone cannot
  // distinguish a dispatch failure from a wait failure from an environment
  // refusal, and each has a different fix.
  function why(res: { exitCode: number; stdout: string; stderr: string }) {
    return `exit=${res.exitCode}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`;
  }

  test("a version the registry has never seen: exits non-zero, dispatches nothing", async () => {
    const { reg, ghLog, binDir } = setup([{ status: 404, hasVersion: false }]);
    const res = await runCli({
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      FANOUT_NPM_REGISTRY: reg.url,
      FANOUT_READY_POLL_MS: "50",
      FANOUT_READY_TIMEOUT_MS: "1500",
      GH_LOG: ghLog,
    });
    expect(res.exitCode, why(res)).toBe(1);
    expect(res.stderr, why(res)).toMatch(/not on the npm registry/);
    const dispatched = existsSync(ghLog) ? readFileSync(ghLog, "utf8") : "";
    expect(dispatched.trim(), why(res)).toBe("");
  });

  test("a version that lands mid-wait is dispatched after it lands", async () => {
    const { reg, ghLog, binDir } = setup([
      { status: 404, hasVersion: false },
      { status: 404, hasVersion: false },
      // The flip: the packument starts carrying the version mid-wait, and
      // only then may the dispatch go out.
      { status: 200, hasVersion: true },
    ]);
    const res = await runCli({
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      FANOUT_NPM_REGISTRY: reg.url,
      FANOUT_READY_POLL_MS: "50",
      FANOUT_READY_TIMEOUT_MS: "5000",
      GH_LOG: ghLog,
    });
    expect(res.exitCode, why(res)).toBe(0);
    const dispatched = readFileSync(ghLog, "utf8");
    expect(dispatched, why(res)).toContain("abogartz/ocsi-dsh");
    expect(dispatched, why(res)).toContain("abogartz/ocsi-pi");
    expect(dispatched, why(res)).toContain("abogartz/ocsi-oh-my-pi");
    // The wait survived at least one 404 before dispatching.
    expect(reg.hits.length).toBeGreaterThanOrEqual(2);
  });

  test("an already-published version dispatches on the first check", async () => {
    const { reg, ghLog, binDir } = setup([{ status: 200, hasVersion: true }]);
    const res = await runCli({
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      FANOUT_NPM_REGISTRY: reg.url,
      FANOUT_READY_POLL_MS: "50",
      FANOUT_READY_TIMEOUT_MS: "5000",
      GH_LOG: ghLog,
    });
    expect(res.exitCode, why(res)).toBe(0);
    const lines = readFileSync(ghLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean);
    expect(lines, why(res)).toHaveLength(3);
    // First check wins: no extra polling once the version resolves.
    expect(reg.hits).toHaveLength(1);
  });
});
