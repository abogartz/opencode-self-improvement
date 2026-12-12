// Check-time identity for certificate confinement: the confinement check
// resolves a path, and the open that follows must prove it opened the file
// the check resolved — not a substitute that appeared in the window between.
// O_NOFOLLOW refuses symlink swaps on the platforms that have it; Windows
// has none, so there the {dev, ino} comparison alone carries the refusal at
// open, and on POSIX it additionally catches the regular-file rename swap
// O_NOFOLLOW cannot see. The comparison reaches only as far as the identity
// fields the platform reports — the Windows runner's fields are measured by
// windows-identity-probe.test.ts — and the pair is carried as bigint end to
// end so a 64-bit file index is never rounded on the way to the comparison.
// These tests pin the capture, the comparison, and the classes a POSIX
// runner can exercise deterministically: a regular file renamed over the
// certificate's path between check and open, and a symlink whose own
// identity — not its target's — the check must record. The symlink-swap
// escape itself is pinned by the R7 race in verified-tier.test.ts, which
// only bites on the platforms where the open follows links.
// Hermetic: temp OPENCODE_MEMORY_DIR + temp files; nothing outside the temp
// root is touched, and the only certificates that execute are the store-
// confined echo scripts of the memo describe, under operator opt-in.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evidenceDir, memoryRoot } from "../../src/core/config/paths.ts";
import { type Fields, parseLine } from "../../src/core/logfmt/format.ts";
import { CODE_CHECKED_TAG } from "../../src/core/tags.ts";
import { dateStr } from "../../src/core/time.ts";
import {
  certificateIdentity,
  certificatesFor,
  confineCertificate,
  confineCertificateWithIdentity,
  readCertificateContent,
  sameCertificateFile,
} from "../../src/recall/verify.ts";
import type { Memory } from "../../src/store/model/memory.ts";
import { removeStore } from "../helpers/remove-store.ts";

// The lstat-class guards below need a box that can place a real symlink.
// Probe the capability once — the same discriminator
// windows-identity-probe.test.ts prints as symlinkSync.ok — and record the
// guards as skips where it refuses. The guards used to swallow a
// symlinkSync failure (console.warn plus return), which Bun records as a
// PASS, so a policy-restricted box said the guard ran when it did not; the
// pass/skip count now answers "did the lstat-class guard run on this box".
const canPlaceSymlink = (() => {
  const dir = mkdtempSync(join(tmpdir(), "osi-cert-id-symlink-probe-"));
  try {
    const target = join(dir, "target");
    const link = join(dir, "link");
    writeFileSync(target, "x");
    try {
      symlinkSync(target, link);
      return lstatSync(link).isSymbolicLink();
    } catch {
      return false;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

let root: string;
let evil: string;
let evilRan: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-cert-id-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  mkdirSync(memoryRoot(), { recursive: true });
  // The escape target: a regular file OUTSIDE the memory root, recording that
  // it ran. Swaps in these tests place its bytes (or its link) over a
  // certificate's path; the assertions below are that neither ever executes.
  evil = join(root, "evil.sh");
  evilRan = join(root, "evil-ran");
  writeFileSync(evil, `#!/bin/sh\ntouch '${evilRan}'\nexit 0\n`);
});

afterEach(() => {
  delete process.env.OPENCODE_MEMORY_DIR;
  removeStore(root);
});

function writeCert(name: string, body: string): string {
  const path = join(memoryRoot(), name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  return path;
}

describe("check-time identity capture", () => {
  test("a confined certificate carries the identity of the file the check resolved", () => {
    const path = writeCert("victim.sh", 'echo "benign"');
    const confined = confineCertificateWithIdentity("victim.sh");
    expect(confined).not.toBeNull();
    expect(confined!.path).toBe(realpathSync(path));
    // The capture is bigint: compared against a {bigint:true} stat, so a
    // 64-bit file index cannot round into agreement on either side.
    const st = statSync(path, { bigint: true });
    expect(confined!.dev).toBe(st.dev);
    expect(confined!.ino).toBe(st.ino);
    expect(confined!.size).toBe(Number(st.size));
    expect(confined!.mtimeMs).toBe(Number(st.mtimeMs));
  });

  test("a missing certificate is refused, by both the identity form and the path form", () => {
    expect(confineCertificateWithIdentity("missing.sh")).toBeNull();
    expect(confineCertificate("missing.sh")).toBeNull();
  });

  test("a stat that fails refuses — the vanish window drives the same branch", () => {
    // The file vanishing between confinement and identity capture is an lstat
    // failure, and a missing path is the deterministic way to drive that
    // branch: refuse, never fail into reading something unstat'd.
    expect(certificateIdentity(join(memoryRoot(), "gone.sh"))).toBeNull();
  });

  test.skipIf(!canPlaceSymlink)(
    "a symlink out of the store is still refused by confinement",
    () => {
      symlinkSync(evil, join(memoryRoot(), "launder.sh"));
      expect(confineCertificateWithIdentity("launder.sh")).toBeNull();
      expect(confineCertificate("launder.sh")).toBeNull();
    },
  );

  test.skipIf(!canPlaceSymlink)(
    "the capture rides the link's own identity, not the target's",
    () => {
      // The check must NOT follow links. The open follows them on the
      // platforms without O_NOFOLLOW, so a capture that recorded the TARGET's
      // identity for a symlink would make a link placed over the path compare
      // equal to the file the open lands on — the substitution would pass.
      // A stat-based capture fails exactly this way; this test refuses that
      // edit deterministically, with no race.
      const target = writeCert("target.sh", "exit 0");
      const link = join(memoryRoot(), "alias.sh");
      symlinkSync(target, link);
      const viaLink = certificateIdentity(link);
      expect(viaLink).not.toBeNull();
      const viaTarget = certificateIdentity(realpathSync(target));
      expect(viaTarget).not.toBeNull();
      expect(viaLink!.ino).not.toBe(viaTarget!.ino);
      const linkStat = lstatSync(link, { bigint: true });
      expect(viaLink!.dev).toBe(linkStat.dev);
      expect(viaLink!.ino).toBe(linkStat.ino);
    },
  );
});

describe("identity comparison at open", () => {
  test("the checked file reads through", () => {
    writeCert("victim.sh", 'echo "benign"');
    const confined = confineCertificateWithIdentity("victim.sh")!;
    const content = readCertificateContent(confined);
    expect(content).not.toBeNull();
    expect(content!.toString("utf8")).toContain("benign");
  });

  test("the comparison refuses a different inode or device, synthetic", () => {
    const checked = { dev: 1n, ino: 100n, size: 10, mtimeMs: 0 };
    expect(sameCertificateFile(checked, { ...checked })).toBe(true);
    expect(sameCertificateFile(checked, { ...checked, ino: 101n })).toBe(false);
    expect(sameCertificateFile(checked, { ...checked, dev: 2n })).toBe(false);
    // Identity available: size and mtime are not consulted — the same inode
    // is the same file whatever its bytes now say.
    expect(
      sameCertificateFile(checked, { ...checked, size: 99, mtimeMs: 99 }),
    ).toBe(true);
    // The precision edge itself: above 2^53 the number form folds adjacent
    // values onto one double — Number(2^53) + 1 === Number(2^53). The
    // bigint comparison must still tell the pair apart, because a Windows
    // NTFS file index lives in exactly that range.
    const high = { dev: 1n, ino: 2n ** 53n, size: 10, mtimeMs: 0 };
    expect(sameCertificateFile(high, { ...high, ino: 2n ** 53n + 1n })).toBe(
      false,
    );
  });

  test("a different inode or device refuses through the real open", () => {
    writeCert("victim.sh", "exit 0");
    const confined = confineCertificateWithIdentity("victim.sh")!;
    // The checked identity comes from a SECOND REAL FILE, statted
    // independently, while the open lands on the victim: the assertion is a
    // real substitution, identical in kind on every platform. Arithmetic on
    // an id (ino + 1) silently no-ops once the value exceeds 2^53 — routine
    // for a Windows NTFS file index — and a mutation that cannot differ
    // from the original can never pin a refusal.
    const other = certificateIdentity(writeCert("other.sh", "exit 0"))!;
    expect(other.ino).not.toBe(confined.ino);
    expect(
      readCertificateContent({ ...confined, dev: other.dev, ino: other.ino }),
    ).toBeNull();
    // The device branch has no second real volume to borrow on every
    // runner, so it stays arithmetic — exact as bigint, unlike the
    // number-form mutation it replaces.
    expect(
      readCertificateContent({ ...confined, dev: confined.dev + 1n }),
    ).toBeNull();
    // The non-vacuity guard: the same open with the checked identity reads
    // through, so the refusals above come from the comparison, not a failed
    // open.
    expect(readCertificateContent(confined)).not.toBeNull();
  });

  test("with no inode to compare, size and mtime carry the refusal", () => {
    // ino 0n on both sides would compare equal for any file — the fallback
    // keeps the check non-vacuous where the filesystem reports no inode.
    // Weak by design, and craftable: a substitute built to match size and
    // mtime passes it. It is a floor, not a sound identity test.
    const base = { dev: 0n, ino: 0n, size: 42, mtimeMs: 1000 };
    expect(
      sameCertificateFile(base, { dev: 0n, ino: 0n, size: 42, mtimeMs: 1000 }),
    ).toBe(true);
    expect(sameCertificateFile(base, { ...base, size: 43 })).toBe(false);
    expect(sameCertificateFile(base, { ...base, mtimeMs: 1001 })).toBe(false);

    const path = realpathSync(writeCert("victim.sh", "exit 0\n"));
    // The fixture mirrors the real capture: bigint form, mtimeMs truncated
    // to whole milliseconds. The number form's sub-millisecond fraction
    // never reaches the comparison — capture and opened side both round the
    // same way (this branch is craftable anyway; rounding consistency is
    // not its weakness).
    const st = statSync(path, { bigint: true });
    const noInode = {
      path,
      dev: st.dev,
      ino: 0n,
      size: Number(st.size),
      mtimeMs: Number(st.mtimeMs),
    };
    expect(readCertificateContent(noInode)).not.toBeNull();
    expect(
      readCertificateContent({ ...noInode, size: Number(st.size) + 1 }),
    ).toBeNull();
    expect(
      readCertificateContent({ ...noInode, mtimeMs: Number(st.mtimeMs) + 1 }),
    ).toBeNull();
  });
});

describe("swap refusal through the real open", () => {
  test("a regular-file rename swap between check and open is refused", () => {
    const victim = writeCert("victim.sh", 'echo "benign"');
    const confined = confineCertificateWithIdentity("victim.sh")!;
    // The swap: a regular file from outside the store renamed over the
    // certificate's path. Not a symlink — O_NOFOLLOW would let the open
    // through — so the identity comparison is the only refusal left. The
    // unlink precedes the rename because Windows rename does not replace an
    // existing destination; both steps land before the open, so the swap is
    // deterministic rather than raced.
    rmSync(victim);
    renameSync(evil, victim);
    const st = statSync(victim, { bigint: true });
    expect(st.isFile()).toBe(true);
    expect(st.isSymbolicLink()).toBe(false);
    expect(st.ino).not.toBe(confined.ino);
    expect(readCertificateContent(confined)).toBeNull();
    expect(existsSync(evilRan)).toBe(false);
  });

  test.skipIf(!canPlaceSymlink)(
    "a symlink swap is still refused at open",
    () => {
      const victim = writeCert("victim.sh", 'echo "benign"');
      const confined = confineCertificateWithIdentity("victim.sh")!;
      // Where the platform refuses link creation this is a recorded skip on
      // the probed capability, not a swallowed failure: the rename-swap test
      // above is the refusal that applies on such a box, and the pass/skip
      // count says which one ran.
      rmSync(victim);
      symlinkSync(evil, victim);
      // On POSIX this refuses at the open (O_NOFOLLOW); on Windows the open
      // follows the link and the identity comparison refuses it. Either way
      // the substitute's bytes are never read.
      expect(readCertificateContent(confined)).toBeNull();
      expect(existsSync(evilRan)).toBe(false);
    },
  );

  test("a refusal through the real open records its cert_identity_refused line", () => {
    // The refusal diagnostic is the one thing that lets a future seat answer
    // "is this check holding or vacuous on that box" without a race
    // assertion and a log dig, so the line is pinned here, read back from
    // the day file the writer actually wrote to. Delete the
    // recordSyncBestEffort call in readCertificateContent and this is the
    // test that goes red.
    const victim = writeCert("victim.sh", 'echo "benign"');
    const confined = confineCertificateWithIdentity("victim.sh")!;
    // Branch "id": a regular file renamed over the certificate's path — the
    // swap the identity comparison exists for — driven through the real
    // open, not a synthetic pair.
    rmSync(victim);
    renameSync(evil, victim);
    const swappedIn = statSync(victim, { bigint: true });
    expect(readCertificateContent(confined)).toBeNull();
    // Branch "size_mtime": the ino-less fallback through the same open —
    // the checked side carries ino 0n, so size decides the refusal.
    const other = realpathSync(writeCert("other.sh", "exit 0\n"));
    const st = statSync(other, { bigint: true });
    const noInode = {
      path: other,
      dev: st.dev,
      ino: 0n,
      size: Number(st.size),
      mtimeMs: Number(st.mtimeMs),
    };
    expect(
      readCertificateContent({ ...noInode, size: Number(st.size) + 1 }),
    ).toBeNull();
    // The line's home is join(memoryRoot(), "evidence") — the directory the
    // writer resolves (evidenceDir, src/core/config/paths.ts:48-50) — and
    // the day file it appends to.
    const dayFile = join(evidenceDir(), `${dateStr()}.logfmt`);
    expect(existsSync(dayFile), `no evidence day file at ${dayFile}`).toBe(
      true,
    );
    const refusals = readFileSync(dayFile, "utf8")
      .split("\n")
      .map((line) => parseLine(line))
      .filter(
        (fields): fields is Fields =>
          fields !== null && fields["ev"] === "cert_identity_refused",
      );
    expect(refusals).toHaveLength(2);
    const byBranch = new Map<string, Fields>(
      refusals.map((f) => [String(f["branch"]), f]),
    );
    // branch=id: the line names the branch that refused, and both
    // identities parse back to the files actually compared — checked is the
    // original certificate, opened the swapped-in file's own inode.
    const idLine = byBranch.get("id");
    expect(
      idLine,
      "no cert_identity_refused line with branch=id",
    ).toBeDefined();
    expect(idLine!["checked_dev"]).toBe(confined.dev.toString());
    expect(idLine!["checked_ino"]).toBe(confined.ino.toString());
    expect(idLine!["opened_dev"]).toBe(swappedIn.dev.toString());
    expect(idLine!["opened_ino"]).toBe(swappedIn.ino.toString());
    expect(idLine!["opened_ino"]).not.toBe(idLine!["checked_ino"]);
    // branch=size_mtime: the fallback branch names itself, carries the
    // checked side's zero inode, and the opened identity parses.
    const smLine = byBranch.get("size_mtime");
    expect(
      smLine,
      "no cert_identity_refused line with branch=size_mtime",
    ).toBeDefined();
    expect(smLine!["checked_ino"]).toBe("0");
    expect(smLine!["checked_dev"]).toBe(st.dev.toString());
    expect(smLine!["opened_ino"]).toBe(st.ino.toString());
  });
});

describe("per-render memo (lifetime and key)", () => {
  // certificatesFor shares work WITHIN a render — each distinct certificate
  // CONTENT runs once, however many rows name it — and nothing BETWEEN
  // renders. These two tests pin both edges: hoisting the memo out of the
  // render vouches a premise the tree has since drifted, and keying it on
  // anything but the bytes read hands a row a verdict earned by different
  // bytes. Neither rot is visible in the fan-out without a marker file.
  beforeEach(() => {
    process.env.OPENCODE_MEMORY_ALLOW_CERT_EXEC = "1";
  });
  afterEach(() => {
    delete process.env.OPENCODE_MEMORY_ALLOW_CERT_EXEC;
  });

  function row(over: Partial<Memory>): Memory {
    return {
      ts: "2026-12-11T09:00:00.000Z",
      type: "decision",
      scope: "certs",
      content: "the deployment recipe holds",
      file: "x",
      index: 0,
      ...over,
    };
  }

  test("two renders of the same row re-execute: the memo dies with the render", () => {
    const marker = join(root, "runs");
    writeCert("shared.sh", `echo x >> '${marker}'`);
    const rows = [row({ verify: "shared.sh" })];
    expect(certificatesFor(rows, root).size).toBe(1);
    expect(readFileSync(marker, "utf8").trim().split("\n")).toHaveLength(1);
    // The next render must NOT reuse the verdict: a verdict vouches the
    // tree as of its run, and drift since that run is the one thing a
    // certificate exists to catch.
    expect(certificatesFor(rows, root).size).toBe(1);
    expect(readFileSync(marker, "utf8").trim().split("\n")).toHaveLength(2);
  });

  test("two rows naming different bytes get their own verdict: the key is the content", () => {
    writeCert("ok.sh", 'echo "premise holds"\nexit 0');
    writeCert("bad.sh", 'echo "tree drifted"\nexit 1');
    const rows = [
      row({ ts: "2026-12-11T09:00:01.000Z", verify: "ok.sh" }),
      row({ ts: "2026-12-11T09:00:02.000Z", verify: "bad.sh" }),
    ];
    const rendered = certificatesFor(rows, root);
    const good = rendered.get(rows[0])!;
    const bad = rendered.get(rows[1])!;
    // A memo keyed on anything but the content — a shared slot, a row field
    // — hands one verdict to both rows. Here each row's own bytes decide
    // its own outcome: the passing row earns the vouch, the failing row
    // renders STALE with its own certificate's message.
    expect(good.tags ?? []).toContain(CODE_CHECKED_TAG);
    expect(bad.tags ?? []).not.toContain(CODE_CHECKED_TAG);
    expect(bad.content).toContain("STALE");
    expect(bad.content).toContain("tree drifted");
    expect(good.content).toContain("ok.sh");
  });
});
