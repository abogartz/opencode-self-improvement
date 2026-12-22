import { appendFileSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";

const base = "/private/var/folders/52/f2djt5m14xl6vty9dxvf0xk40000gn/T/opencode/ocsi-version-ab-20261221";
const version = process.argv[2];
if (version !== "loaded" && version !== "local-head") throw new Error("usage: bun fixture.ts loaded|local-head");
const memory = join(base, `fixture-memory-${version}`);
const commands = join(base, `fixture-commands-${version}`);
rmSync(memory, { recursive: true, force: true });
rmSync(commands, { recursive: true, force: true });
mkdirSync(memory, { recursive: true });
mkdirSync(commands, { recursive: true });
process.env.OPENCODE_MEMORY_DIR = memory;
process.env.OPENCODE_COMMANDS_DIR = commands;

const { loadPlugin } = await import(`./${version}/test/harness.ts`);
const { formatLine } = await import(`./${version}/src/core/logfmt/format.ts`);
const { memoryRoot } = await import(`./${version}/src/core/config/paths.ts`);
const { setRepoScope } = await import(`./${version}/src/identity/repokey.ts`);
setRepoScope(null);

const rows = [
  ["2026-10-01T09:00:00.000Z", "build", "The widget alpha build runs make all from the repo root."],
  ["2026-10-05T09:00:00.000Z", "deploy", "The widget beta deploy runs make deploy with helm."],
] as const;
for (const [ts, scope, content] of rows) {
  const file = join(memoryRoot(), `${ts.split("T")[0]}.logfmt`);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${formatLine({ ts, type: "pattern", scope, content })}\n`);
}

mkdirSync(join(base, "repo"), { recursive: true });
const loaded = await loadPlugin(join(base, "repo"), { injectBudget: 1200, autoCapture: false });
const sid = `ses-cache-fixture-${version}`;
async function delivered(text: string): Promise<string[]> {
  await loaded.sessionHooks.prompt({ sessionID: sid, prompt: { text } });
  const event: { sessionID: string; system: Array<{ type: string; text: string }> } = { sessionID: sid, system: [] };
  await loaded.sessionHooks.context(event);
  return event.system.map((part) => part.text);
}
const prompts = [
  "widget alpha build make",
  "widget beta deploy helm make",
  "widget alpha build make deploy",
  "widget beta deploy make helm",
  "widget alpha beta make deploy helm",
];
const parts = [];
for (const prompt of prompts) parts.push(await delivered(prompt));
const hash = (parts: string[]) => createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 12);
const block = (parts: string[]) => parts.filter((text) => text.includes("## Relevant durable memory")).join("\u0000");
console.log("delivery", JSON.stringify({
  version,
  hashes: parts.map(hash),
  blockHashes: parts.map((p) => hash(block(p) ? [block(p)] : [])),
  blockIdentical: parts.every((p) => block(p) === block(parts[0])),
  blockChars: parts.map((p) => block(p).length),
}));

const config = (await import("/Users/Alex/.config/opencode/opencode.jsonc")).default;
const settings = config.providers.evo.settings;
const nonce = `${version}-fixture-${Date.now()}`;
async function ask(systemParts: string[], messages: Array<Record<string, string>>) {
  const response = await fetch(`${settings.baseURL}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${settings.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "nemochonk",
      messages: [
        { role: "system", content: `OCSI cache fixture ${nonce}` },
        ...systemParts.map((text) => ({ role: "system", content: text })),
        ...messages,
      ],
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
const conversation: Array<Record<string, string>> = [];
const requests = [];
for (let i = 0; i < prompts.length; i++) {
  requests.push(await ask(parts[i], [...conversation, { role: "user", content: prompts[i] }]));
  conversation.push({ role: "user", content: prompts[i] }, { role: "assistant", content: "OK" });
}
console.log("requests", JSON.stringify({ version, requests }, null, 2));
await loaded.cleanup();
