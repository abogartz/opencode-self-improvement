// Check-time identity for certificate confinement: the confinement check
// resolves a path, and the open that follows must prove it opened the file
// the check resolved — not a substitute that appeared in the window between.
// O_NOFOLLOW refuses symlink swaps on the platforms that have it; Windows has
// none, so the {dev, ino} comparison carries the refusal everywhere, and on
// POSIX it additionally catches the regular-file rename swap O_NOFOLLOW cannot
// see. These tests pin the capture, the comparison, and the one swap class a
// macOS runner can exercise deterministically: a regular file renamed over the
// certificate's path between check and open. The symlink-swap escape itself is
// pinned by the R7 race in verified-tier.test.ts, which only bites on the
// platforms where the open follows links.
// Hermetic: temp OPENCODE_MEMORY_DIR + temp files; nothing outside the temp
// root is touched, and nothing in these tests executes a certificate.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryRoot } from "../../src/core/config/paths.ts";
import {
  certificateIdentity,
  confineCertificate,
  confineCertificateWithIdentity,
  readCertificateContent,
  sameCertificateFile,
} from "../../src/recall/verify.ts";
import { removeStore } from "../helpers/remove-store.ts";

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
    const st = statSync(path);
    expect(confined!.dev).toBe(st.dev);
    expect(confined!.ino).toBe(st.ino);
    expect(confined!.size).toBe(st.size);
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

  test("a symlink out of the store is still refused by confinement", () => {
    symlinkSync(evil, join(memoryRoot(), "launder.sh"));
    expect(confineCertificateWithIdentity("launder.sh")).toBeNull();
    expect(confineCertificate("launder.sh")).toBeNull();
  });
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
    const checked = { dev: 1, ino: 100, size: 10, mtimeMs: 0 };
    expect(sameCertificateFile(checked, { ...checked })).toBe(true);
    expect(sameCertificateFile(checked, { ...checked, ino: 101 })).toBe(false);
    expect(sameCertificateFile(checked, { ...checked, dev: 2 })).toBe(false);
    // Identity available: size and mtime are not consulted — the same inode
    // is the same file whatever its bytes now say.
    expect(
      sameCertificateFile(checked, { ...checked, size: 99, mtimeMs: 99 }),
    ).toBe(true);
  });

  test("a different inode or device refuses through the real open", () => {
    writeCert("victim.sh", "exit 0");
    const confined = confineCertificateWithIdentity("victim.sh")!;
    expect(
      readCertificateContent({ ...confined, ino: confined.ino + 1 }),
    ).toBeNull();
    expect(
      readCertificateContent({ ...confined, dev: confined.dev + 1 }),
    ).toBeNull();
    // The non-vacuity guard: the same open with the checked identity reads
    // through, so the refusals above come from the comparison, not a failed
    // open.
    expect(readCertificateContent(confined)).not.toBeNull();
  });

  test("with no inode to compare, size and mtime carry the refusal", () => {
    // ino 0 on both sides would compare equal for any file — the fallback
    // keeps the check non-vacuous where the filesystem reports no inode.
    const base = { dev: 0, ino: 0, size: 42, mtimeMs: 1000 };
    expect(
      sameCertificateFile(base, { dev: 0, ino: 0, size: 42, mtimeMs: 1000 }),
    ).toBe(true);
    expect(sameCertificateFile(base, { ...base, size: 43 })).toBe(false);
    expect(sameCertificateFile(base, { ...base, mtimeMs: 1001 })).toBe(false);

    const path = realpathSync(writeCert("victim.sh", "exit 0\n"));
    const st = statSync(path);
    const noInode = {
      path,
      dev: st.dev,
      ino: 0,
      size: st.size,
      mtimeMs: st.mtimeMs,
    };
    expect(readCertificateContent(noInode)).not.toBeNull();
    expect(
      readCertificateContent({ ...noInode, size: st.size + 1 }),
    ).toBeNull();
    expect(
      readCertificateContent({ ...noInode, mtimeMs: st.mtimeMs + 1 }),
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
    const st = statSync(victim);
    expect(st.isFile()).toBe(true);
    expect(st.isSymbolicLink()).toBe(false);
    expect(st.ino).not.toBe(confined.ino);
    expect(readCertificateContent(confined)).toBeNull();
    expect(existsSync(evilRan)).toBe(false);
  });

  test("a symlink swap is still refused at open", () => {
    const victim = writeCert("victim.sh", 'echo "benign"');
    const confined = confineCertificateWithIdentity("victim.sh")!;
    try {
      rmSync(victim);
      symlinkSync(evil, victim);
    } catch {
      // Windows without the symlink privilege cannot place a symlink, and the
      // swap that arrives instead is a regular file — the rename-swap test
      // above is the refusal that applies on this platform. Say so rather
      // than fail a test the platform cannot run.
      console.warn(
        "certificate-identity: symlink swap skipped — this platform cannot create symlinks",
      );
      return;
    }
    // On POSIX this refuses at the open (O_NOFOLLOW); on Windows the open
    // follows the link and the identity comparison refuses it. Either way the
    // substitute's bytes are never read.
    expect(readCertificateContent(confined)).toBeNull();
    expect(existsSync(evilRan)).toBe(false);
  });
});
