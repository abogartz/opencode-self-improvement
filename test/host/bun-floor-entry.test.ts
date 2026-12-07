// The entry-point coverage the floor gate needs: the REAL entries, spawned
// under a REAL below-floor Bun (the official 1.3.14 build the bun-floor CI
// job downloads), asserting the refusal line, the inert export and zero
// registrations. Without OSI_OLD_BUN the old-binary legs skip with a pinned
// reason — a silent pass is dishonest, and the binary is a CI download, not a
// dev machine's PATH. The current-runtime legs always run.
import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  bunFloorRefusal,
  MIN_BUN,
  parseBunVersion,
} from "../../src/core/runtime.ts";

const REPO = resolve(import.meta.dir, "../..");
const PINNED_OLD_BUN = "1.3.14";
const SKIP_REASON =
  "no pinned below-floor bun binary: set OSI_OLD_BUN (the bun-floor CI job downloads bun 1.3.14 for this suite)";

function belowFloor(triple: [number, number, number]): boolean {
  return (
    triple[0] < MIN_BUN[0] ||
    (triple[0] === MIN_BUN[0] &&
      (triple[1] < MIN_BUN[1] ||
        (triple[1] === MIN_BUN[1] && triple[2] < MIN_BUN[2])))
  );
}

/** The extension entry package.json "omp".extensions points at. */
function ompEntry(): string {
  const manifest = JSON.parse(
    readFileSync(join(REPO, "package.json"), "utf8"),
  ) as { omp?: { extensions?: string[] } };
  const entry = manifest.omp?.extensions?.[0];
  if (!entry) throw new Error("package.json omp.extensions[0] is missing");
  return resolve(REPO, entry);
}

function run(
  args: string[],
  cwd: string,
  env: Record<string, string> = {},
): { exit: number | null; stdout: string; stderr: string } {
  const p = Bun.spawnSync(args, {
    cwd,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15_000,
  });
  return {
    exit: p.exitCode,
    stdout: p.stdout.toString(),
    stderr: p.stderr.toString(),
  };
}

test("the pinned old version is below the floor the gate enforces", () => {
  const pin = parseBunVersion(PINNED_OLD_BUN);
  if (pin === null) throw new Error(`${PINNED_OLD_BUN} must parse`);
  // Raising MIN_BUN above the pin fails here instead of vacating the
  // old-binary legs: the pin is only meaningful while it is below the floor.
  expect(belowFloor(pin)).toBe(true);
});

test("the refusal helper refuses the pin and passes everything else", () => {
  const line = bunFloorRefusal(PINNED_OLD_BUN);
  if (line === null) throw new Error("the pinned version must be refused");
  expect(line).toContain("[opencode-self-improvement]");
  expect(line).toContain(PINNED_OLD_BUN);
  expect(line).toContain(MIN_BUN.join("."));
  expect(line).toContain("node:sqlite");
  expect(line).toContain("no tools and no hooks");
  expect(line.toLowerCase()).toContain("upgrade");
  // The gate never blocks what it cannot prove broken: a Node host has no
  // Bun to prove anything about, junk parses to nothing, and at or above the
  // floor the engine loads.
  expect(bunFloorRefusal(undefined)).toBeNull();
  expect(bunFloorRefusal("not-a-version")).toBeNull();
  expect(bunFloorRefusal(MIN_BUN.join("."))).toBeNull();
  expect(bunFloorRefusal("9.9.9")).toBeNull();
});

test("the oh-my-pi forwarder under the current bun stays silent", async () => {
  // The entry path comes from the manifest at run time, so the import is
  // dynamic — this is the module-loading boundary the suite exists for.
  const entry = ompEntry();
  const logged: string[] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    const mod = await import(entry);
    expect(typeof mod.default).toBe("function");
  } finally {
    console.error = realError;
  }
  // The current runtime is at or above the floor (engines.bun >=1.4.0), so
  // the gate has nothing to say and the forwarder stays the lazy real one.
  expect(logged).toEqual([]);
});

test("both TUI entries export the real panel on current Bun", async () => {
  const { default: panel } = await import(
    "../../src/adapters/opencode/tui/panel.tsx"
  );
  expect((await import("../../tui.ts")).default).toBe(panel);
  expect((await import("opencode-self-improvement/tui")).default).toBe(panel);
});

const OLD_BUN = process.env.OSI_OLD_BUN;
const oldBinaryReady = OLD_BUN !== undefined && existsSync(OLD_BUN);
// Only spawned behind oldBinaryReady, which proves OLD_BUN is a string.
const binary = OLD_BUN ?? "";
const oldBunDescribe = oldBinaryReady ? describe : describe.skip;

oldBunDescribe(
  oldBinaryReady
    ? "the entries under the pinned below-floor bun"
    : `the entries under the pinned below-floor bun (skipped: ${SKIP_REASON})`,
  () => {
    const versionOut = oldBinaryReady
      ? run([binary, "--version"], REPO)
      : { exit: 0, stdout: "", stderr: "" };
    const seen = parseBunVersion(versionOut.stdout.trim());

    test("the binary is genuinely below the floor", () => {
      // A healthy binary pointed at OSI_OLD_BUN is a misconfiguration and
      // must fail here, not vacate the legs below.
      if (seen === null)
        throw new Error(
          `the old bun reported no version: ${versionOut.stdout.trim()}`,
        );
      expect(belowFloor(seen)).toBe(true);
    });

    test("the index entry prints the refusal line and exits clean", () => {
      const r = run([binary, join(REPO, "index.ts")], REPO);
      expect(r.exit).toBe(0);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("[opencode-self-improvement]");
      if (seen !== null) expect(r.stderr).toContain(seen.join("."));
      expect(r.stderr).toContain(MIN_BUN.join("."));
      expect(r.stderr).toContain("node:sqlite");
      expect(r.stderr).toContain("no tools and no hooks");
      expect(r.stderr).not.toContain("ResolveMessage");
      expect(r.stderr).not.toContain("bun install");
      expect(r.stderr).not.toContain("failed to load");
      expect(r.stderr).not.toContain("may misbehave");
      // One line, the refusal: the dependency advice and the setup-time
      // "Clear the load error above" line are both gone.
      expect(r.stderr.trim().split("\n")).toHaveLength(1);
    });

    test("the refused definition is valid, silent at setup, and aliased", () => {
      const dir = mkdtempSync(join(tmpdir(), "osi-bun-floor-"));
      try {
        const harness = join(dir, "harness.ts");
        writeFileSync(
          harness,
          `
const mod = await import(process.env.OSI_ENTRY);
const lines: string[] = [];
lines.push("id=" + String(mod.default.id));
lines.push("setupType=" + typeof mod.default.setup);
lines.push("alias=" + String(mod.SelfImprovement === mod.default));
const setupOut: string[] = [];
const realError = console.error;
const realLog = console.log;
console.error = (...args: unknown[]) => {
  setupOut.push(args.map(String).join(" "));
};
console.log = console.error;
await mod.default.setup({});
console.error = realError;
console.log = realLog;
lines.push("setupLines=" + setupOut.length);
process.stdout.write(lines.join("\\n") + "\\n");
`,
        );
        const r = run([binary, harness], dir, {
          OSI_ENTRY: join(REPO, "index.ts"),
        });
        expect(r.exit).toBe(0);
        expect(r.stdout).toContain("id=opencode-self-improvement");
        expect(r.stdout).toContain("setupType=function");
        expect(r.stdout).toContain("alias=true");
        expect(r.stdout).toContain("setupLines=0");
        expect(r.stderr).toContain("[opencode-self-improvement]");
        expect(r.stderr).not.toContain("ResolveMessage");
        expect(r.stderr).not.toContain("bun install");
        expect(r.stderr.trim().split("\n")).toHaveLength(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test.each([
      ["loose TUI entry", join(REPO, "tui.ts")],
      ["packaged TUI entry", "opencode-self-improvement/tui"],
    ])(
      "%s diagnoses old Bun and exports an inert definition",
      (_name, entry) => {
        const probe = `
const { default: panel } = await import(${JSON.stringify(entry)});
if (panel.id !== "self-improvement.tui" || typeof panel.setup !== "function")
  throw new Error("expected a TUI definition");
await panel.setup({});
`;
        const r = run([binary, "--eval", probe], REPO);
        expect(r.exit, r.stderr).toBe(0);
        expect(r.stderr.trim().split("\n")).toHaveLength(1);
        expect(r.stderr).toContain("below the supported minimum");
      },
    );

    test("the public oh-my-pi factory returns an inert extension on old Bun", () => {
      const r = run(
        [
          binary,
          "--eval",
          `
import { createOhMyPiMemory } from "opencode-self-improvement/oh-my-pi";
const extension = createOhMyPiMemory({ options: { autoCapture: false } });
if (typeof extension !== "function")
  throw new Error("expected a synchronous factory");
await extension({});
`,
        ],
        REPO,
      );
      expect(r.exit, r.stderr).toBe(0);
      expect(r.stderr.trim().split("\n")).toHaveLength(1);
      expect(r.stderr).toContain("below the supported minimum");
    });

    test("the oh-my-pi manifest entry refuses, prints once, registers nothing", () => {
      const entry = ompEntry();
      const dir = mkdtempSync(join(tmpdir(), "osi-bun-floor-"));
      try {
        const harness = join(dir, "harness.ts");
        writeFileSync(
          harness,
          `
const counts = { on: 0, registerTool: 0, registerCommand: 0 };
const pi = new Proxy(
  {},
  {
    get(_target, prop) {
      if (typeof prop === "string" && prop in counts) {
        return () => {
          counts[prop] += 1;
        };
      }
      return () => undefined;
    },
  },
);
const mod = await import(process.env.OSI_ENTRY);
const lines: string[] = [];
lines.push("defaultType=" + typeof mod.default);
let forwarded = false;
try {
  await mod.default(pi);
} catch {
  forwarded = true;
}
lines.push("forwarded=" + String(forwarded));
lines.push("counts=" + JSON.stringify(counts));
process.stdout.write(lines.join("\\n") + "\\n");
`,
        );
        const r = run([binary, harness], dir, { OSI_ENTRY: entry });
        expect(r.exit).toBe(0);
        expect(r.stdout).toContain("defaultType=function");
        expect(r.stdout).toContain("forwarded=false");
        expect(r.stdout).toContain('"on":0');
        expect(r.stdout).toContain('"registerTool":0');
        expect(r.stdout).toContain('"registerCommand":0');
        expect(r.stderr).toContain("[opencode-self-improvement]");
        expect(r.stderr).not.toContain("ResolveMessage");
        expect(r.stderr).not.toContain("bun install");
        expect(r.stderr.trim().split("\n")).toHaveLength(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  },
);
