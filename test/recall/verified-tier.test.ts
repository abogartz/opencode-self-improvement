// Verified-memory tier: the three certificate outcomes (pass, fail,
// infrastructure failure) across the five model-facing channels — injection,
// contextual pull, recall tool, compaction anchor, frontier — plus the two
// confinement properties the execution surface owes: a certificate path that
// resolves outside the memory root is refused and never runs, and the child
// inherits a minimal environment. The F1 case is pinned on every channel: a
// row capture already code-checked, whose certificate then fails, must render
// STALE with NO [code-checked] marker and NO "rely on it" caveat — the tag may
// only ever mean "this render's certificate passed". The F2 companion is the
// fail-open half: a code-checked row whose certificate could not run (missing
// or refused) renders WITHOUT the marker — no certificate passed, so nothing
// vouches for it.
// Hermetic: temp OPENCODE_MEMORY_DIR + temp repo dirs + `sh` certificates
// written into the store, nothing real touched.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register as registerRecallTool } from "../../src/tools/recall.ts";
import { AUTO_CAPTURE_TAG, CODE_CHECKED_TAG } from "../../src/core/tags.ts";
import { memoryRoot } from "../../src/core/config/paths.ts";
import { formatLine } from "../../src/core/logfmt/format.ts";
import { resetState } from "../../src/core/state.ts";
import {
  rememberSessionDir,
  resetSessionScopes,
  setRepoScope,
} from "../../src/identity/repokey.ts";
import { compactionAnchor } from "../../src/inject/anchor.ts";
import { systemDigest } from "../../src/inject/digest.ts";
import { type TransformOutput, contextualPull } from "../../src/inject/pull.ts";
import { selectRelevant } from "../../src/recall/relevant.ts";
import {
  certificatesFor,
  runCertificate,
  VERIFIED_CAVEAT_BODY,
} from "../../src/recall/verify.ts";
import { type Memory } from "../../src/store/model/memory.ts";
import type { ToolDeps, ToolEditorLike } from "../../src/tools/deps.ts";
import { removeStore } from "../helpers/remove-store.ts";

const SID = "ses-verified-tier";
const VOUCH = "Rely on them directly";

let root: string;
let repo: string;
let evil: string;
let evilRan: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-verified-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  // The suite's certs exercise the engine UNDER opt-in: every case below
  // assumes the operator granted execution. The gate's own default-off
  // behavior is pinned in the dedicated describe at the end of the file,
  // with one per-channel default-off pin inside each channel describe.
  process.env.OPENCODE_MEMORY_ALLOW_CERT_EXEC = "1";
  mkdirSync(memoryRoot(), { recursive: true });
  repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  // The escape target: a script OUTSIDE the memory root that records that it
  // ran. Every confinement case asserts this file never appears.
  evil = join(root, "evil.sh");
  evilRan = join(root, "evil-ran");
  writeFileSync(evil, `#!/bin/sh\ntouch '${evilRan}'\nexit 0\n`);
  resetState();
  resetSessionScopes();
  rememberSessionDir(SID, repo);
});

afterEach(() => {
  setRepoScope(null);
  resetSessionScopes();
  delete process.env.OPENCODE_MEMORY_DIR;
  delete process.env.OSI_LEAK_MARKER;
  removeStore(root);
  delete process.env.OPENCODE_MEMORY_ALLOW_CERT_EXEC;
});

function writeCert(name: string, body: string): string {
  writeFileSync(join(memoryRoot(), name), `#!/bin/sh\n${body}\n`);
  return name;
}

const PASS = "pass.sh";
const FAIL = "fail.sh";
const SLOW = "slow.sh";

function seedCerts(): void {
  writeCert(PASS, 'echo "premise holds"\nexit 0');
  writeCert(FAIL, 'echo "tree drifted"\nexit 1');
  writeCert(SLOW, "sleep 7");
}

function row(over: Partial<Memory>): Memory {
  return {
    ts: "2026-12-06T09:00:00.000Z",
    type: "decision",
    scope: "certs",
    content: "the deployment recipe holds",
    file: "x",
    index: 0,
    ...over,
  };
}

// Store-side seed: the day-file line shape load.ts parses, with the verify
// field and the tags it splits on commas.
function seedRow(m: Memory): void {
  const file = join(memoryRoot(), `${m.ts.split("T")[0]}.logfmt`);
  appendFileSync(
    file,
    formatLine({
      ts: m.ts,
      type: m.type,
      scope: m.scope,
      content: m.content,
      ...(m.verify ? { verify: m.verify } : {}),
      ...(m.tags ? { tags: m.tags.join(",") } : {}),
      status: m.status ?? "settled",
    }) + "\n",
  );
}

describe("runCertificate — outcomes", () => {
  test("a clean exit is VERIFIED with the script's own output", () => {
    seedCerts();
    const v = runCertificate(PASS, repo);
    expect(v).toEqual({ stale: false, output: "premise holds" });
  });

  test("a non-zero exit is STALE, quoting what the script said", () => {
    seedCerts();
    const v = runCertificate(FAIL, repo);
    expect(v?.stale).toBe(true);
    expect(v?.output).toContain("tree drifted");
  });

  test("a missing script fails open — the row renders plain, never STALE", () => {
    seedCerts();
    expect(runCertificate("nope.sh", repo)).toBeNull();
  });

  test("a directory named as a certificate fails open — never a false STALE", () => {
    mkdirSync(join(memoryRoot(), "dir-cert"));
    expect(runCertificate("dir-cert", repo)).toBeNull();
  });

  test("an overrun fails open at the cost gate", () => {
    seedCerts();
    expect(runCertificate(SLOW, repo)).toBeNull();
  });
});

describe("runCertificate — confinement and environment", () => {
  test("a traversal path is refused and the script never runs", () => {
    const v = runCertificate("../evil.sh", repo);
    expect(v).toBeNull();
    expect(existsSync(evilRan)).toBe(false);
  });

  test("an absolute path outside the store is refused", () => {
    expect(runCertificate(evil, repo)).toBeNull();
    expect(existsSync(evilRan)).toBe(false);
  });

  test("a symlink inside the store cannot launder a path outside it", () => {
    symlinkSync(evil, join(memoryRoot(), "link.sh"));
    expect(runCertificate("link.sh", repo)).toBeNull();
    expect(existsSync(evilRan)).toBe(false);
  });

  test("the child env is minimal: REPO_DIR and PATH, nothing inherited", () => {
    process.env.OSI_LEAK_MARKER = "leaked";
    const envCert = writeCert("env.sh", "env");
    const v = runCertificate(envCert, repo);
    expect(v?.stale).toBe(false);
    expect(v?.output).toContain("REPO_DIR=");
    expect(v?.output).toContain("PATH=");
    expect(v?.output).not.toContain("OSI_LEAK_MARKER");
  });
});

describe("injection channel (selectRelevant)", () => {
  async function inject(m: Memory): Promise<string> {
    const sel = await selectRelevant(
      "deployment recipe",
      3,
      [m],
      undefined,
      undefined,
      { repoDir: repo },
    );
    return sel.block;
  }

  test("a passing certificate renders the marker and the vouch", async () => {
    seedCerts();
    const block = await inject(row({ verify: PASS, tags: [AUTO_CAPTURE_TAG] }));
    expect(block).toContain("[code-checked]");
    expect(block).toContain(VOUCH);
    expect(block).toContain("premise certificate:");
    expect(block).not.toContain("read-only");
  });

  test("F1: a failed certificate strips the inherited tag — no marker, no vouch", async () => {
    seedCerts();
    const block = await inject(
      row({
        verify: FAIL,
        // The shape capture writes on a row whose numeric claim agreed with
        // the tree: code-checked BEFORE any certificate ran.
        tags: [AUTO_CAPTURE_TAG, CODE_CHECKED_TAG],
      }),
    );
    expect(block).toContain("STALE (premise certificate failed)");
    expect(block).not.toContain("[code-checked]");
    expect(block).not.toContain(VOUCH);
    expect(block).not.toContain(VERIFIED_CAVEAT_BODY);
  });

  test("a failed certificate without a prior tag renders STALE, no vouch", async () => {
    seedCerts();
    const block = await inject(row({ verify: FAIL, tags: [AUTO_CAPTURE_TAG] }));
    expect(block).toContain("STALE (premise certificate failed)");
    expect(block).not.toContain("[code-checked]");
    expect(block).not.toContain(VOUCH);
  });

  test("an infrastructure failure fails open: the row renders plain", async () => {
    seedCerts();
    const block = await inject(
      row({ verify: "nope.sh", tags: [AUTO_CAPTURE_TAG] }),
    );
    expect(block).toContain("[unverified]");
    expect(block).not.toContain("STALE");
    expect(block).not.toContain("premise certificate:");
    expect(block).not.toContain(VOUCH);
  });

  test("F2: a missing certificate fails open WITHOUT the inherited marker", async () => {
    seedCerts();
    const block = await inject(
      row({ verify: "nope.sh", tags: [AUTO_CAPTURE_TAG, CODE_CHECKED_TAG] }),
    );
    expect(block).toContain("[unverified]");
    expect(block).not.toContain("[code-checked]");
    expect(block).not.toContain(VOUCH);
    expect(block).not.toContain("STALE");
  });

  test("F2: a refused certificate also strips the inherited marker", async () => {
    seedCerts();
    const block = await inject(
      row({
        verify: "../evil.sh",
        tags: [AUTO_CAPTURE_TAG, CODE_CHECKED_TAG],
      }),
    );
    expect(block).toContain("[unverified]");
    expect(block).not.toContain("[code-checked]");
    expect(block).not.toContain(VOUCH);
    expect(existsSync(evilRan)).toBe(false);
  });

  test("a directory certificate renders the row plain — no false STALE", async () => {
    mkdirSync(join(memoryRoot(), "dir-cert"));
    const block = await inject(
      row({ verify: "dir-cert", tags: [AUTO_CAPTURE_TAG] }),
    );
    expect(block).toContain("[unverified]");
    expect(block).not.toContain("STALE");
    expect(block).not.toContain("(no output)");
  });
});

describe("pull channel (contextualPull)", () => {
  async function pullText(): Promise<string> {
    const out = { output: "table_manager.save failed" };
    await contextualPull(
      {
        tool: "grep",
        args: { pattern: "table_manager.save" },
        sessionID: SID,
      },
      out,
      1200,
    );
    return out.output;
  }

  test("a passing certificate rides the pull tail with the vouch", async () => {
    seedCerts();
    seedRow(
      row({
        content: "use table_manager.save(config, opts) to persist",
        verify: PASS,
        tags: [AUTO_CAPTURE_TAG],
      }),
    );
    const text = await pullText();
    expect(text).toContain("[code-checked]");
    expect(text).toContain(VOUCH);
    expect(text).not.toContain("read-only");
  });

  test("F1: a failed certificate strips the inherited tag on the pull too", async () => {
    seedCerts();
    seedRow(
      row({
        content: "use table_manager.save(config, opts) to persist",
        verify: FAIL,
        tags: [AUTO_CAPTURE_TAG, CODE_CHECKED_TAG],
      }),
    );
    const text = await pullText();
    expect(text).toContain("STALE (premise certificate failed)");
    expect(text).not.toContain("[code-checked]");
    expect(text).not.toContain(VOUCH);
  });

  test("default off: a verified row renders plain on the pull too", async () => {
    // N2: the pull channel's own default-off pin, not just the shared
    // chokepoint call graph. The row still arrives; the verification layer
    // does not.
    delete process.env.OPENCODE_MEMORY_ALLOW_CERT_EXEC;
    seedCerts();
    seedRow(
      row({
        content: "use table_manager.save(config, opts) to persist",
        verify: PASS,
        tags: [AUTO_CAPTURE_TAG],
      }),
    );
    const text = await pullText();
    expect(text).toContain("use table_manager.save(config, opts) to persist");
    expect(text).toContain("[unverified]");
    expect(text).not.toContain("[code-checked]");
    expect(text).not.toContain(VOUCH);
    expect(text).not.toContain("premise certificate:");
  });
});

describe("recall tool channel (memory_recall)", () => {
  function loadTool(): {
    execute: (args: unknown, ctx?: unknown) => Promise<{ content: string }>;
  } {
    const tools: Array<{
      name: string;
      execute: (args: unknown, ctx?: unknown) => Promise<{ content: string }>;
    }> = [];
    const editor = {
      add: (spec: (typeof tools)[number]) => tools.push(spec),
    } as unknown as ToolEditorLike;
    const deps = {
      toolIds: () => ({ sid: SID, call: "call-cert" }),
      bindSessionIdentity: async () => {},
      ownerlessWriter: () => null,
      refuseOwnerlessWrite: async () => ({ content: "" }),
      gateContext: () => ({}),
      sessions: {},
      noteHits: async () => {},
    } as unknown as ToolDeps;
    registerRecallTool(editor, deps);
    const tool = tools.find((t) => t.name === "memory_recall");
    if (!tool) throw new Error("memory_recall was not registered");
    return tool;
  }

  test("a passing certificate renders the marker and the vouch", async () => {
    seedCerts();
    seedRow(row({ verify: PASS, tags: [AUTO_CAPTURE_TAG] }));
    const { content } = await loadTool().execute({ limit: 5 }, {});
    expect(content).toContain("[code-checked]");
    expect(content).toContain(VOUCH);
    expect(content).not.toContain("read-only");
  });

  test("F1: a failed certificate strips the inherited tag on recall too", async () => {
    seedCerts();
    seedRow(
      row({
        verify: FAIL,
        tags: [AUTO_CAPTURE_TAG, CODE_CHECKED_TAG],
      }),
    );
    const { content } = await loadTool().execute({ limit: 5 }, {});
    expect(content).toContain("STALE (premise certificate failed)");
    expect(content).not.toContain("[code-checked]");
    expect(content).not.toContain(VOUCH);
  });

  test("default off: a verified row renders plain on recall too", async () => {
    // N2: the recall tool's own default-off pin, beside the injection pin.
    delete process.env.OPENCODE_MEMORY_ALLOW_CERT_EXEC;
    seedCerts();
    seedRow(row({ verify: PASS, tags: [AUTO_CAPTURE_TAG] }));
    const { content } = await loadTool().execute({ limit: 5 }, {});
    expect(content).toContain("the deployment recipe holds");
    expect(content).toContain("[unverified]");
    expect(content).not.toContain("[code-checked]");
    expect(content).not.toContain(VOUCH);
    expect(content).not.toContain("premise certificate:");
  });
});

describe("operator opt-in gate (OPENCODE_MEMORY_ALLOW_CERT_EXEC)", () => {
  test("default off: the certificate never runs and runCertificate returns null", () => {
    delete process.env.OPENCODE_MEMORY_ALLOW_CERT_EXEC;
    seedCerts();
    const marker = join(root, "gate-ran");
    writeCert("gate.sh", `touch '${marker}'\nexit 0`);
    expect(runCertificate("gate.sh", repo)).toBeNull();
    expect(existsSync(marker)).toBe(false);
  });

  test("default off: a verified row renders plain on the injection channel", async () => {
    delete process.env.OPENCODE_MEMORY_ALLOW_CERT_EXEC;
    seedCerts();
    const sel = await selectRelevant(
      "deployment recipe",
      3,
      [row({ verify: PASS, tags: [AUTO_CAPTURE_TAG] })],
      undefined,
      undefined,
      { repoDir: repo },
    );
    // The positive half of the plain-render promise: the row still reaches
    // the model — content and the plain-render marker — only the
    // verification layer is absent.
    expect(sel.block).toContain("the deployment recipe holds");
    expect(sel.block).toContain("[unverified]");
    expect(sel.block).not.toContain("[code-checked]");
    expect(sel.block).not.toContain(VOUCH);
    expect(sel.block).not.toContain("premise certificate:");
  });

  test("the gate is read per call: a flip between two calls takes effect", () => {
    // P3b's no-cache property, pinned on the gate itself: nothing latches at
    // module load, so the second call sees the flag the first call did not.
    delete process.env.OPENCODE_MEMORY_ALLOW_CERT_EXEC;
    seedCerts();
    expect(runCertificate(PASS, repo)).toBeNull();
    process.env.OPENCODE_MEMORY_ALLOW_CERT_EXEC = "1";
    expect(runCertificate(PASS, repo)).toEqual({
      stale: false,
      output: "premise holds",
    });
    delete process.env.OPENCODE_MEMORY_ALLOW_CERT_EXEC;
    expect(runCertificate(PASS, repo)).toBeNull();
  });

  test("truthy values enable execution — same set as OPENCODE_MEMORY_ALLOW_OUTSIDE_PATHS", () => {
    seedCerts();
    for (const v of ["1", "true", "yes", "on", "TRUE", " Yes "]) {
      process.env.OPENCODE_MEMORY_ALLOW_CERT_EXEC = v;
      expect(runCertificate(PASS, repo)).toEqual({
        stale: false,
        output: "premise holds",
      });
    }
  });

  test("falsy and unrecognized values keep execution off — escape shapes of the predicate", () => {
    // The gate's verdict null DISCARDS the vouch, so every shape that must
    // NOT read as truthy is pinned here: unset, empty, and the near-misses.
    seedCerts();
    for (const v of [
      "",
      "0",
      "off",
      "false",
      "no",
      "maybe",
      "2",
      "true-ish",
      "  ",
    ]) {
      process.env.OPENCODE_MEMORY_ALLOW_CERT_EXEC = v;
      expect(runCertificate(PASS, repo)).toBeNull();
    }
    delete process.env.OPENCODE_MEMORY_ALLOW_CERT_EXEC;
    expect(runCertificate(PASS, repo)).toBeNull();
  });
});

describe("certificatesFor — fail-open contract", () => {
  test("a fail-open row that carried the tag is returned with it stripped", () => {
    seedCerts();
    const m = row({
      verify: "nope.sh",
      tags: [AUTO_CAPTURE_TAG, CODE_CHECKED_TAG],
    });
    const map = certificatesFor([m], repo);
    expect(map.size).toBe(1);
    expect(map.get(m)?.tags).toEqual([AUTO_CAPTURE_TAG]);
    expect(map.get(m)?.content).toBe(m.content);
  });

  test("a fail-open row without the tag stays out of the map", () => {
    seedCerts();
    const m = row({ verify: "nope.sh", tags: [AUTO_CAPTURE_TAG] });
    expect(certificatesFor([m], repo).size).toBe(0);
  });
});

describe("compaction anchor channel (compactionAnchor)", () => {
  test("a failed certificate rides the anchor as STALE, marker stripped", async () => {
    seedCerts();
    seedRow(row({ verify: FAIL, tags: [AUTO_CAPTURE_TAG, CODE_CHECKED_TAG] }));
    const block = await compactionAnchor(12, SID);
    expect(block).toContain("STALE (premise certificate failed)");
    expect(block).not.toContain("[code-checked]");
  });

  test("a passing certificate rides the anchor vouched", async () => {
    seedCerts();
    seedRow(row({ verify: PASS, tags: [AUTO_CAPTURE_TAG] }));
    const block = await compactionAnchor(12, SID);
    expect(block).toContain("[code-checked]");
    expect(block).toContain("premise certificate:");
  });
});

describe("frontier channel (systemDigest)", () => {
  async function frontierText(): Promise<string> {
    const output: TransformOutput = { system: [] };
    await systemDigest({ sessionID: SID }, output);
    return output.system.join("\n");
  }

  test("a failed certificate rides the frontier as STALE, marker stripped", async () => {
    seedCerts();
    seedRow(
      row({
        verify: FAIL,
        tags: [AUTO_CAPTURE_TAG, CODE_CHECKED_TAG],
        status: "open",
      }),
    );
    const block = await frontierText();
    expect(block).toContain("STALE (premise certificate failed)");
    expect(block).not.toContain("[code-checked]");
  });

  test("a passing certificate rides the frontier vouched", async () => {
    seedCerts();
    seedRow(row({ verify: PASS, tags: [AUTO_CAPTURE_TAG], status: "open" }));
    const block = await frontierText();
    expect(block).toContain("[code-checked]");
    expect(block).toContain("premise certificate:");
  });

  test("a budget the header alone exhausts skips certificate execution", async () => {
    const ran = join(root, "cert-ran");
    writeFileSync(
      join(memoryRoot(), "record.sh"),
      `#!/bin/sh\ntouch '${ran}'\nexit 0\n`,
    );
    seedRow(row({ verify: "record.sh", status: "open" }));
    const output: TransformOutput = { system: [] };
    await systemDigest({ sessionID: SID }, output, { frontierBudget: 10 });
    const block = output.system.join("\n");
    expect(block).toContain("## Open threads (frontier)");
    expect(block).toContain("open thread omitted");
    expect(existsSync(ran)).toBe(false);
  });
});
