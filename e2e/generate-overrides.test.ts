// BDD: the capture sampling route and wire rewrite as a user of the REAL
// host experiences it.
//
// Why this file exists. The adapter unit tests pin the route arms and the
// http.request hook's contract against fakes; only the real host proves the
// things the mechanism exists for: the capture call leaves the wire with the
// locked sampling when the knob is set, the blast radius stops at generate
// (a primary turn in the same session keeps its own sampling), and with the
// knobs OFF the capture call stays the bounded extraction request — no
// session pipeline, no out-of-window text.
//
// The observation is the wire itself: the fake provider logs every request
// body it receives (the /__requests endpoint), so the assertions read the
// bytes that left the plugin, not a fake. With the lock set, the capture
// call rides the session's agent pipeline — agent system prompt, tool
// surface, transcript, extractor prompt appended last — so the capture
// request is identified by that last message, and the primary turn by the
// user's own prompt. With the lock off, the capture call is a plain
// generate.text request carrying only the extraction prompt.
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  type Fake,
  type Guest,
  loadFailure,
  makeGuest,
  REPO,
  startFake,
  turn,
} from "./support/harness.ts";
import { startServer } from "./support/server.ts";

let fake: Fake;
const guests: Guest[] = [];
beforeAll(async () => {
  fake = await startFake();
});
afterEach(() => {
  // KEEP=1 leaves guest dirs behind for debugging the evidence trail.
  if (process.env.KEEP) {
    for (const g of guests.splice(0)) console.log(`[keep] ${g.root}`);
    return;
  }
  for (const g of guests.splice(0))
    rmSync(g.root, { recursive: true, force: true });
});
afterAll(() => fake.stop());

/** The knob under test, in the shape a user writes in opencode.json. */
const LOCK = {
  generateOverrides: { options: { temperature: 0, reasoning_effort: "none" } },
};
const PROMPT =
  "E2E::gov the staging freeze lifts on Thursdays, unlike prod which never " +
  "freezes, so schedule the migration drill in the staging window";
/**
 * The no-knob scenario's seed: a marker at the HEAD of a prompt far longer
 * than the capture prompt's windows (the transcript slice is the last 7000
 * chars, the user-prose slice the last 1500), so the bounded extraction
 * request drops it while the primary turn's request — which carries the
 * full prompt — keeps it.
 */
const MARKER = "OUT-OF-WINDOW-SEED-7f3a9";
const LONG_PROMPT =
  `E2E::mark ${MARKER} ` +
  "w".repeat(9000) +
  " summarize what was said above in one line";

/** A guest whose project is a real git repo, so the capture pass reaches its model call. */
function govGuest(options: Record<string, unknown> = LOCK): Guest {
  const g = makeGuest(fake, REPO, [], options);
  writeFileSync(
    join(g.projDir, "README.md"),
    "# widget\n\nThe release checklist runs before the freeze window.\n",
  );
  const git = (...args: string[]) => {
    const p = Bun.spawnSync(["git", "-C", g.projDir, ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr}`);
  };
  git("init", "-q");
  git("add", ".");
  git(
    "-c",
    "user.email=e2e@example.invalid",
    "-c",
    "user.name=e2e",
    "commit",
    "-qm",
    "seed",
  );
  guests.push(g);
  return g;
}

function evidenceLines(g: Guest): string[] {
  const dir = join(g.memoryDir, "evidence");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".logfmt"))
    .flatMap((f) =>
      readFileSync(join(dir, f), "utf8").trim().split("\n").filter(Boolean),
    );
}

/**
 * Drives one turn until the capture pass's own completion line is on file.
 * The turn-end event can fail to reach the plugin before `opencode run`
 * exits — the arrival loss e2e/capture.test.ts documents — so the turn
 * retries. The request log is per-episode (turn() resets it), so what
 * remains after the successful attempt is exactly that attempt's wire.
 */
async function driveUntilCapturePass(
  g: Guest,
  prompt: string,
  server?: string,
): Promise<void> {
  let ev: string[] = [];
  for (let attempt = 1; attempt <= 4; attempt++) {
    const run = await turn(fake, g, prompt, undefined, server);
    expect(loadFailure(run)).toBeUndefined();
    for (let i = 0; i < 40; i++) {
      ev = evidenceLines(g);
      if (ev.some((l) => l.includes("ev=capture_cost"))) return;
      await Bun.sleep(100);
    }
  }
  // A dead capture would still show up here as a pass that never started.
  expect(ev.some((l) => l.includes("ev=capture_cost"))).toBe(true);
}

const lastMsg = (b: any) => String(b.messages?.at(-1)?.content ?? "");
const CAPTURE_LINE = "You mine one coding-agent session transcript";

describe("generateOverrides route and wire rewrite on the real host", () => {
  // @covers hook:session.http.request
  test("Scenario: the capture request leaves the wire locked and a primary turn keeps its sampling", async () => {
    const g = govGuest(LOCK);
    fake.setSteps({
      "E2E::gov": [
        { content: "Noted: staging freezes lift Thursdays, prod never does." },
        { content: "[]" },
      ],
    });
    await driveUntilCapturePass(g, PROMPT);

    const reqs: any[] = await fake.requests();
    // The capture call: the extractor prompt's own opening line, appended
    // after the transcript. With the lock it rides the agent pipeline, so
    // it carries the tool surface too — the mining prompt is what names it.
    const capture = reqs.find((b) => lastMsg(b).includes(CAPTURE_LINE));
    // The primary turn: the agent request whose last message is the user's
    // own prompt (the title call carries no tools and is excluded).
    const primary = reqs.find(
      (b) =>
        Array.isArray(b.tools) &&
        b.tools.length &&
        lastMsg(b).includes("E2E::gov"),
    );
    expect(capture).toBeDefined();
    expect(primary).toBeDefined();
    // The lock landed on the generate-kind capture request, verbatim.
    expect(capture.temperature).toBe(0);
    expect(capture.reasoning_effort).toBe("none");
    // And nowhere else: the primary turn in the same session rides the
    // host's own sampling — absent or default — never the lock.
    expect(primary.temperature).not.toBe(0);
    expect(primary.reasoning_effort).not.toBe("none");
  });

  for (const locked of [false, true])
    test(`Scenario: Gemini capture budget with temperature lock ${locked}`, async () => {
      const requests: any[] = [];
      const isCapture = (b: any) =>
        JSON.stringify(b.contents.at(-1)).includes(CAPTURE_LINE);
      // Exercise the Google SDK's actual payload against a local SSE endpoint.
      const google = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          const body = await req.json();
          requests.push(body);
          const chunk = {
            candidates: [
              {
                index: 0,
                content: {
                  role: "model",
                  parts: [
                    {
                      text: isCapture(body)
                        ? "[]"
                        : "Noted: staging freezes lift Thursdays, prod never does.",
                    },
                  ],
                },
                finishReason: "STOP",
              },
            ],
            usageMetadata: {
              promptTokenCount: 100,
              candidatesTokenCount: 1,
              totalTokenCount: 101,
            },
          };
          return new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
            headers: { "Content-Type": "text/event-stream" },
          });
        },
      });
      try {
        const g = govGuest({
          captureOptions: {
            "fake/scripted": {
              "generationConfig.thinkingConfig.thinkingBudget": 0,
            },
          },
          ...(locked ? LOCK : {}),
        });
        const path = join(g.projDir, "opencode.json");
        const config = JSON.parse(readFileSync(path, "utf8"));
        const provider = config.provider.fake;
        provider.npm = "@ai-sdk/google";
        provider.options.baseURL = `http://127.0.0.1:${google.port}/v1beta`;
        const thinkingConfig = { thinkingBudget: 512, includeThoughts: true };
        provider.models.scripted.options = { thinkingConfig };
        writeFileSync(path, JSON.stringify(config));
        // Keep the host alive through capture. A standalone CLI can exit
        // before dispatching the request on Windows.
        const server = await startServer(g);
        try {
          await driveUntilCapturePass(g, PROMPT, server.url);
        } finally {
          await server.stop();
        }

        const capture = requests.find(isCapture);
        expect(capture).not.toHaveProperty("temperature");
        expect(capture).not.toHaveProperty("reasoning_effort");
        if (locked) expect(capture.generationConfig.temperature).toBe(0);
        expect(capture.generationConfig.thinkingConfig).toEqual({
          ...thinkingConfig,
          thinkingBudget: 0,
        });
        const primary = requests.find((b) => b.tools?.length && !isCapture(b));
        expect(primary.generationConfig.thinkingConfig).toEqual(thinkingConfig);
      } finally {
        google.stop(true);
      }
    });

  test("Scenario: with the knob off the capture request stays bounded and drops out-of-window text", async () => {
    const g = govGuest({});
    fake.setSteps({
      "E2E::mark": [{ content: "Noted." }, { content: "[]" }],
    });
    await driveUntilCapturePass(g, LONG_PROMPT);

    const reqs: any[] = await fake.requests();
    // The bounded capture call: a plain generate.text request, no tool
    // surface — the extraction prompt is the whole request.
    const capture = reqs.find((b) => lastMsg(b).includes(CAPTURE_LINE));
    const primary = reqs.find(
      (b) =>
        Array.isArray(b.tools) &&
        b.tools.length &&
        lastMsg(b).includes("E2E::mark"),
    );
    expect(capture).toBeDefined();
    expect(primary).toBeDefined();
    expect(Array.isArray(capture.tools) ? capture.tools.length : 0).toBe(0);
    // The marker rode the user's prompt, so the primary turn's request
    // carries it; the bounded extraction windows (last 7000 transcript
    // chars, last 1500 user-prose chars) dropped the head, so the capture
    // request does not. Out-of-window text stays out when the knob is off.
    expect(JSON.stringify(primary)).toContain(MARKER);
    expect(JSON.stringify(capture)).not.toContain(MARKER);
  });
});
