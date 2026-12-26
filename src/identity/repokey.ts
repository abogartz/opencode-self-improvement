// Repo identity for memory scoping. A server process can host sessions from
// several workspaces, and setup() can run before the host attaches a session
// location — so identity is resolved PER SESSION from the event stream and
// falls back to the module scope (which itself may be null, never a guessed
// cwd). Every store write stamps it; every model-facing read filters by it.
//
// Two keys, both cheap, with opposite failure modes:
//   key  — sha1 of the normalized origin URL: survives re-clone, moves, and
//          export/import to another machine. Absent when the repo has no
//          origin (fresh or remote-less): sha1 of the NORMALIZED resolved
//          path instead, so repo= is always a bare token — a raw path with
//          a space gets logfmt-quoted, which breaks naive field extraction
//          and can't be hash-compared. path stays the human-readable
//          secondary, so rows stamped before the hash keep matching.
// Rows carry no stamp when their writer had no scope (viewer process,
// tests) and legacy rows predate the field: both read as GLOBAL — visible
// everywhere — which keeps every upgrade non-breaking.
import { createHash } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommandSync } from "../core/runtime/proc.ts";
import { SESSION_CAP } from "../core/lru.ts";

export interface RepoScope {
  key: string;
  path: string;
}

let current: RepoScope | null = null;

export function setRepoScope(scope: RepoScope | null): void {
  current = scope;
}

export function repoScope(): RepoScope | null {
  return current;
}

// git@github.com:Owner/Repo.git / https://GitHub.com/owner/repo/ ->
// github.com/owner/repo — the same repo must hash identically whichever
// remote form (and case) the clone used.
export function normalizeRemote(url: string): string {
  let u = url.trim().toLowerCase();
  u = u.replace(/^(?:https?:\/\/|ssh:\/\/|git:\/\/)/, "");
  u = u.replace(/^git@/, "");
  u = u.replace(/\/$/, "");
  u = u.replace(/\.git$/, "");
  // scp-style "github.com:owner/repo" -> slash form, so every transport of
  // one repo hashes to one id. (First colon only; URL ports in remotes are
  // rarer than the scp form and merely produce a stable different id.)
  u = u.replace(":", "/");
  return u;
}

function git(args: string[], cwd: string): string | null {
  try {
    const p = runCommandSync(args, { cwd, stderr: "ignore" });
    const out = p.stdout?.toString().trim();
    return p.exitCode === 0 && out ? out : null;
  } catch {
    return null;
  }
}

// --- case-sensitivity probe --------------------------------------------
// Folding case by PLATFORM leaked rows across directories: a case-SENSITIVE
// APFS volume is a legitimate macOS choice (and NTFS has per-directory
// sensitivity), where "Foo" and "foo" really are two dirs that must not share
// one repo= key. Probe the filesystem instead: flip one cased character of the
// deepest existing component; if the flipped spelling still names the SAME
// dev+inode without following a symlink at the changed component, the probe
// accepts case folding. A case-variant symlink is an alias, not evidence of
// filesystem case folding. Answers cache per path (volume semantics do not
// change at runtime). The map is FIFO-capped like the session map.
// Undecided — nothing of the path exists, or no
// component carries case — falls back to the old platform rule, which is also
// a no-op whenever the path has no cased characters to fold.
const caseFoldCache = new Map<string, boolean>();

function statOrNull(p: string) {
  try {
    return statSync(p);
  } catch {
    return null;
  }
}

// Return the component whose LAST cased character is flipped. Trim any
// uncased descendants: lstat("Foo/123") would still follow a symlink at Foo,
// whereas lstat("Foo") lets the caller distinguish that alias from a real
// case-insensitive lookup. Index 0 stays untouched for Windows drive letters.
function caseProbePair(
  p: string,
): { original: string; flipped: string } | null {
  for (let i = p.length - 1; i > 0; i--) {
    const c = p[i];
    const f = c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase();
    if (f !== c) {
      const suffix = p.slice(i).search(/[\\/]/);
      const end = suffix < 0 ? p.length : i + suffix;
      return {
        original: p.slice(0, end),
        flipped: p.slice(0, i) + f + p.slice(i + 1, end),
      };
    }
  }
  return null;
}

/**
 * Does the filesystem holding `dir` name-match across case? true = fold is
 * safe; false = "Foo" and "foo" are distinct; null = undecided (fall back to
 * the platform rule). Walks up to the nearest existing component when `dir`
 * itself is gone, and flips an ancestor's name when the deepest name has no
 * case to flip.
 */
export function isCaseInsensitivePath(dir: string): boolean | null {
  const cached = caseFoldCache.get(dir);
  if (cached !== undefined) return cached;
  let cur = dir;
  for (let up = 0; up < 10; up++) {
    const st = statOrNull(cur);
    if (st) {
      const pair = caseProbePair(cur);
      if (pair) {
        let ans = false;
        try {
          const original = lstatSync(pair.original);
          const flipped = lstatSync(pair.flipped);
          ans =
            !original.isSymbolicLink() &&
            !flipped.isSymbolicLink() &&
            original.dev === flipped.dev &&
            original.ino === flipped.ino;
        } catch {
          // Missing or unreadable alternate spelling cannot justify folding.
        }
        if (caseFoldCache.size >= 64)
          caseFoldCache.delete(caseFoldCache.keys().next().value as string);
        caseFoldCache.set(dir, ans);
        return ans;
      }
    }
    const parent = cur.replace(/[\\/]+$/, "").replace(/[\\/][^\\/]*$/, "");
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return null;
}

// Normalize a directory for hashing: symlinks, junctions, and Windows 8.3
// aliases collapse to the real path (realpath), separators unify to "/",
// a trailing separator disappears, and case folds ONLY where the probe says
// the volume folds names itself — never trusting the platform alone.
export function normalizeDirPath(p: string): string {
  let r = p;
  try {
    // Bun's non-native Windows resolver can retain 8.3 aliases. Different hosts
    // may report short and long spellings of the same directory.
    r = process.platform === "win32" ? realpathSync.native(r) : realpathSync(r);
  } catch {
    // deleted/unreadable mid-resolve: hash the given spelling rather than throw
  }
  r = r.replace(/\\/g, "/").replace(/\/+$/, "");
  const fold =
    isCaseInsensitivePath(r) ??
    (process.platform === "win32" || process.platform === "darwin");
  if (fold) r = r.toLowerCase();
  return r || "/";
}

// Probe the nearest available path so disconnecting an origin doesn't
// change the key on a folding volume. Check parents too, since a folding
// leaf can still have case-sensitive ancestors.
function foldsLocalOrigin(path: string): boolean {
  let actual = statOrNull(path);
  while (!actual) {
    const parent = dirname(path);
    if (parent === path) break;
    path = parent;
    actual = statOrNull(path);
  }
  const fold = isCaseInsensitivePath(path);
  if (fold === null)
    return process.platform === "win32" || process.platform === "darwin";
  if (!fold || !actual || actual.ino === 0) return false;
  // Avoid expansions such as ß to SS, which are different filenames.
  const upper = path.replace(/./gu, (c) =>
    c.toUpperCase().length === c.length ? c.toUpperCase() : c,
  );
  return [path.toLowerCase(), upper].every((spelling) => {
    const st = statOrNull(spelling);
    return st?.dev === actual.dev && st.ino === actual.ino;
  });
}

// A local origin is relative to its worktree. Keep hosted URLs and scp
// syntax on the existing transport-independent path.
function originIdentity(remote: string, worktree: string): string {
  let local: string;
  if (/^file:\/\//i.test(remote)) {
    try {
      // Git treats ? and # as filename characters and lets the filesystem
      // follow symlinks before "..". URL parsing would discard both details.
      if (process.platform === "win32") {
        local = fileURLToPath(
          remote.replaceAll("#", "%23").replaceAll("?", "%3F"),
        );
      } else {
        const path = /^file:\/\/(?:localhost)?(\/.*)$/i.exec(remote)?.[1];
        if (!path) return `local\0${remote}`;
        local = decodeURIComponent(path);
      }
    } catch {
      return `local\0${remote}`;
    }
  } else if (!isAbsolute(remote) && /^[^/]+:/.test(remote)) {
    return normalizeRemote(remote);
  } else {
    // POSIX resolves symlinks before a following "..". path.resolve
    // would erase that part of the origin before the filesystem sees it.
    local =
      process.platform === "win32"
        ? resolve(worktree, remote)
        : isAbsolute(remote)
          ? remote
          : `${worktree}/${remote}`;
  }

  // A remote can name a Windows network share. Do not make filesystem
  // requests to it just to derive the repository key.
  if (process.platform === "win32" && /^[\\/]{2}/.test(local))
    return normalizeRemote(remote);

  // Git accepts a missing suffix when only the .git directory exists.
  if (!statOrNull(local) && statOrNull(local + ".git")?.isDirectory())
    local += ".git";
  if (foldsLocalOrigin(local)) return normalizeRemote(remote);
  // Namespace BOTH spellings, including the lowercase one. Otherwise the
  // old shared key would grant one repository access to the other's rows.
  try {
    local = realpathSync.native(local);
  } catch {
    // An unavailable origin still has a case-preserving absolute path.
  }
  return `local\0${local}`;
}

// Resolve the current repo from any start dir (never throws; a non-git dir
// simply scopes by the hash of its own normalized path).
export function resolveRepo(startDir: string): RepoScope {
  const path =
    git(["git", "rev-parse", "--show-toplevel"], startDir) ?? startDir;
  const remote = git(["git", "remote", "get-url", "origin"], path);
  const key = remote
    ? createHash("sha1")
        .update(originIdentity(remote, path))
        .digest("hex")
        .slice(0, 12)
    : createHash("sha1")
        .update(normalizeDirPath(path))
        .digest("hex")
        .slice(0, 12);
  return { key, path };
}

// --- per-session identity -----------------------------------------------------
// Learned from session events (created / execution.started / moved). Bounded
// by the shared session cap imported from core/lru.ts, so the two caps cannot
// drift: a long-lived server must not grow this with every session
// ever seen.
const byDir = new Map<string, RepoScope>();
const bySession = new Map<string, { dir: string; scope: RepoScope }>();

/** Opaque binding identity, replaced even when a session moves away and back. */
export function sessionBindingToken(sid: string): object | undefined {
  return bySession.get(sid);
}

function scopeForDir(dir: string): RepoScope {
  let s = byDir.get(dir);
  if (!s) {
    s = resolveRepo(dir);
    byDir.set(dir, s);
  }
  return s;
}

export function rememberSessionDir(sid: string, dir: string): void {
  provisional.delete(sid);
  const prev = bySession.get(sid);
  if (prev && prev.dir === dir) return;
  bySession.set(sid, { dir, scope: scopeForDir(dir) });
  while (bySession.size > SESSION_CAP)
    bySession.delete(bySession.keys().next().value as string);
}

// A binding learned from a fallback, not from the session's own identity. A
// plugin instance may resolve an UNKNOWN session to its own setup location —
// the caller reached this instance, so this workspace is the caller's repo as
// far as the flow can know (never the module scope, which belongs to whoever
// loaded LAST, residual multi-setup gap). Real identity from the event
// stream or the session-row API always replaces a provisional binding.
const provisional = new Set<string>();

export function bindSessionProvisional(
  sid: string,
  dir: string | undefined,
): void {
  if (!sid || sid === "?" || !dir || bySession.has(sid)) return;
  rememberSessionDir(sid, dir);
  provisional.add(sid);
}

// A host's own answer that may be out of date: better than a guess at this
// workspace, never better than a firm binding.
export function bindSessionStandIn(sid: string, dir: string): void {
  if (sessionDirFirm(sid)) return;
  rememberSessionDir(sid, dir);
  provisional.add(sid);
}

// sessionDir, but only when the binding is FIRM (learned from the session's
// own events or the session row) — the guard for lookups that must not stop
// early on a provisional guess.
export function sessionDirFirm(sid?: string): string | undefined {
  if (sid && provisional.has(sid)) return undefined;
  return sessionDir(sid);
}

export function sessionDir(sid?: string): string | undefined {
  if (!sid || sid === "?") return undefined;
  return bySession.get(sid)?.dir;
}

// The scope a write/read belongs to: the session's when known, else the
// module scope (null = unscoped process = global rows).
export function repoScopeFor(sid?: string): RepoScope | null {
  if (sid && sid !== "?") {
    const e = bySession.get(sid);
    if (e) return e.scope;
  }
  return current;
}

// The scope of a session bound from the event stream / session-row API, with
// NO module-scope fallback. Read paths that carry a caller's session identity
// resolve through this: an unbound session must fail closed to global rows
//, never inherit a module scope that belongs to another workspace (or
// is null, which the ambient reader has always read as "everything").
export function sessionScope(sid?: unknown): RepoScope | undefined {
  if (!isNamedSid(sid)) return undefined;
  return bySession.get(sid)?.scope;
}

/** Did the host actually name a session? ("?" and absent mean nobody.) */
export function isNamedSid(sid: unknown): sid is string {
  return typeof sid === "string" && sid !== "" && sid !== "?";
}

// The repository a DURABLE WRITE belongs to — the write-side twin of
// sessionScope, and deliberately not `repoScopeFor`: that helper's last resort
// is the module scope, which is the identity of whoever called setup() LAST.
// Reading with the wrong owner can only ever show too little (an unbound
// session reads global rows and nothing else), but writing with the wrong owner
// MOVES private content into a repository that cannot recall where it came
// from — and a null module scope turns the same write into an unstamped, hence
// global, row that every other project then reads. So an identity the host
// named but never resolved has NO write target: `ok:false`, which callers must
// refuse rather than downgrade. A caller that names nobody (viewer process,
// restore, scripts, unit tests) keeps the historical module-scope answer,
// including "no scope at all" — that is the deliberate admin path.
export type WriteTarget =
  | { ok: true; scope: RepoScope | null }
  | { ok: false; sid: string };

export function writeTarget(sid?: unknown): WriteTarget {
  if (!isNamedSid(sid)) return { ok: true, scope: current };
  const scope = sessionScope(sid);
  return scope ? { ok: true, scope } : { ok: false, sid };
}

export function resetSessionScopes(): void {
  bySession.clear();
  byDir.clear();
  provisional.clear();
}
