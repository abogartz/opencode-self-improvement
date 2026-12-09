import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "@babel/parser";

// A structural guard complements the held-provider tests: moving the old bound
// to a longer duration must not turn a forbidden cleanup race into a survivor.
for (const path of [
  "src/runtime/capture.ts",
  "src/adapters/opencode/capture.ts",
]) {
  const file = resolve(import.meta.dir, "../..", path);
  if (!existsSync(file)) continue;
  test(`capture cleanup contains no timer race or settle duration: ${path}`, () => {
    const violations: string[] = [];
    const tree = parse(readFileSync(file, "utf8"), {
      sourceType: "module",
      plugins: ["typescript"],
    });
    function visit(value: unknown): void {
      if (!value || typeof value !== "object") return;
      const node = value as Record<string, any>;
      if (node.type === "CallExpression") {
        const c = node.callee;
        if (
          c?.name === "setTimeout" ||
          (c?.object?.name === "Promise" && c?.property?.name === "race") ||
          (c?.property?.name === "settle" && node.arguments.length)
        )
          violations.push(`line ${node.loc?.start.line}`);
      }
      for (const child of Object.values(node)) {
        if (Array.isArray(child)) child.forEach(visit);
        else if (child && typeof child === "object") visit(child);
      }
    }
    visit(tree);
    expect(violations).toEqual([]);
  });
}
