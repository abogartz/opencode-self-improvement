import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { ADAPTER_API_VERSION } from "opencode-self-improvement/host";
import openCode from "osi-external-opencode";

assert.equal(ADAPTER_API_VERSION, "0.2.0");
const touched: PropertyKey[] = [];
const host = new Proxy(
  {},
  {
    get(_target, key) {
      touched.push(key);
      throw new Error(`Host accessed before version rejection: ${String(key)}`);
    },
  },
);
const mismatch =
  /Adapter API mismatch: adapter requires "0\.1\.0"; engine provides 0\.2\.0/;
await assert.rejects(
  Promise.resolve().then(() => openCode.setup!(host as never)),
  mismatch,
);
assert.deepEqual(touched, []);
assert.equal(existsSync(process.env.OPENCODE_MEMORY_DIR!), false);
console.log(
  "The extracted OpenCode adapter rejects an incompatible engine before accessing host ports",
);
