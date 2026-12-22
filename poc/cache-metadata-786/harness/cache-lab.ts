import { appendFileSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";

const base = "/private/var/folders/52/f2djt5m14xl6vty9dxvf0xk40000gn/T/opencode/ocsi-version-ab-20261221";
const version = process.argv[2] ?? "loaded";
const mode = process.argv[3] ?? "stable";
const transport = process.argv[4] ?? "system";
if (!["system", "user-tail"].includes(transport)) throw new Error(`unknown transport ${transport}`);
if (!["loaded", "local-head", "poc-loaded", "poc-local-head", "fix-loaded", "fix-local-head"].includes(version)) {
  throw new Error(`unknown version ${version}`);
}
if (!["stable", "changed", "forced", "compaction"].includes(mode)) {
  throw new Error(`unknown mode ${mode}`);
}
const run = `${version}-${mode}-${process.pid}`;
const memory = join(base, `lab-memory-${run}`);
const commands = join(base, `lab-commands-${run}`);
rmSync(memory, { recursive: true, force: true });
rmSync(commands, { recursive: true, force: true });
mkdirSync(memory, { recursive: true });
mkdirSync(commands, { recursive: true });
process.env.OPENCODE_MEMORY_DIR = memory;
process.env.OPENCODE_COMMANDS_DIR = commands;
if (version.startsWith("poc-") || version.startsWith("fix-")) process.env.OCSI_POC_FORCE_BLOCK = "1";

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
const loaded = await loadPlugin(join(base, "repo"), {
  injectBudget: 1200,
  frontierBudget: 2400,
  autoCapture: false,
  contradictionSurface: false,
});
const sid = `ses-cache-lab-${run}`;
async function delivered(text: string): Promise<string[]> {
  await loaded.sessionHooks.prompt({ sessionID: sid, prompt: { text } });
  const event: { sessionID: string; system: Array<{ type: string; text: string }> } = {
    sessionID: sid,
    system: [],
  };
  await loaded.sessionHooks.context(event);
  return event.system.map((part) => part.text);
}
const hash = (parts: string[]): string =>
  createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 12);
const block = (parts: string[]): string =>
  parts.filter((text) => text.includes("## Relevant durable memory")).join("\u0000");
const core = (parts: string[]): string =>
  parts.filter((text) => !text.includes("## Relevant durable memory")).join("\u0000");

const A = "proto alpha build make";
const B = "proto beta deploy helm make";
const C = "gamma test coverage make";
const prompts = mode === "changed"
  ? [A, B, A]
  : mode === "forced"
    ? [A, A, `${A} POC_FORCE`, A]
    : [A, A, A, A];
const deliveries: Array<{ prompt: string; parts: string[] }> = [];
for (const prompt of prompts) deliveries.push({ prompt, parts: await delivered(prompt) });

let compactionInvalidation: { before: string[]; after: string[] } | undefined;
if (mode === "compaction") {
  const before = deliveries.at(-1)!.parts;
  await loaded.sessionHooks.compaction({
    sessionID: sid,
    phase: "complete",
    system: [],
    messages: [],
  });
  const after = await delivered(A);
  compactionInvalidation = { before, after };
  deliveries.push({ prompt: A, parts: after });
}

const config = (await import("/Users/Alex/.config/opencode/opencode.jsonc")).default;
const settings = config.providers.evo.settings;
const nonce = `${run}-${Date.now()}`;
const wireConversation: Array<Record<string, string>> = [];
async function ask(parts: string[], conversation?: Array<Record<string, string>>) {
  const relevance = block(parts);
  const tail = `${relevance}\n\nbenchmark`;
  const messages = transport === "user-tail"
    ? [
        { role: "system", content: `OCSI cache lab ${nonce}` },
        ...parts.filter((text) => !text.includes("## Relevant durable memory")).map((text) => ({ role: "system", content: text })),
        ...wireConversation,
        { role: "user", content: tail },
      ]
    : [
        { role: "system", content: `OCSI cache lab ${nonce}` },
        ...parts.map((text) => ({ role: "system", content: text })),
        ...(conversation ?? [{ role: "user", content: "benchmark" }]),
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
const requests = [];
for (const delivery of deliveries) {
  requests.push(await ask(delivery.parts));
  if (transport === "user-tail") {
    const tail = `${block(delivery.parts)}\n\nbenchmark`;
    wireConversation.push(
      { role: "user", content: tail },
      { role: "assistant", content: "OK" },
    );
  }
}
let compactedTranscriptRequest;
if (mode === "compaction") {
  compactedTranscriptRequest = await ask(deliveries.at(-1)!.parts, [
    { role: "user", content: "compacted summary replacing the prior transcript" },
  ]);
}
console.log(JSON.stringify({
  version,
  mode,
  transport,
  delivery: deliveries.map((d, i) => ({
    index: i,
    prompt: d.prompt,
    hash: hash(d.parts),
    blockHash: hash([block(d.parts)]),
    coreHash: hash([core(d.parts)]),
    blockChars: block(d.parts).length,
    block: block(d.parts).includes("POC forced relevance byte") ? "forced" : "normal",
  })),
  identicalToFirst: deliveries.map((d) => hash(d.parts) === hash(deliveries[0].parts)),
  compactionInvalidation: compactionInvalidation
    ? {
        beforeHash: hash(compactionInvalidation.before),
        afterHash: hash(compactionInvalidation.after),
        identical: hash(compactionInvalidation.before) === hash(compactionInvalidation.after),
      }
    : undefined,
  requests,
  compactedTranscriptRequest,
}, null, 2));
await loaded.cleanup();
rmSync(memory, { recursive: true, force: true });
rmSync(commands, { recursive: true, force: true });
