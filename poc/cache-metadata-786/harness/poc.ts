import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";

const root = "/private/var/folders/52/f2djt5m14xl6vty9dxvf0xk40000gn/T/opencode/ocsi-cache-poc-20261221";
const memory = join(root, "memory2");
const commands = join(root, "commands2");
mkdirSync(memory, { recursive: true });
mkdirSync(commands, { recursive: true });
process.env.OPENCODE_MEMORY_DIR = memory;
process.env.OPENCODE_COMMANDS_DIR = commands;

const packageRoot = "/Users/Alex/.cache/opencode/npm/opencode-self-improvement@latest/1797872407382/node_modules/opencode-self-improvement";
const { loadPlugin } = await import("./harness.ts");
const { formatLine } = await import(`${packageRoot}/src/core/logfmt/format.ts`);
const { memoryRoot } = await import(`${packageRoot}/src/core/config/paths.ts`);
const { setRepoScope } = await import(`${packageRoot}/src/identity/repokey.ts`);
setRepoScope(null);

const rowA = "The proto build runs make proto from the repo root. " + "alpha ".repeat(100);
const rowB = "The helm deploy runs make helm with charts. " + "beta ".repeat(100);
function seed(ts: string, scope: string, content: string) {
  const file = join(memoryRoot(), `${ts.split("T")[0]}.logfmt`);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${formatLine({ ts, type: "pattern", scope, content })}\n`);
}
seed("2026-10-01T09:00:00.000Z", "pattern", rowA);
seed("2026-10-05T09:00:00.000Z", "pattern", rowB);

const loaded = await loadPlugin(join(root, "repo"), { injectBudget: 1200, autoCapture: false });
const sid = "ses-ocsi-cache-poc";
async function delivered(text: string): Promise<string[]> {
  await loaded.sessionHooks.prompt({ sessionID: sid, prompt: { text } });
  const event: { sessionID: string; system: Array<{ type: string; text: string }> } = {
    sessionID: sid,
    system: [],
  };
  await loaded.sessionHooks.context(event);
  return event.system.map((part) => part.text);
}
const partsA = await delivered("proto alpha build make");
const partsB = await delivered("proto beta deploy helm make");
const hash = (parts: string[]) => createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 12);
const core = (parts: string[]) => parts.filter((text) => !text.includes("## Relevant durable memory"));
const block = (parts: string[]) => parts.filter((text) => text.includes("## Relevant durable memory"));
console.log("OCSI blocks", JSON.stringify({ aChars: partsA.join("").length, bChars: partsB.join("").length, aHash: hash(partsA), bHash: hash(partsB), identical: partsA.join("\u0000") === partsB.join("\u0000"), coreIdentical: core(partsA).join("\u0000") === core(partsB).join("\u0000"), coreAHash: hash(core(partsA)), coreBHash: hash(core(partsB)), blockAChars: block(partsA).join("").length, blockBChars: block(partsB).join("").length }));

const config = (await import("/Users/Alex/.config/opencode/opencode.jsonc")).default;
const settings = config.providers.evo.settings;
const nonce = `${Date.now()}`;
async function ask(parts: string[], user: string) {
  const messages = [
    { role: "system", content: `OCSI cache POC ${nonce}` },
    ...parts.map((text) => ({ role: "system", content: text })),
    { role: "user", content: user },
  ];
  const response = await fetch(`${settings.baseURL}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${settings.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "nemochonk",
      messages,
      max_tokens: 1,
      temperature: 0,
      reasoning_effort: "none",
      stream: false,
    }),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(`EVO ${response.status}: ${JSON.stringify(body).slice(0, 500)}`);
  return {
    cached: body.usage?.cached_tokens ?? body.usage?.prompt_tokens_details?.cached_tokens,
    prompt: body.usage?.prompt_tokens,
    cacheHit: body.usage?.gufo?.cache_hit,
    missReason: body.usage?.gufo?.cache_miss_reason,
    commonPrefix: body.usage?.gufo?.cache_common_prefix_tokens,
  };
}
const warm = await ask(partsA, "warm");
const control = await ask(partsA, "next");
const changed = await ask(partsB, "next");
const restored = await ask(partsA, "next");
console.log("requests", JSON.stringify({ warm, control, changed, restored }, null, 2));
await loaded.cleanup();
