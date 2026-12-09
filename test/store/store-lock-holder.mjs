// One side of the store-lock cross-runtime pair: take a lock database with
// BEGIN IMMEDIATE and sit on it. Plain `node:sqlite` only — no TypeScript
// loader, no project imports — so the same file runs unchanged under both
// interpreters a store can face: Node (what a Pi session runs on) and Bun
// (what the harness runs on). What this file pins is therefore the SQLite
// locking layer itself, which is what the store's mutex rests on.
//
// Protocol: argv is `<absolute-db-path> <hold-ms> [probe]`. Once the
// transaction is open the script writes `HELD` into `<db-path>.held`, so a
// supervisor can tell "holding" from "still starting". Without `probe` it
// wakes after the hold, rolls back, and exits 0. With `probe` it rolls back,
// attempts BEGIN IMMEDIATE again on the SAME connection, and writes the
// outcome as one JSON line into `<db-path>.probe` before exiting 0 — that is
// the shape SQLite returns when the file behind an open handle was replaced
// underneath it. A supervisor that wants a holder which never rolled back
// kills the process before the hold expires.
import { writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Every numeric/name field either runtime may populate on a SQLite error. */
function errorFields(err) {
  const e = err ?? {};
  return {
    code: typeof e.code === "string" ? e.code : null,
    errcode: typeof e.errcode === "number" ? e.errcode : null,
    errno: typeof e.errno === "number" ? e.errno : null,
    message: String(e.message ?? e),
  };
}

const [dbPath, holdRaw, probeFlag] = process.argv.slice(2);
const holdMs = Number(holdRaw);
const memoryDir = process.env.OPENCODE_MEMORY_DIR;
if (
  !dbPath ||
  !isAbsolute(dbPath) ||
  (memoryDir !== undefined && !isAbsolute(memoryDir)) ||
  !Number.isInteger(holdMs) ||
  holdMs < 0
) {
  console.error(
    "usage: store-lock-holder.mjs <absolute db path> <hold ms> [probe]\n" +
      "(OPENCODE_MEMORY_DIR, if set, must be an absolute path)",
  );
  process.exit(2);
}
const probe = probeFlag === "probe";

const db = new DatabaseSync(dbPath);
db.exec("PRAGMA busy_timeout = 0");
db.exec("BEGIN IMMEDIATE");
writeFileSync(`${dbPath}.held`, "HELD\n");

setTimeout(() => {
  // Past the sleep the connection may point at a replaced file, so every
  // remaining step reports into the probe line instead of throwing.
  let report = { rolledBack: true };
  try {
    db.exec("ROLLBACK");
  } catch (err) {
    report = { rolledBack: false, ...errorFields(err) };
  }
  if (probe) {
    try {
      db.exec("BEGIN IMMEDIATE");
      db.exec("ROLLBACK");
      report.reacquired = true;
    } catch (err) {
      report.reacquired = false;
      Object.assign(report, errorFields(err));
    }
    writeFileSync(`${dbPath}.probe`, `${JSON.stringify(report)}\n`);
  }
  process.exit(0);
}, holdMs);
