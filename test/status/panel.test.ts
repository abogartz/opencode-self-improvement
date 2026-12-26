import { expect, test } from "bun:test";
import { join } from "node:path";

test("the docked memory panel scrolls through the entire report after resizing", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "--preload",
      "@opentui/solid/preload",
      join(import.meta.dir, "render-panel.tsx"),
    ],
    { stderr: "pipe", stdout: "pipe" },
  );
  const [exit, output, errors] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(exit, errors).toBe(0);
  // OpenTUI can intercept a render error and still exit successfully.
  expect(output, errors).toContain("panel assertions complete");
}, 30_000);
