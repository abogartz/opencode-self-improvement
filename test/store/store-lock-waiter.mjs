// The other side of the store-lock cross-runtime pair: ONE acquisition
// attempt against a lock database another process may hold. Plain
// `node:sqlite` only — no TypeScript loader, no project imports — so the same
// file runs unchanged under Node (what a Pi session runs on) and Bun (what
// the harness runs on).
//
// Protocol: argv is `<absolute-db-path>`. `PRAGMA busy_timeout = 0` is set
// before the attempt: SQLite never waits inside C, and a refusal arrives at
// once — the single-shot `BEGIN IMMEDIATE` IS the question, so a held lock
// must answer busy immediately rather than after a timeout. Prints one JSON
// line describing the outcome, forwarding every field either runtime may
// populate (`code`, `errcode`, `errno`), then exits: 0 acquired, 7 refused by
// SQLite, 2 on misuse.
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

const [dbPath] = process.argv.slice(2);
const memoryDir = process.env.OPENCODE_MEMORY_DIR;
if (!dbPath || !isAbsolute(dbPath) || (memoryDir !== undefined && !isAbsolute(memoryDir))) {
  console.error(
    "usage: store-lock-waiter.mjs <absolute db path>\n" +
      "(OPENCODE_MEMORY_DIR, if set, must be an absolute path)",
  );
  process.exit(2);
}

const db = new DatabaseSync(dbPath);
db.exec("PRAGMA busy_timeout = 0");
try {
  db.exec("BEGIN IMMEDIATE");
  db.exec("ROLLBACK");
  db.close();
  console.log(JSON.stringify({ acquired: true }));
  process.exit(0);
} catch (err) {
  console.log(JSON.stringify({ acquired: false, ...errorFields(err) }));
  process.exit(7);
}
