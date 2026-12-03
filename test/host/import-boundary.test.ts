import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parse } from "@babel/parser";

const ROOT = resolve(import.meta.dir, "../..");
const SRC = join(ROOT, "src");
const publicEngine = new Set([
  "opencode-self-improvement/host",
  "opencode-self-improvement/status",
]);
// A host SDK is a package that only the harness process provides: the plugin
// or extension interface a host exposes to code it loads, plus the runtime
// libraries the host injects into that process (its UI layer and AI client
// packages). Shared code reaches a host only through an adapter, so importing
// one outside src/adapters/ is a boundary violation, and adopting a harness
// means adding its SDK here. Membership: every SDK package an adapter
// imports, the host-SDK inventory in scripts/test-adapter-package.ts, the
// integration manifests under integration/, and the retired Pi package named
// in README.pi.md. Matching is by package root: a member or one of its
// subpaths is that SDK; a package that merely contains a host name is not.
const hostSdks = new Set([
  "@opencode/plugin",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-ai",
  "@oh-my-pi/pi-ai",
  "@oh-my-pi/pi-catalog",
  "@oh-my-pi/pi-coding-agent",
  "@mariozechner/pi-coding-agent",
  "@opentui/core",
  "@opentui/solid",
  "solid-js",
]);
function isHostSdk(specifier: string): boolean {
  const pkg = specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");
  return hostSdks.has(pkg);
}
const forwarders = new Set(["src/index.ts", "index.ts", "tui.ts"]);
// Former translator paths stay forbidden if shared code recreates the old route.
const legacyAdapters = new Set([
  "src/core/host.ts",
  "src/events.ts",
  "src/capture/runtime.ts",
  "src/capture/transcript.ts",
  "src/identity/host-events.ts",
  "src/init/ensure.ts",
  "src/inject/host-delivery.ts",
]);
function isAdapter(target: string): boolean {
  return (
    target.startsWith("src/adapters/") ||
    target === "src/adapters" ||
    target.startsWith("src/tui/") ||
    legacyAdapters.has(target) ||
    legacyAdapters.has(`${target}.ts`)
  );
}

function violations(file: string, source: string): string[] {
  const found: string[] = [];
  const rel = relative(ROOT, file).replaceAll("\\", "/");
  const owner = rel.match(/^src\/adapters\/([^/]+)\//)?.[1];
  const adapterTree = rel.startsWith("src/adapters/");
  const tree = parse(source, {
    sourceType: "unambiguous",
    plugins: ["typescript", "jsx"],
    createImportExpressions: true,
  });
  function check(node: any) {
    if (!node) return;
    const specifier: string | undefined =
      node?.type === "StringLiteral"
        ? node.value
        : node?.type === "TemplateLiteral" && node.expressions.length === 0
          ? node.quasis[0].value.cooked
          : undefined;
    const reject = () =>
      found.push(
        `${rel}:${node?.loc?.start.line}: unsupported dependency ${specifier ?? "(computed)"}`,
      );
    if (specifier === undefined) {
      if (owner) reject();
      return;
    }
    if (
      specifier === "opencode-self-improvement" ||
      specifier.startsWith("opencode-self-improvement/")
    ) {
      if (!publicEngine.has(specifier)) reject();
      return;
    }
    if (isHostSdk(specifier)) {
      if (!adapterTree) {
        found.push(
          `${rel}:${node?.loc?.start.line}: host SDK import outside src/adapters ${specifier}`,
        );
      }
      return;
    }
    if (
      owner &&
      (specifier.startsWith("#") ||
        specifier.startsWith("file:") ||
        isAbsolute(specifier))
    ) {
      reject();
      return;
    }
    if (!specifier.startsWith(".")) return;
    const target = relative(ROOT, resolve(dirname(file), specifier)).replaceAll(
      "\\",
      "/",
    );
    // Entry forwarders are another route into an adapter, not a core API.
    if (owner && target.startsWith(`src/adapters/${owner}/`)) return;
    if (owner) {
      reject();
      return;
    }
    if (
      isAdapter(target) ||
      forwarders.has(target) ||
      forwarders.has(`${target}.ts`)
    ) {
      found.push(`${rel}:${node.loc.start.line}: core imports ${specifier}`);
    }
  }
  function visit(node: any) {
    if (!node || typeof node !== "object") return;
    if (
      [
        "ImportDeclaration",
        "ExportNamedDeclaration",
        "ExportAllDeclaration",
        "ImportExpression",
      ].includes(node.type)
    )
      check(node.source);
    else if (node.type === "TSExternalModuleReference") check(node.expression);
    else if (node.type === "TSImportType") check(node.argument);
    else if (
      node.type === "CallExpression" &&
      node.callee?.type === "Identifier" &&
      node.callee.name === "require"
    )
      check(node.arguments[0]);
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) child.forEach(visit);
      else if (child && typeof child === "object") visit(child);
    }
  }
  visit(tree);
  return found;
}

test("shared source cannot depend on adapters or their entry forwarders", () => {
  const files = [
    ...new Bun.Glob("**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}").scanSync({
      cwd: SRC,
    }),
  ]
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => !file.startsWith("adapters/") && file !== "index.ts");
  expect(files).toContain("runtime/setup.ts");
  expect(files.length).toBeGreaterThan(100);
  expect(
    files.flatMap((file) => {
      const path = join(SRC, file);
      return violations(path, readFileSync(path, "utf8"));
    }),
  ).toEqual([]);
});

test("each adapter owns its implementation without cross-adapter imports", () => {
  const files = [
    ...new Bun.Glob("**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}").scanSync({
      cwd: join(SRC, "adapters"),
    }),
  ].map((file) => file.replaceAll("\\", "/"));
  expect(files).toContain("opencode/plugin.ts");
  for (const file of files) {
    expect(file.split("/").length).toBeGreaterThan(1);
    const path = join(SRC, "adapters", file);
    expect(violations(path, readFileSync(path, "utf8")), file).toEqual([]);
  }
  const file = join(SRC, "adapters/oh-my-pi/extension.ts");
  for (const source of [
    'import { textContent } from "../pi/delivery.ts";',
    'export * from "../pi-family/capture.ts";',
    'import type { PluginCtx } from "../opencode/context.ts";',
    'const lazy = import("../pi/runtime.ts");',
    'import "../../../index.ts";',
  ])
    expect(violations(file, source), source).toHaveLength(1);
  expect(violations(file, 'import "./capture.ts";')).toEqual([]);
  expect(violations(file, 'import "../../host/runtime.ts";')).toHaveLength(1);
  expect(violations(file, 'import "opencode-self-improvement/host";')).toEqual(
    [],
  );
  expect(
    violations(file, 'import "opencode-self-improvement/status";'),
  ).toEqual([]);
});

test("adapters cannot bypass the public engine API with types, aliases or lazy loads", () => {
  const file = join(SRC, "adapters/pi/runtime.ts");
  for (const source of [
    'import "../../runtime/setup.ts";',
    'import type { MemoryHost } from "../../host/runtime.ts";',
    'export { memoryRoot } from "../../core/config/paths.ts";',
    'const helpers = require("../../telemetry/record.ts");',
    'type Private = typeof import("../../host/runtime.ts");',
    'import "opencode-self-improvement/src/runtime/setup.ts";',
    'import "opencode-self-improvement/pi";',
    'import "opencode-self-improvement/oh-my-pi";',
    'import "opencode-self-improvement/tui";',
    'import "opencode-self-improvement";',
    'import "#engine";',
    "const helper = import(`../../host/runtime.ts`);",
    "const helper = import(variable);",
    "const helper = require(variable);",
  ])
    expect(violations(file, source), source).toHaveLength(1);
});

test("boundary inspection covers values, types, re-exports and lazy dependencies", () => {
  const file = join(SRC, "runtime/setup.ts");
  for (const source of [
    'import { toolIdentity } from "../adapters/opencode/identity.ts";',
    'import type { Context } from "../adapters/pi/context.ts";',
    'export * from "../adapters/oh-my-pi/context.ts";',
    'export { toolIdentity } from "../adapters/opencode/identity.ts";',
    'const module = import("../adapters/opencode/identity.ts");',
    'const module = require("../adapters/opencode/identity.ts");',
    'import module = require("../adapters/opencode/identity.ts");',
    'type Module = typeof import("../adapters/opencode/identity.ts");',
    'import "../runtime/../adapters/opencode/identity.ts";',
    'import "../index.ts";',
    'import "../../index";',
    'import "../../tui.ts";',
    ...[...legacyAdapters, "src/tui/panel.tsx"].map(
      (target) => `import "../${target.slice(4)}";`,
    ),
    'import { createOpenCodeHost } from "../core/host";',
    'import "opencode-self-improvement/pi";',
    'import "opencode-self-improvement/oh-my-pi";',
    'import "opencode-self-improvement/tui";',
    'import "opencode-self-improvement";',
  ])
    expect(violations(file, source), source).toHaveLength(1);
  expect(
    violations(file, 'import type { MemoryHost } from "../host/runtime.ts";'),
  ).toEqual([]);
  expect(
    violations(file, 'const example = "../adapters/opencode/identity.ts";'),
  ).toEqual([]);
});

const hostSdkImportForms = [
  'import { Plugin } from "@opencode/plugin/promise/plugin";',
  'import type { Model } from "@oh-my-pi/pi-ai";',
  'export * from "@earendil-works/pi-coding-agent";',
  'export { completeSimple } from "@oh-my-pi/pi-ai";',
  'const sdk = import("@opencode/plugin");',
  'const sdk = require("solid-js");',
  'type Sdk = typeof import("@opentui/solid");',
  "const sdk = import(`@opentui/core`);",
  'import "@mariozechner/pi-coding-agent";',
  'import sdk = require("@oh-my-pi/pi-catalog");',
];

test("shared source cannot reach a host SDK in any import form", () => {
  const file = join(SRC, "runtime/setup.ts");
  for (const source of hostSdkImportForms)
    expect(violations(file, source), source).toHaveLength(1);
  expect(
    violations(
      file,
      'import { z } from "zod";\nimport { Plugin } from "@opencode/plugin/tui";',
    ),
  ).toEqual([
    "src/runtime/setup.ts:2: host SDK import outside src/adapters @opencode/plugin/tui",
  ]);
});

test("the adapter layer owns every host SDK import", () => {
  const file = join(SRC, "adapters/opencode/plugin.ts");
  for (const source of hostSdkImportForms)
    expect(violations(file, source), source).toEqual([]);
});

test("shared source contains no host SDK import today", () => {
  const offenders = [
    ...new Bun.Glob("**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}").scanSync({
      cwd: SRC,
    }),
  ]
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => !file.startsWith("adapters/"))
    .flatMap((file) => {
      const path = join(SRC, file);
      return violations(path, readFileSync(path, "utf8")).filter((violation) =>
        violation.includes("host SDK"),
      );
    });
  expect(offenders).toEqual([]);
});

test("a package that merely contains a host name is not a host SDK", () => {
  // Community forks and renamed packages are ordinary dependencies: only the
  // package root decides membership, never a substring or a name prefix.
  const file = join(SRC, "runtime/setup.ts");
  for (const source of [
    'import { fork } from "solid-js-router";',
    'import { helpers } from "@opencode/plugin-community";',
    'import type { T } from "@oh-my-pi/pi-ai-utils/types";',
    'import { theme } from "opentui-themes";',
  ])
    expect(violations(file, source), source).toEqual([]);
});

test("the own-package guard owns opencode-self-improvement specifiers", () => {
  // `opencode-self-improvement/sdk` carries the host name but is this package,
  // so it stays an unsupported engine path under the package guard and the
  // public entry points stay allowed; the guards never double-report.
  const file = join(SRC, "runtime/setup.ts");
  expect(violations(file, 'import "opencode-self-improvement/sdk";')).toEqual([
    "src/runtime/setup.ts:1: unsupported dependency opencode-self-improvement/sdk",
  ]);
  expect(violations(file, 'import "opencode-self-improvement/host";')).toEqual(
    [],
  );
});

test("a subpath of a host SDK is the same host SDK", () => {
  // Deep imports reach the host through its package exports; the package root,
  // scoped or bare, decides the verdict, not the depth of the path.
  const file = join(SRC, "runtime/setup.ts");
  for (const source of [
    'import { tui } from "@opencode/plugin/tui";',
    'import { context } from "@opencode/plugin/tui/context";',
    'import { store } from "solid-js/store";',
    'import type { Extension } from "@earendil-works/pi-coding-agent/dist/extensions/types";',
    'import { runner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";',
  ])
    expect(violations(file, source), source).toHaveLength(1);
});

test("every violation message reports one portable path", () => {
  // Every message site interpolates one normalised relative path, so each
  // pair below must produce at least one message that contains no backslash
  // and starts with `src/runtime/nested/setup.ts:`, on every platform.
  // Pairs are judged one at a time because they can bite on different
  // platforms. The backslash-named directory is a single file name on macOS
  // and Linux but a path separator on Windows, so an unnormalised path
  // there carries a literal backslash even in a local run: the own-package
  // and host-SDK pairs fail this guard everywhere. A relative specifier is
  // resolved by string arithmetic, where `..` pops a platform-dependent
  // number of components from such a name, so whether a traversal reaches
  // an adapter is not portable and no assertion here may depend on it. The
  // core-imports pair therefore resolves from the forward-slash file, whose
  // `../..` lands on the adapter identically on every platform; its
  // no-backslash check can only bite on Windows, where the raw path
  // actually differs.
  const backslashFile = join(ROOT, "src", "runtime\\nested", "setup.ts");
  const nestedFile = join(ROOT, "src", "runtime", "nested", "setup.ts");
  const portable = "src/runtime/nested/setup.ts:";
  const pairs: [string, string][] = [
    [backslashFile, 'import "opencode-self-improvement/sdk";'],
    [backslashFile, 'import { Plugin } from "@opencode/plugin";'],
    [nestedFile, 'import "../../adapters/opencode/identity.ts";'],
  ];
  for (const [file, source] of pairs) {
    const messages = violations(file, source);
    expect(messages.length, source).toBeGreaterThan(0);
    for (const message of messages) {
      expect(message.includes("\\")).toBe(false);
      expect(message.startsWith(portable), message).toBe(true);
    }
  }
});

test("a computed or empty specifier stays outside the host SDK verdict", () => {
  // A dynamic load can name anything, and rejecting every computed specifier
  // would break legitimate lazy loading, so only literal specifiers are
  // judged, exactly as the other rules judge them.
  const file = join(SRC, "runtime/setup.ts");
  for (const source of [
    "const sdk = import(variable);",
    'const sdk = require(prefix + "solid-js");',
    "const sdk = import(`${name}`);",
    'import("");',
  ])
    expect(violations(file, source), source).toEqual([]);
});
