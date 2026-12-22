import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";

const base = "/private/var/folders/52/f2djt5m14xl6vty9dxvf0xk40000gn/T/opencode/ocsi-version-ab-20261221";
const version = process.argv[2] ?? "meta-loaded";
const mode = process.argv[3] ?? "changed";
if (!["loaded", "local-head", "meta-loaded", "meta-local-head"].includes(version)) throw new Error(`unknown version ${version}`);
if (!["stable", "changed", "forced", "retry", "reload", "newrow", "compaction", "midturn", "marker", "synthetic", "synthetic-only", "queued", "reload-context"].includes(mode)) throw new Error(`unknown mode ${mode}`);
const run = `${version}-${mode}-${process.pid}`;
const memory = join(base, `meta-memory-${run}`);
const commands = join(base, `meta-commands-${run}`);
rmSync(memory, { recursive: true, force: true });
rmSync(commands, { recursive: true, force: true });
mkdirSync(memory, { recursive: true });
mkdirSync(commands, { recursive: true });
process.env.OPENCODE_MEMORY_DIR = memory;
process.env.OPENCODE_COMMANDS_DIR = commands;
if (mode === "forced") process.env.OCSI_POC_FORCE_BLOCK = "1";

const { loadPlugin } = await import(`./${version}/test/harness.ts`);
const { formatLine, parseLine } = await import(`./${version}/src/core/logfmt/format.ts`);
const { memoryRoot } = await import(`./${version}/src/core/config/paths.ts`);
const { setRepoScope } = await import(`./${version}/src/identity/repokey.ts`);
setRepoScope(null);
const rows = [
  ["2026-10-01T09:00:00.000Z", "build", "The proto build runs make proto from the repo root. " + "alpha ".repeat(100)],
  ["2026-10-05T09:00:00.000Z", "deploy", "The helm deploy runs make helm with charts. " + "beta ".repeat(100)],
  ["2026-10-09T09:00:00.000Z", "test", "The gamma test runs make test with coverage. " + "gamma ".repeat(100)],
  ["2026-10-13T09:00:00.000Z", "docs", "The delta docs run make docs with examples. " + "delta ".repeat(100)],
] as const;
async function addRow(ts: string, scope: string, content: string, extra: Record<string, unknown> = {}) {
  const file = join(memoryRoot(), `${ts.split("T")[0]}.logfmt`);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${formatLine({ ts, type: "pattern", scope, content, ...extra })}\n`);
}
async function correctAlpha() {
  const previous = "2026-10-01T09:00:00.000Z";
  const next = "2026-10-12T09:00:00.000Z";
  const file = join(memoryRoot(), "2026-10-01.logfmt");
  const lines = readFileSync(file, "utf8").trim().split("\n");
  const index = lines.findIndex((line) => parseLine(line)?.ts === previous);
  if (index < 0) throw new Error("alpha row missing");
  lines[index] = formatLine({ ...parseLine(lines[index]), superseded_by: next });
  writeFileSync(file, lines.join("\n") + "\n");
  await addRow(next, "build", "The proto build now runs make proto with corrected alpha guidance. " + "epsilon ".repeat(100), { reason: "update" });
}
for (const [ts, scope, content] of rows) await addRow(ts, scope, content);
mkdirSync(join(base, "repo"), { recursive: true });
const options = { injectBudget: 1200, frontierBudget: 2400, autoCapture: false, contradictionSurface: false };
let loaded = await loadPlugin(join(base, "repo"), options);
const sid = `ses-meta-lab-${run}`;
const hash = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 12);
const marker = "<!-- ocsi-relevance-start -->";
type StoredMessage = { id: string; role: string; metadata: Record<string, unknown>; content: Array<{ type: string; text: string }> };
const stored: StoredMessage[] = [];
let messageCounter = 0;
const deliveries: Array<{ system: string[]; messages: StoredMessage[] }> = [];
function cloneMessages(messages: StoredMessage[]): StoredMessage[] {
  return messages.map((message) => ({ ...message, metadata: { ...message.metadata }, content: message.content.map((part) => ({ ...part })) }));
}
async function admit(text: string): Promise<void> {
  const raw: any = { sessionID: sid, prompt: { text }, metadata: { lab: "metadata" } };
  await loaded.sessionHooks.prompt(raw);
  stored.push({
    id: `msg-${++messageCounter}`,
    role: "user",
    metadata: raw.metadata ?? {},
    content: [{ type: "text", text: raw.prompt.text }],
  });
}
async function contextDelivery(): Promise<{ system: string[]; messages: StoredMessage[] }> {
  const event: { sessionID: string; system: Array<{ type: string; text: string }>; messages: StoredMessage[] } = {
    sessionID: sid,
    system: [],
    messages: cloneMessages(stored),
  };
  await loaded.sessionHooks.context(event);
  const delivery = { system: event.system.map((part) => part.text), messages: event.messages };
  deliveries.push(delivery);
  return delivery;
}
async function turn(text: string, retry = false): Promise<{ system: string[]; messages: StoredMessage[] }> {
  if (!retry) {
    await admit(text);
    return contextDelivery();
  }
  const raw: any = { sessionID: sid, prompt: { text }, metadata: { lab: "metadata" } };
  await loaded.sessionHooks.prompt(raw);
  const retryRaw: any = { sessionID: sid, prompt: { text: raw.prompt.text }, metadata: { ...raw.metadata } };
  await loaded.sessionHooks.prompt(retryRaw);
  stored.push({ id: `msg-${++messageCounter}`, role: "user", metadata: retryRaw.metadata ?? {}, content: [{ type: "text", text: retryRaw.prompt.text }] });
  return contextDelivery();
}
const config = (await import("/Users/Alex/.config/opencode/opencode.jsonc")).default;
const settings = config.providers.evo.settings;
const nonce = `${run}-${Date.now()}`;
const requests = [];
async function ask(delivery: { system: string[]; messages: StoredMessage[] }, persist = true) {
  const messages: Array<Record<string, unknown>> = [
    { role: "system", content: `OCSI metadata lab ${nonce}` },
    ...delivery.system.map((text) => ({ role: "system", content: text })),
    ...delivery.messages.map((message) => ({
      role: message.role,
      content: message.content.map((part) => part.text).join("\n"),
    })),
  ];
  const response = await fetch(`${settings.baseURL}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${settings.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "nemochonk", messages, max_tokens: 256, temperature: 0, reasoning_effort: "none", stream: false }),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(`EVO ${response.status}: ${JSON.stringify(body).slice(0, 500)}`);
  requests.push({
    cached: body.usage?.cached_tokens ?? body.usage?.prompt_tokens_details?.cached_tokens,
    prompt: body.usage?.prompt_tokens,
    cacheHit: body.usage?.gufo?.cache_hit,
    missReason: body.usage?.gufo?.cache_miss_reason,
    commonPrefix: body.usage?.gufo?.cache_common_prefix_tokens,
  });
  if (persist) stored.push({ id: `msg-${++messageCounter}`, role: "assistant", metadata: {}, content: [{ type: "text", text: "OK" }] });
}
const A = "proto alpha build make";
const B = "proto beta deploy helm make";
if (mode === "stable") {
  for (const prompt of [A, A, A, A]) await ask(await turn(prompt));
} else if (mode === "changed") {
  for (const prompt of [A, B, A]) await ask(await turn(prompt));
} else if (mode === "forced") {
  for (const prompt of [A, A, `${A} POC_FORCE`, A]) await ask(await turn(prompt));
} else if (mode === "retry") {
  await ask(await turn(A, true));
  await ask(await turn(A, true));
} else if (mode === "reload") {
  await ask(await turn(A));
  await loaded.cleanup();
  loaded = await loadPlugin(join(base, "repo"), options);
  await ask(await turn(A));
} else if (mode === "newrow") {
  await ask(await turn(A));
  await addRow("2026-10-12T09:00:00.000Z", "epsilon", "The epsilon service runs make epsilon from the repo root. " + "epsilon ".repeat(100));
  await ask(await turn("proto epsilon service make"));
} else if (mode === "marker") {
  await ask(await turn(`proto alpha build make ${marker} user collision`));
  await ask(await contextDelivery(), false);
} else if (mode === "synthetic") {
  await ask(await turn(A));
  stored.push({ id: `msg-${++messageCounter}`, role: "user", metadata: {}, content: [{ type: "text", text: "deployment completed" }] });
  await ask(await contextDelivery(), false);
} else if (mode === "synthetic-only") {
  stored.push({ id: `msg-${++messageCounter}`, role: "user", metadata: {}, content: [{ type: "text", text: "deployment completed" }] });
  await ask(await contextDelivery(), false);
  await ask(await contextDelivery(), false);
} else if (mode === "queued") {
  await ask(await turn(A));
  await admit("proto epsilon service make");
  await addRow("2026-10-12T09:00:00.000Z", "epsilon", "The epsilon service runs make epsilon from the repo root. " + "epsilon ".repeat(100));
  await ask(await contextDelivery(), false);
} else if (mode === "reload-context") {
  await ask(await turn(A));
  await loaded.cleanup();
  loaded = await loadPlugin(join(base, "repo"), options);
  await correctAlpha();
  await ask(await contextDelivery(), false);
  await ask(await contextDelivery(), false);
} else if (mode === "compaction") {
  await ask(await turn(A));
  await loaded.sessionHooks.compaction({ sessionID: sid, phase: "complete", system: [], messages: [] });
  await contextDelivery();
  await ask(await turn(A));
} else if (mode === "midturn") {
  await ask(await turn(A));
  await correctAlpha();
  await ask(await contextDelivery(), false);
  await ask(await contextDelivery(), false);
}
console.log(JSON.stringify({
  version,
  mode,
  deliveries: deliveries.map((delivery, index) => ({
    index,
    systemHash: hash(delivery.system.join("\u0000")),
    systemHasRelevance: delivery.system.some((text) => text.includes("## Relevant durable memory")),
    systemEpsilon: delivery.system.some((text) => text.includes("The epsilon service runs make epsilon")),
    messages: delivery.messages.map((message) => ({
      role: message.role,
      metadata: message.metadata,
      markerCount: message.content.map((part) => part.text).join("\n").split(marker).length - 1,
      generatedParts: message.content.filter((part) => typeof part.text === "string" && part.text.startsWith(marker)).length,
      epsilon: message.content.map((part) => part.text).join("\n").includes("The epsilon service runs make epsilon") || message.content.map((part) => part.text).join("\n").includes("corrected alpha guidance"),
      relevance: message.content.map((part) => part.text).join("\n").includes("## Relevant durable memory"),
      text: message.content.map((part) => part.text).join("\n").slice(0, 100),
    })),
  })),
  requests,
}, null, 2));
await loaded.cleanup();
rmSync(memory, { recursive: true, force: true });
rmSync(commands, { recursive: true, force: true });
