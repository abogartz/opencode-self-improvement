import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "@babel/parser";
import { ADAPTER_API_VERSION } from "../../src/host/api-version.ts";

const root = resolve(import.meta.dir, "../..");
const adapters = join(root, "src/adapters");
const entryPoints = new Map([
  ["opencode/memory-host.ts", true],
  ["opencode/tui/panel.tsx", false],
]);

// This is a source-policy guard, not proof of runtime ordering. Packed/native
// rejection tests still prove that mismatches stop work before host access.
function inspect(source: string, version = ADAPTER_API_VERSION) {
  const tree = parse(source, {
    sourceType: "module",
    plugins: ["typescript", "jsx"],
  });
  const nodes: any[] = [];
  function visit(node: any) {
    if (!node || typeof node !== "object") return;
    if (typeof node.type === "string") nodes.push(node);
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) child.forEach(visit);
      else if (child && typeof child === "object") visit(child);
    }
  }
  visit(tree);
  const errors: string[] = [];
  const checks = new Set<string>();
  const constants = new Map<string, string>();
  for (const node of tree.program.body) {
    if (
      node.type === "ImportDeclaration" &&
      /^opencode-self-improvement\/(host|status)$/.test(node.source.value)
    ) {
      for (const specifier of node.specifiers) {
        if (
          specifier.type === "ImportSpecifier" &&
          (specifier.imported.type === "Identifier"
            ? specifier.imported.name
            : specifier.imported.value) === "assertAdapterApiVersion"
        )
          checks.add(specifier.local.name);
      }
    }
    if (node.type !== "VariableDeclaration" || node.kind !== "const") continue;
    for (const declaration of node.declarations) {
      if (
        declaration.id.type === "Identifier" &&
        declaration.init?.type === "StringLiteral"
      )
        constants.set(declaration.id.name, declaration.init.value);
    }
  }
  function literal(node: any) {
    if (node?.type === "StringLiteral") return node.value === version;
    if (node?.type !== "Identifier" || constants.get(node.name) !== version)
      return false;
    // A second binding could shadow the module-level literal at its use site.
    return (
      nodes.filter(
        (n) =>
          n.type === "Identifier" &&
          n.name === node.name &&
          nodes.some(
            (parent) =>
              (parent.type === "VariableDeclarator" && parent.id === n) ||
              parent.params?.includes(n),
          ),
      ).length === 1
    );
  }
  let assertions = 0;
  let declarations = 0;
  for (const node of nodes) {
    // Includes renamed imports, re-exports and namespace/computed accesses.
    if (
      (node.type === "Identifier" && node.name === "ADAPTER_API_VERSION") ||
      (node.type === "StringLiteral" && node.value === "ADAPTER_API_VERSION")
    )
      errors.push("adapter must not borrow ADAPTER_API_VERSION");
    if (
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      checks.has(node.callee.name)
    ) {
      assertions++;
      if (node.arguments.length !== 1 || !literal(node.arguments[0]))
        errors.push("version check must use an adapter-owned current literal");
    }
    if (
      node.type === "ObjectProperty" &&
      (node.key.name === "apiVersion" || node.key.value === "apiVersion")
    ) {
      declarations++;
      if (!literal(node.value))
        errors.push(
          "host apiVersion must use an adapter-owned current literal",
        );
    }
  }
  return { errors, assertions, declarations };
}

test("all adapter version declarations and checks use independent current literals", () => {
  const files = [
    ...new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: adapters }),
  ].map((file) => file.replaceAll("\\", "/"));
  for (const file of entryPoints.keys()) expect(files).toContain(file);
  for (const file of files) {
    const result = inspect(readFileSync(join(adapters, file), "utf8"));
    expect(result.errors, file).toEqual([]);
    if (!entryPoints.has(file)) continue;
    expect(
      result.assertions,
      `${file}: missing early version assertion`,
    ).toBeGreaterThan(0);
    if (entryPoints.get(file))
      expect(
        result.declarations,
        `${file}: missing host version`,
      ).toBeGreaterThan(0);
  }
});

for (const [file, hasHost] of entryPoints) {
  test(`${file}: borrowing, changing or removing its expectation is detected`, () => {
    const source = readFileSync(join(adapters, file), "utf8");
    const expectation = `"${ADAPTER_API_VERSION}"`;
    expect(source).toContain(expectation);
    for (const replacement of [
      "ADAPTER_API_VERSION",
      "engine.ADAPTER_API_VERSION",
      '"99.0.0"',
    ]) {
      expect(
        inspect(source.replace(expectation, replacement)).errors.length,
        replacement,
      ).toBeGreaterThan(0);
    }
    const noCheck = source.replace(/assertAdapterApiVersion\([^;]+\);/, "");
    expect(inspect(noCheck).assertions).toBe(0);
    if (hasHost) {
      expect(
        inspect(source.replace(/apiVersion: REQUIRED_API_VERSION,/, ""))
          .declarations,
      ).toBe(0);
      expect(
        inspect(
          source.replace(
            "apiVersion: REQUIRED_API_VERSION",
            "apiVersion: getVersion()",
          ),
        ).errors,
      ).not.toEqual([]);
    }
  });
}

test("renamed imports and computed engine-version reads cannot evade the guard", () => {
  const own = `const required = "${ADAPTER_API_VERSION}";`;
  const check =
    'import { assertAdapterApiVersion as assertVersion } from "opencode-self-improvement/host";';
  expect(inspect(`${check} ${own} assertVersion(required);`).errors).toEqual(
    [],
  );
  for (const source of [
    `${check} import { ADAPTER_API_VERSION as required } from "opencode-self-improvement/host"; assertVersion(required);`,
    `${check} const required = engine["ADAPTER_API_VERSION"]; assertVersion(required);`,
    `${check} ${own} function attach(required: string) { assertVersion(required); }`,
    `${check} let required = "${ADAPTER_API_VERSION}"; assertVersion(required);`,
  ])
    expect(inspect(source).errors, source).not.toEqual([]);
});

const documents = [
  {
    file: "docs/reference/adapter-api.md",
    claims: [
      /contract version is \*\*([^*]+)\*\*/g,
      /`([^`]+)` matches, while/g,
      /apiVersion: "([^"]+)"/g,
      /assertAdapterApiVersion\("([^"]+)"\)/g,
    ],
    counts: [1, 1, 2, 1],
  },
  {
    file: "docs/reference/adapters.md",
    claims: [/expected contract version, currently the literal `"([^"]+)"`/g],
    counts: [1],
  },
  {
    file: "docs/internals/host-contract.md",
    claims: [/experimental version is\s+`([^`]+)`/g],
    counts: [1],
  },
];

for (const { file, claims, counts } of documents) {
  test(`${file}: current version prose and examples match the engine export`, () => {
    const source = readFileSync(join(root, file), "utf8");
    for (const [index, pattern] of claims.entries()) {
      const matches = [...source.matchAll(pattern)];
      // Missing or reworded claims require an explicit update to the guard.
      expect(matches.length, String(pattern)).toBe(counts[index]);
      for (const match of matches)
        expect(match[1], match[0]).toBe(ADAPTER_API_VERSION);
    }
  });
}
