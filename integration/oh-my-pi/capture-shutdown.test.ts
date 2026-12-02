import { expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeGuest, REPO, startFake } from "../../e2e/support/harness.ts";

// A real SDK child that deadlocks must fail bounded by this watchdog, and a
// merely slow runner must never be mistaken for one. Measured timings for
// these scenarios: darwin max 9.1s (request-timeout); healthy windows-latest
// max 18.6s (unanswered); a degraded windows runner runs ~2x over (answered
// finished in 28.2s, unanswered was still tearing down past 30s). The
// allowance carries ~3x headroom over the slowest natural completion ever
// observed and ~5x over a healthy Windows run, while staying far under the
// CI per-test ceiling so a genuine hang is still caught.
const SHUTDOWN_ALLOWANCE_MS = 90_000;

for (const scenario of [
  "answered",
  "unanswered",
  "request-timeout",
  "short-grant",
  "false-grant",
]) {
  test(
    `default capture respects real SDK shutdown: ${scenario}`,
    async () => {
      const fake = await startFake();
      const guest = makeGuest(fake, REPO);
      const agentDir = join(guest.root, "omp");
      mkdirSync(agentDir);
      fake.setSteps({
        "SHUTDOWN::turn": [
          {
            tool_calls: [
              {
                id: "read-archive",
                type: "function",
                function: {
                  name: "read",
                  arguments: JSON.stringify({
                    path: join(guest.projDir, "archive.txt"),
                  }),
                },
              },
            ],
          },
          { content: "Verified the archive policy." },
          {
            content: JSON.stringify([
              {
                type: "context",
                scope: "batch",
                content:
                  "The nightly archive job keeps fourteen days of tarballs.",
                status: "settled",
              },
            ]),
          },
        ],
      });
      const child = Bun.spawn(
        [
          process.execPath,
          join(import.meta.dir, "capture-shutdown-runner.ts"),
          guest.projDir,
          agentDir,
          `http://127.0.0.1:${fake.port}/v1`,
          join(REPO, "src/adapters/oh-my-pi/extension.ts"),
          scenario,
        ],
        {
          cwd: guest.projDir,
          env: {
            ...guest.env,
            USERPROFILE: guest.env.HOME,
            PI_CODING_AGENT_DIR: agentDir,
            PI_CONFIG_DIR: join(guest.root, "omp-config"),
            OPENAI_API_KEY: "fake-key",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const started = performance.now();
      let killedByWatchdog = false;
      const timer = setTimeout(() => {
        killedByWatchdog = true;
        child.kill();
      }, SHUTDOWN_ALLOWANCE_MS);
      try {
        const [exit, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        // Disarm the watchdog the instant the child is gone: a kill that
        // fires after a slow-but-complete run would misreport a healthy
        // scenario as a hang.
        clearTimeout(timer);
        if (killedByWatchdog) {
          const elapsedMs = Math.round(performance.now() - started);
          throw new Error(
            `watchdog: the test killed the "${scenario}" child after its ` +
              `${SHUTDOWN_ALLOWANCE_MS} ms allowance (elapsed ${elapsedMs} ms); ` +
              `the scenario hung instead of shutting down.\n${stdout}\n${stderr}`,
          );
        }
        expect(exit, `${stdout}\n${stderr}`).toBe(0);
        expect(stdout).toInclude(`CAPTURE-SHUTDOWN-PASS ${scenario}`);
        expect(stderr).not.toInclude("timed out");
      } finally {
        clearTimeout(timer);
        child.kill();
        await child.exited;
        fake.stop();
        rmSync(guest.root, { recursive: true, force: true });
      }
    },
    SHUTDOWN_ALLOWANCE_MS + 30_000,
  );
}
