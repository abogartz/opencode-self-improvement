import { appendFileSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";

const base = "/private/var/folders/52/f2djt5m14xl6vty9dxvf0xk40000gn/T/opencode/ocsi-version-ab-20261221";
const version = process.argv[2] ?? "loaded";
if (!["loaded", "local-head"].includes(version)) throw new Error(`unknown version ${version}`);
const run = `${version}-production-arms-${process.pid}`;
const memory = join(base, `arm-memory-${run}`);
const commands = join(base, `arm-commands-${run}`);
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
  ["2026-10-01T09:00:00.000Z", "build", "The proto build runs make proto from the repo root. " + "alpha ".repeat(100)],
  ["2026-10-05T09:00:00.000Z", "deploy", "The helm deploy runs make helm with charts. " + "beta ".repeat(100)],
  ["2026-10-09T09:00:00.000Z", "test", "The gamma test runs make test with coverage. " + "gamma ".repeat(100)],
  ["2026-10-13T09:00:00.000Z", "docs", "The delta docs run make docs with examples. " + "delta ".repeat(100)],
] as const;
for (const [ts, scope, content] of rows) {
  const file = join(memoryRoot(), `${ts.split("T")[0]}.logfmt`);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${formatLine({ ts, type: "pattern", scope, content })}\n`);
}
mkdirSync(join(base, "repo"), { recursive: true });
const options = { injectBudget: 1200, frontierBudget: 2400, autoCapture: false, contradictionSurface: false };
let loaded = await loadPlugin(join(base, "repo"), options);
const sid = `ses-production-arms-${run}`;
const hash = (parts: string[]): string => createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 12);
const block = (parts: string[]): string => parts.filter((text) => text.includes("## Relevant durable memory")).join("\u0000");
async function delivered(text: string): Promise<string[]> {
  await loaded.sessionHooks.prompt({ sessionID: sid, prompt: { text } });
  const event: { sessionID: string; system: Array<{ type: string; text: string }> } = { sessionID: sid, system: [] };
  await loaded.sessionHooks.context(event);
  return event.system.map((part) => part.text);
}
async function contextOnly(): Promise<string[]> {
  const event: { sessionID: string; system: Array<{ type: string; text: string }> } = { sessionID: sid, system: [] };
  await loaded.sessionHooks.context(event);
  return event.system.map((part) => part.text);
}
const config = (await import("/Users/Alex/.config/opencode/opencode.jsonc")).default;
const settings = config.providers.evo.settings;
let nonceCounter = 0;
async function ask(parts: string[], arm: string) {
  const nonce = `${run}-${arm}-${++nonceCounter}-${Date.now()}`;
  const response = await fetch(`${settings.baseURL}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${settings.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "nemochonk",
      messages: [
        { role: "system", content: `OCSI production arms ${nonce}` },
        ...parts.map((text) => ({ role: "system", content: text })),
        { role: "user", content: "benchmark" },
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
// Each pair uses one nonce so the second request is a true A/B against the first.
async function pair(arm: string, before: string[], after: string[], third?: string[]) {
  const nonce = `${run}-${arm}-${Date.now()}`;
  const askWithNonce = async (parts: string[]) => {
    const response = await fetch(`${settings.baseURL}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${settings.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "nemochonk",
        messages: [
          { role: "system", content: `OCSI production arms ${nonce}` },
          ...parts.map((text) => ({ role: "system", content: text })),
          { role: "user", content: "benchmark" },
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
  };
  return [await askWithNonce(before), await askWithNonce(after), ...(third ? [await askWithNonce(third)] : [])];
}
const result: Record<string, unknown> = { version };
const A = "proto alpha build make";
const B = "proto beta deploy helm make";

const before = await delivered(A);
const after = await delivered(A);
result.identical = { beforeHash: hash(before), afterHash: hash(after), requests: await pair("identical", before, after) };

const changed = await delivered(B);
result.changed = { beforeHash: hash(before), afterHash: hash(changed), requests: await pair("changed", before, changed) };

const compactBefore = await delivered(A);
const compactSystem: Array<{ type: string; text: string }> = [];
await loaded.sessionHooks.compaction({ sessionID: sid, system: compactSystem, messages: [] });
const compactAfter = await delivered(A);
result.compactionIdentical = {
  beforeHash: hash(compactBefore),
  afterHash: hash(compactAfter),
  anchorParts: compactSystem.map((part) => part.text),
  requests: await pair("compaction-identical", compactBefore, compactAfter),
};

const anchorBefore = await delivered(A);
const anchorSystem: Array<{ type: string; text: string }> = [];
await loaded.sessionHooks.compaction({ sessionID: sid, phase: "prepare", system: anchorSystem, messages: [] });
const anchor = anchorSystem.map((part) => part.text);
result.compactionAnchor = {
  beforeHash: hash(anchorBefore),
  anchorHash: hash(anchor),
  anchorChars: anchor.join("").length,
  requests: await pair("compaction-anchor", anchorBefore, [...anchorBefore, ...anchor]),
};

const sequenceBefore = await delivered(A);
await loaded.sessionHooks.compaction({ sessionID: sid, phase: "complete", system: [], messages: [] });
const sequencePostCompaction = await contextOnly();
const sequenceFirstPrompt = await delivered(A);
result.compactionSequence = {
  beforeHash: hash(sequenceBefore),
  postCompactionHash: hash(sequencePostCompaction),
  firstPromptHash: hash(sequenceFirstPrompt),
  postCompactionHasRelevance: block(sequencePostCompaction).length > 0,
  firstPromptHasRelevance: block(sequenceFirstPrompt).length > 0,
  requests: await pair("compaction-sequence", sequenceBefore, sequencePostCompaction, sequenceFirstPrompt),
};

const resetBefore = await delivered(A);
await loaded.cleanup();
loaded = await loadPlugin(join(base, "repo"), options);
const resetAfter = await delivered(A);
result.pluginReset = {
  beforeHash: hash(resetBefore),
  afterHash: hash(resetAfter),
  identical: hash(resetBefore) === hash(resetAfter),
  requests: await pair("plugin-reset", resetBefore, resetAfter),
};

console.log(JSON.stringify(result, null, 2));
await loaded.cleanup();
rmSync(memory, { recursive: true, force: true });
rmSync(commands, { recursive: true, force: true });
