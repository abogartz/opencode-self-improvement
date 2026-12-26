import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { GFM, parser } from "@lezer/markdown";

const root = resolve(import.meta.dir, "../..");
const guide = "docs/STYLE.md";
const markdown = parser.configure(GFM);
const terms = [
  "session",
  "harness",
  "compaction",
  "prompt",
  "store",
  "JSONL",
  "token",
  "seat",
  "arm",
  "ride",
  "grounding",
  "host shutdown grant",
];
const read = (file: string) =>
  readFileSync(resolve(root, file), "utf8").replaceAll("\r\n", "\n");
const style = read(guide);

// Both usage labels and consumption statements require an actual count.
const numberWord =
  /zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|(?:thir|four|fif|six|seven|eigh|nine)teen|(?:twen|thir|for|fif|six|seven|eigh|nine)ty(?:[- ](?:one|two|three|four|five|six|seven|eight|nine))?|hundreds?|thousands?|millions?|billions?|many|few/;
const amount = String.raw`(?:\d+(?:,\d{3})*[km]?|${numberWord.source})`;
// Accept annotations and rates, but not credential lists like "2 for staging".
const quantity = new RegExp(
  String.raw`\btokens\s+(?:used|consumed)\s*:\s*~?${amount}(?=[ \t]*(?:$|[.!?;,|(])|\s+per\b)`,
  "im",
);
const consumption = new RegExp(
  String.raw`\b(?:model|reply|response|prompt|completion|request|api)\s+(?:has\s+)?(?:used|consumed|generated)\s+${amount}(?:\s+of)?\s+tokens?\b`,
  "i",
);

// Scan visible prose. Preserve offsets so a link elsewhere on the page
// cannot excuse an earlier use, and keep original lines for diagnostics.
function check(file: string, source: string) {
  const chars = source.split("");
  const tree = markdown.parse(source);
  const refs = new Map<string, string>();
  const label = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
  tree.iterate({
    enter(node) {
      if (node.name === "LinkReference") {
        const key = node.node.getChild("LinkLabel");
        const url = node.node.getChild("URL");
        if (key && url) {
          const id = label(source.slice(key.from + 1, key.to - 1));
          if (!refs.has(id)) refs.set(id, source.slice(url.from, url.to));
        }
      }
      if (
        /^(CodeBlock|FencedCode|InlineCode|URL|Image|LinkReference|LinkLabel|LinkTitle|Comment|CommentBlock|HTMLTag|EmphasisMark)$/.test(
          node.name,
        )
      ) {
        chars.fill(" ", node.from, node.to);
        return false;
      }
    },
  });
  const text = chars.join("");
  const missing: string[] = [];
  for (const term of terms) {
    const pattern = term.replaceAll(" ", "\\s+");
    const plural = term === "harness" ? "es" : "s";
    const forms =
      term === "ride"
        ? /\b(?:rides?|riding|rode|ridden)\b/i
        : new RegExp(`\\b${pattern}(?:${plural})?\\b`, "i");
    const hit = forms.exec(text);
    if (!hit) continue;
    const slug = term.toLowerCase().replaceAll(" ", "-");
    let node = tree.resolveInner(hit.index, 1);
    while (node.parent && node.name !== "Link" && !node.type.is("Block"))
      node = node.parent;
    let url: string | undefined;
    if (node.name === "Link") {
      const dest = node.getChild("URL");
      const ref = node.getChild("LinkLabel");
      const id = ref && source.slice(ref.from + 1, ref.to - 1);
      url = dest
        ? source.slice(dest.from, dest.to)
        : refs.get(
            label(
              id || source.slice(node.from + 1, (ref?.from ?? node.to) - 1),
            ),
          );
    }
    if (url) {
      const [path, anchor] = url.split("#");
      const target = path ? posix.join(posix.dirname(file), path) : file;
      if (target === guide && anchor === slug) continue;
    }
    if (file === guide && source.slice(0, hit.index).endsWith("\n### "))
      continue;
    const end = node.name === "Link" ? node.to : hit.index + hit[0].length;
    while (node.parent && !node.type.is("Block")) node = node.parent;
    const after = text.slice(end, node.to);
    // Match the guide's definition form instead of guessing which asides to exclude.
    if (/^\s*\(\s*(?:an?|the)\s+[a-z][^()]{0,150}\)/i.test(after)) continue;
    const line = source.slice(0, hit.index).split("\n").length;
    missing.push(`${file}:${line} ${term}`);
  }
  // Count each credential phrase once. In "access tokens per request",
  // the same occurrence must not also supply the model-usage signal.
  const credential =
    /\b(?:access|api|auth|authentication|bearer|login|secret|viewer|startup)[\s-]+tokens?\b|\btokens?\s+(?:authentication|as credentials?|to log in|\((?:a |an )?(?:credential|secret|access key))\b/gi;
  const sessionCredential =
    /\bsession\s+tokens?\s+(?:expires?|to sign in|in\s+(?:[\w-]+\s+){0,3}headers?)\b/gi;
  const rest = text.replace(sessionCredential, "#").replace(credential, "#");
  const usage =
    /\b(?:input|output|completion|prompt|reasoning|billing|capture|generated|estimated|per|[0-9]+[km]?)[\s-]+tokens?\b|\btokens\s+(?:per\s+request\b|used\s*\|)|\btokens?\s+(?:budgets?|count|usage|costs?|estimates?|limit|billing|\((?:a |an )?(?:billing unit|unit of text|piece of text))\b/i;
  const billing =
    /\b(?:tokens\s+(?:(?:are|were)\s+)?(?:used|counted)|count(?:s|ed|ing)?\s+tokens)\s+(?:for|to\s+calculate)\s+billing\b(?!\s+access\b)/i;
  // A passive question can also ask about signing in. Only match it
  // if it ends at "used" or "consumed".
  const counts =
    /\bhow\s+many\s+tokens\s+(?:(?:did|does|will)\s+(?:(?:the|your)\s+)?(?:model|reply|prompt)\b|(?:were|are)\s+(?:used|consumed)\s*(?:\?|$))/i;
  const sessionUsage =
    /\breported\s+session\s+tokens?\b|\bsession\s+tokens\s+and\s+(?:capture\s+)?estimates?\b/i;
  const mixed =
    rest !== text &&
    [usage, billing, quantity, consumption, counts, sessionUsage].some(
      (pattern) => pattern.test(rest),
    );
  return { missing, mixed };
}

test("every glossary target names a term and explains it", () => {
  for (const term of terms)
    expect(style).toMatch(new RegExp(`^### ${term}\\n\\n[A-Za-z].{12,}`, "im"));
});

test("first use needs an explanation or a link to that entry", () => {
  const scan = (s: string) => check("docs/reference/example.md", s).missing;
  for (const term of terms) {
    expect(scan(`Use the ${term} now.`)).toHaveLength(1);
    expect(scan(`${term} (a short explanation)`)).toEqual([]);
    const slug = term.toLowerCase().replaceAll(" ", "-");
    const link = `[${term}](../STYLE.md#${slug})`;
    expect(scan(link)).toEqual([]);
    expect(scan(`${term} appears before ${link}.`)).toHaveLength(1);
  }
  expect(scan("Sessions start here. Session (a conversation).")).toHaveLength(
    1,
  );
  expect(scan("[harnesses](../STYLE.md#ride)")).toHaveLength(1);
  expect(scan("[store](other.md#store)")).toHaveLength(1);
  expect(
    scan("[session](other.md) (a conversation with its own history)"),
  ).toEqual([]);
  expect(scan("Open a session (recommended for beginners)")).toHaveLength(1);
  expect(scan("Start a session (for best results).")).toHaveLength(1);
  expect(scan("Start a session (if needed).")).toHaveLength(1);
  expect(scan("Start a session (optional step).")).toHaveLength(1);
  expect(scan("Start a session\n\n(for best results)")).toHaveLength(1);
  expect(
    scan("Start a session\n(a conversation with its own history)."),
  ).toEqual([]);
  expect(scan("[**session**](../STYLE.md#session)")).toEqual([]);
  expect(scan("[new session](../STYLE.md#session)")).toEqual([]);
  expect(scan("[ session](../STYLE.md#session)")).toEqual([]);
  expect(scan("Riding along. It rode along.")).toHaveLength(1);
  expect(scan("[rode](../STYLE.md#ride)")).toEqual([]);
  expect(scan("session (below the header)")).toHaveLength(1);
  expect(scan("session (see the install page)")).toHaveLength(1);
  expect(scan("session (as explained below)")).toHaveLength(1);
  expect(scan("[seat][Setup]\n\n[setup]: ../STYLE.md#seat")).toEqual([]);
  expect(scan("[seat][]\n\n[seat]: ../STYLE.md#seat")).toEqual([]);
  expect(scan("[seat]\n\n[seat]: ../STYLE.md#ride")).toHaveLength(1);
  expect(
    scan("~~~sh\nprompt\n~~~\n[help](https://example.com/session)"),
  ).toEqual([]);
});

test.each([
  "12k tokens",
  "priced per token",
  "Tokens used: 5",
  "Tokens used: five",
  "Tokens used: twenty-five.",
  "Tokens used: 1,234.",
  "Tokens used: 5 (estimated).",
  "Tokens used: 12 per call.",
  "Tokens used: 5, mostly input.",
  "Tokens used: ~5",
  "Tokens consumed: 5",
  "The model used five tokens.",
  "The API consumed five tokens to generate the answer.",
  "The model has consumed one token.",
  "The request used twenty-five tokens.",
  "The reply consumed five tokens.",
  "Tokens are used for billing.",
  "Tokens are used to calculate billing.",
  "Providers count tokens for billing.",
  "How many tokens did the model use?",
  "How many tokens does your model use?",
  "How many tokens were used?",
  "The reply consumed thousands of tokens.",
  "Tokens per request",
  "Session token costs",
  "Session token estimates",
  "Token budgets",
])("recognizes model usage alongside credentials: %s", (usage) => {
  expect(check("README.md", `Send a bearer token. ${usage}`).mixed).toBe(true);
});

test.each([
  "The server accepts two tokens.",
  "The request used an expired token.",
  "The request used the wrong token.",
  "The response generated a new token.",
  "Each request used a different token.",
  "The request consumed the refresh token.",
  "The request used two refresh tokens to sign in.",
  "How many tokens were used to sign in?",
  "How many tokens are used for sign-in?",
  "Tokens used: 2 for staging, 1 for production.",
  "The server consumed the refresh tokens.",
  "The auth server consumed two tokens during sign-in.",
  "Create tokens for billing admins.",
  "Tokens used for billing access expire daily.",
  "Create two tokens, one for staging and one for production.",
  "Revoke many tokens at once.",
  "Count tokens issued by the auth server.",
  "How many tokens can I create?",
  "Tokens used: one for staging, one for production.",
])("credential counts alone do not establish model usage: %s", (text) => {
  expect(check("README.md", `Send a bearer token. ${text}`).mixed).toBe(false);
});

test("a request can use a credential without consuming model tokens", () => {
  expect(
    check(
      "README.md",
      "Token (a credential). The request used a refresh token.",
    ),
  ).toEqual({ missing: [], mixed: false });
});

test("session tokens need context to distinguish usage from credentials", () => {
  expect(
    check(
      "README.md",
      "Token (a piece of text). Use an authentication token to sign in.",
    ).mixed,
  ).toBe(true);
  expect(
    check(
      "README.md",
      "Token (a secret credential). Your session token expires.",
    ).mixed,
  ).toBe(false);
  expect(
    check("README.md", "Reported session tokens. Your session token expires.")
      .mixed,
  ).toBe(true);
  expect(check("README.md", "Reported session tokens.").mixed).toBe(false);
});

test("mixed token senses count independently of first use", () => {
  const page = "Token (a billing unit). Count input tokens.";
  expect(check("README.md", page).mixed).toBe(false);
  expect(check("README.md", "An access token used to sign in.").mixed).toBe(
    false,
  );
  expect(
    check("README.md", "Count completion tokens. Send an access token.").mixed,
  ).toBe(true);
  expect(
    check("README.md", "Token (a unit of text). Token (a credential).").mixed,
  ).toBe(true);
  expect(check("README.md", `${page} Send an access token.`)).toEqual({
    missing: [],
    mixed: true,
  });
});

test.each([
  ["Send access tokens per request. Send API tokens per request.", false],
  ["Access token costs. A bearer token limits access.", false],
  ["The startup token is shared. Both processes agree on one token.", false],
  ["Send a bearer token. Tokens are used for authentication.", false],
  ["Tokens used: API tokens and bearer tokens.", false],
  ["Send a bearer token. Tokens used: see the sign-in guide.", false],
  ["Send a bearer token. Tokens used: empty.", false],
  ["Send a bearer token. Count access tokens used for billing.", false],
  ["Send a bearer token. Tokens are used to view billing details.", false],
  ["Send access tokens per request. Count input tokens.", true],
  ["Count input tokens. Send your session token in the header.", true],
  ["Send a bearer token.\n\n| Tokens used | 5 |", true],
  [
    "Track harness activity, session tokens and capture estimates. Use a bearer token to sign in.",
    true,
  ],
  ["Send your session tokens in the header.", false],
  [
    "Count input tokens. Send your session token in the Authorization header.",
    true,
  ],
  [
    "Count input tokens. Put a session token in the `Authorization` header.",
    true,
  ],
  [
    "Use a startup token. Send your session token to fetch usage statistics.",
    false,
  ],
  ["Use a startup token. A session token can show billing details.", false],
])("distinguishes token contexts in %s", (text, mixed) => {
  expect(check("README.md", text).mixed).toBe(mixed);
});

const files = [
  "README.md",
  ...new Bun.Glob("docs/**/*.md").scanSync({ cwd: root, dot: true }),
]
  .map((file) => file.replaceAll("\\", "/"))
  .sort();
const pages = files.map((file) => ({ file, ...check(file, read(file)) }));
const missing = pages.flatMap((p) => p.missing);
const mixed = pages.filter((p) => p.mixed).map((p) => p.file);

// Lower each ceiling as the corresponding pages are edited.
const MAX_MISSING = 151;
const MAX_MIXED = 2;
test(`first uses without explanations: ${missing.length}`, () => {
  expect(files).toContain(guide);
  expect(files.length).toBeGreaterThan(5);
  expect(
    missing.length,
    [
      "Explain each new term in parentheses or link to its entry in docs/STYLE.md. Keep MAX_MISSING at or below its current value.",
      ...missing,
    ].join("\n"),
  ).toBeLessThanOrEqual(MAX_MISSING);
});
test(`pages with both token senses: ${mixed.length}`, () => {
  expect(
    mixed.length,
    [
      "Use ‘access key’ for credentials on pages about model tokens. Keep MAX_MIXED at or below its current value.",
      ...mixed,
    ].join("\n"),
  ).toBeLessThanOrEqual(MAX_MIXED);
});
