import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";

const base = "/private/var/folders/52/f2djt5m14xl6vty9dxvf0xk40000gn/T/opencode/ocsi-version-ab-20261221";
const pluginPath = join(base, process.argv[2] ?? "meta-loaded");
const root = join(base, `real-host-midturn-${process.pid}`);
const g = (name: string) => {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  return path;
};
const cfg = g("cfg");
mkdirSync(join(cfg, "opencode"), { recursive: true });
const proj = g("proj");
const home = g("home");
const data = g("data");
const state = g("state");
const cache = g("cache");
const memory = g("memory");
const log = join(root, "hooks.jsonl");
const { formatLine } = await import("./meta-loaded/src/core/logfmt/format.ts");
for (const [ts, scope, content] of [
  ["2026-10-01T09:00:00.000Z", "build", "The proto build runs make proto from the repo root. " + "alpha ".repeat(100)],
  ["2026-10-05T09:00:00.000Z", "deploy", "The helm deploy runs make helm with charts. " + "beta ".repeat(100)],
] as const) {
  appendFileSync(join(memory, `${ts.slice(0, 10)}.logfmt`), formatLine({ ts, type: "pattern", scope, content }) + "\n");
}
const config = (await import("/Users/Alex/.config/opencode/opencode.jsonc")).default;
const provider = config.providers.evo;
const proxyLog = join(root, "evo-requests.jsonl");
const upstreamBase = provider.settings.baseURL;
const proxy = Bun.serve({
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    const body = request.method === "GET" ? undefined : await request.text();
    let requestInfo: any = { method: request.method, path: url.pathname };
    if (body) {
      try {
        const parsed = JSON.parse(body);
        requestInfo.messages = (parsed.messages ?? []).map((message: any) => ({
          role: message.role,
          text: typeof message.content === "string" ? message.content : JSON.stringify(message.content),
        }));
      } catch { requestInfo.body = body.slice(0, 500); }
    }
    const upstream = await fetch(upstreamBase + url.pathname.replace(/^\/v1/, ""), {
      method: request.method,
      headers: request.headers,
      body,
    });
    const bytes = await upstream.arrayBuffer();
    const text = new TextDecoder().decode(bytes);
    const usage = [...text.matchAll(/data: (\{[^\n]+\})/g)].map((match) => {
      try { return JSON.parse(match[1]).usage; } catch { return undefined; }
    }).filter(Boolean).at(-1);
    appendFileSync(proxyLog, JSON.stringify({ ...requestInfo, status: upstream.status, usage, response: text.slice(-1200) }) + "\n");
    return new Response(bytes, { status: upstream.status, headers: upstream.headers });
  },
});
const providerWithProxy = { ...provider, settings: { ...provider.settings, baseURL: `http://127.0.0.1:${proxy.port}/v1` } };
writeFileSync(join(cfg, "opencode", "opencode.json"), JSON.stringify({
  $schema: "https://opencode.ai/config.json",
  autoupdate: false,
  snapshot: false,
  providers: { evo: providerWithProxy },
  model: "evo/nemochonk",
  plugins: [
    { package: pluginPath, options: { injectBudget: 1200, frontierBudget: 2400, autoCapture: false, contradictionSurface: false } },
    { package: join(base, "real-host-midturn-plugin") },
  ],
}, null, 2));
const probeDir = join(base, "real-host-midturn-plugin");
mkdirSync(probeDir, { recursive: true });
writeFileSync(join(probeDir, "package.json"), JSON.stringify({ name: "real-host-midturn-plugin", type: "module", main: "index.ts", exports: "./index.ts" }));
writeFileSync(join(probeDir, "index.ts"), "import { appendFileSync, readFileSync, writeFileSync } from \"node:fs\";\nimport { join } from \"node:path\";\nconst log = process.env.OCSI_PROBE_LOG!;\nconst previous = \"2026-10-01T09:00:00.000Z\";\nconst next = \"2026-10-12T09:00:00.000Z\";\nexport default {\n  id: \"real-host-midturn\",\n  async setup(ctx) {\n    await ctx.tool.transform((editor) => {\n      editor.add({\n        name: \"ocsiCorrect\",\n        description: \"Apply one mid-turn alpha correction for the cache POC\",\n        input: { type: \"object\", properties: {}, required: [], additionalProperties: false },\n        options: { codemode: false },\n        async execute() {\n          const root = process.env.OPENCODE_MEMORY_DIR!;\n          const file = join(root, \"2026-10-01.logfmt\");\n          const lines = readFileSync(file, \"utf8\").trim().split(\"\\n\");\n          const index = lines.findIndex((line) => line.includes(`ts=${previous}`));\n          if (index >= 0 && !lines[index].includes(`superseded_by=${next}`)) {\n            lines[index] = lines[index].replace(/ esc=1$/, ` superseded_by=${next} esc=1`);\n            if (!lines[index].includes(`superseded_by=${next}`)) lines[index] += ` superseded_by=${next}`;\n            writeFileSync(file, lines.join(\"\\n\") + \"\\n\");\n            const content = \"The proto build now runs make proto with corrected alpha guidance. \" + \"epsilon \".repeat(100);\n            appendFileSync(join(root, \"2026-10-12.logfmt\"), `ts=${next} type=pattern scope=build content=${JSON.stringify(content)} reason=update\\n`);\n          }\n          appendFileSync(log, JSON.stringify({ hook: \"tool\", name: \"ocsiCorrect\" }) + \"\\n\");\n          return { content: \"corrected\" };\n        },\n      });\n    });\n    await ctx.session.hook(\"prompt\", async (event) => {\n      appendFileSync(log, JSON.stringify({ hook: \"prompt\", metadata: event.metadata, text: event.prompt.text }) + \"\\n\");\n    });\n    await ctx.session.hook(\"context\", async (event) => {\n      appendFileSync(log, JSON.stringify({ hook: \"context\", messages: event.messages.map((m) => ({ role: m.role, metadata: m.metadata, content: m.content })) }) + \"\\n\");\n      event.options.maxTokens = 1024;\n    });\n  },\n};\n");
const opencode = Bun.which("opencode") ?? "/Users/Alex/.opencode/bin/opencode";
const port = 19000 + Math.floor(Math.random() * 1000);
const env = {
  ...process.env,
  HOME: home,
  PATH: `${dirname(opencode)}:${process.env.PATH}`,
  XDG_CONFIG_HOME: cfg,
  XDG_DATA_HOME: data,
  XDG_STATE_HOME: state,
  XDG_CACHE_HOME: cache,
  OPENCODE_MEMORY_DIR: memory,
  OCSI_PROBE_LOG: log,
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  OPENCODE_DISABLE_MODELS_FETCH: "1",
  OPENCODE_DISABLE_FILEWATCHER: "1",
};
const child = Bun.spawn([opencode, "serve", "--service", "--port", String(port)], {
  cwd: proj,
  env,
  stdout: "pipe",
  stderr: "pipe",
});
const stderr = new Response(child.stderr).text();
const stdout = new Response(child.stdout).text();
const baseURL = `http://127.0.0.1:${port}`;
let password = "";
const auth = () => ({ authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` });
const req = (path: string, init: RequestInit = {}) => fetch(baseURL + path, {
  ...init,
  headers: { "content-type": "application/json", ...auth(), ...(init.headers ?? {}) },
});
try {
  for (let i = 0; i < 150; i++) {
    const file = join(cfg, "opencode", "service.json");
    if (existsSync(file)) {
      password = JSON.parse(readFileSync(file, "utf8")).password;
      try { if ((await req("/api/session?limit=1")).ok) break; } catch {}
    }
    if (i === 149) throw new Error(`server not ready: ${await stderr}`);
    await Bun.sleep(100);
  }
  const plugins = await req(`/api/plugin?location[directory]=${encodeURIComponent(proj)}`);
  console.log(JSON.stringify({ stage: "plugins", status: plugins.status, body: await plugins.text() }));
  const createdResponse = await req("/api/session", { method: "POST", body: JSON.stringify({ location: { directory: proj } }) });
  const created = await createdResponse.json();
  if (!createdResponse.ok) throw new Error(`create ${createdResponse.status}: ${JSON.stringify(created)}`);
  const sid = created.data.id;
  console.log(JSON.stringify({ stage: "created", sid, root, log }));
  async function waitIdle() {
    for (let i = 0; i < 300; i++) {
      const response = await req(`/api/session/${sid}`);
      const body = await response.json();
      const time = body.data?.time ?? {};
      if (time.idle && (!time.busy || time.idle >= time.busy) && body.data?.outcome) return body.data;
      await Bun.sleep(100);
    }
    throw new Error("session did not become idle");
  }
  for (const text of ["Call the ocsiCorrect tool, then reply with exactly OK. proto alpha build make", "Reply with exactly OK. proto alpha build make"]) {
    const response = await req(`/api/session/${sid}/prompt`, { method: "POST", body: JSON.stringify({ text }) });
    console.log(JSON.stringify({ stage: "prompt", text, status: response.status, body: await response.text() }));
    const idle = await waitIdle();
    console.log(JSON.stringify({ stage: "idle", text, outcome: idle.outcome, tokens: idle.tokens }));
  }
  const session = await req(`/api/session/${sid}`);
  console.log(JSON.stringify({ stage: "session", status: session.status, body: (await session.text()).slice(0, 3000) }));
  console.log(JSON.stringify({ stage: "hooks", log: existsSync(log) ? readFileSync(log, "utf8").slice(0, 12000) : "missing" }));
} finally {
  child.kill(9);
  await child.exited;
  console.log(JSON.stringify({ stage: "stderr", text: (await stderr).slice(-4000), stdout: (await stdout).slice(-4000), root, proxyLog }));
  proxy.stop(true);
}
