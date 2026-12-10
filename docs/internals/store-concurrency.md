# Store concurrency, publication and permissions

Replacing a store file while other sessions are reading it is the whole
problem. The answer is a book swap, not a page rewrite: the writer builds the
complete new file, then swaps it in under a lock. A reader therefore sees the
old file or the new one, never a half-written record.

How a store file is replaced, what the lock covers, and what the plugin
does and does not do about permissions. The README states the user-visible
rules and links here.

Daily memory writes publish a complete replacement file under that lock, so concurrent readers see the previous or new complete file rather than a partially appended record. Appending a row therefore rewrites the day file (in addition to the existing timestamp-uniqueness read). On Windows, a reader handle that prevents replacement can make the write refuse after the replacement retry window; the previous bytes remain intact and the caller can retry once the handle closes. This publication rule applies to daily memory files, not append-only evidence, use, rejection, or audit logs; [#198](https://github.com/abogartz/opencode-self-improvement/issues/198) tracks the broader read boundary.

The lock covers one **file**, not the store directory. Two sessions writing different days of the same store therefore do not wait on each other. A directory-wide lock was tried first and lost writes: a whole-file publish waits up to two seconds on Windows for a reader to let go of the destination, and with one lock for the directory that wait stops every other writer in the store. Per file it stops only the writers of that file, which is what the publish's safety check needs. The cost is a database plus its write-ahead log per locked file; they exist only while a connection is open, and the number of open connections is bounded. Updates, merge reviews, and snapshot restores share a named lock (`.store-batch.update-order.sqlite`) within a store. Each takes that lock before its day-file locks, so a restore cannot replace either row between consolidation validation and retirement. A writer holds at most one day-file lock at a time. Even a restore for another day can wait behind an update or merge. If the lock times out, the restore returns a busy error and can be retried. Auto-capture coordinates a different resource — how many capture passes may hold the store's single capture seat at once — in its own database (`.capture-gate.sqlite`), created on the first admission when `captureSeatLimit` is on. The one-claim rule: an admission is a single transaction that reaps the seat's expired claims, counts the live ones, and inserts a claim only if the count is under the limit; a claim names its seat key — a constant, one seat per store root, model-independent — the holder process, and an expiry at the request timeout plus a margin, and is released by the holder when its pass finishes. The rule is what bounds concurrent passes across processes without a daemon: every process that shares the store root shares the table, and a claim orphaned by a crashed process expires on its own. The database is local-disk only, like the rest of the store, and carries `0600` permissions.

Two unsupported placements. The write-ahead log needs mmap'd shared memory, which SQLite does not provide on network filesystems, so a memory root on SMB, NFS or a OneDrive-mounted folder is **not supported**: writes there can report a disk I/O error rather than serialise. Configure `OPENCODE_MEMORY_DIR` on local disk. And during the update that introduced this lock, a session still running the previous release honours `<date>.logfmt.lock` while an updated session honours the SQLite lock, so those two do not exclude each other until every running session has restarted.

On POSIX systems, new store directories use owner-only `0700` permissions and new files use `0600` (subject to a more restrictive umask) — including temporary replacements, snapshots, locks, status files and append-only logs. Accessing an existing store removes group/other permissions from its root, and tightens directories and files as they are written. Old descendants are not migrated recursively: a tightened root already stops other users from reaching them.

Three limits on that guarantee, stated plainly because they are privacy limits.

1. If chmod reports `EPERM`, `EROFS`, `EOPNOTSUPP` or `ENOSYS` — an immutable root, a foreign-owned root, or a mount without chmod support — reads stay available under the existing permissions, so owner-only traversal is **not** guaranteed. Fix ownership, mount support or permissions outside the plugin when that guarantee is required.
2. The modes do not revoke handles that are already open, and they do not protect copies or hard links made outside the private root.
3. On Windows the plugin changes no ACLs; privacy there depends entirely on the directory's existing ACL.

A store root that is itself a symlink is refused; configure its real directory instead. Ancestors outside the store are left as they are.
