import type { Memory } from "../store/model/memory.ts";

// Keep path punctuation out of prose. Quotes can delimit a single path
// containing spaces, and parentheses inside a path name route groups.
const PATH =
  /(?<!\S)(["'`])([^"'`\r\n]+)\1|(?:file:\/\/\/|\*\*[\\/])?(?:[a-z]:(?=[\\/]))?[\p{L}\p{N}_.\\/+$@#()[\]-]+/giu;

const REFERENCE =
  /(?:file:\/\/\/|\*\*[\\/])?(?:[a-z]:(?=[\\/]))?(?:[\p{L}\p{N}_.\\/+$@[\]-]|\([^()\\/\s]+\)(?=[\\/]))+/giu;

function normalize(path: string): string {
  const normalized = path
    .replace(/^file:\/\/\/(?=[a-z]:)/i, "")
    .replace(/^file:\/\/(?=\/)/i, "")
    .replace(/[\\/]+/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .toLowerCase();
  let end = normalized.length;
  while (end && (normalized[end - 1] === "/" || normalized[end - 1] === "."))
    end--;
  return normalized.slice(0, end);
}

function basename(path: string) {
  return path.slice(path.lastIndexOf("/") + 1);
}

function rooted(path: string) {
  return /^(?:[a-z]:)?\//.test(path);
}

// Chinese, Japanese and Korean prose can touch both ends of a path.
// Script extensions include the long vowel mark in words such as エラー.
const ADJACENT_PROSE =
  /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}]+/u;

// Commas separate paths and colons can introduce a path or line number.
// Other ASCII sentence marks inside a word can belong to a filename.
function proseBoundary(mark = " ", outside = " ") {
  return (
    /[\s,:，。！？；：、（）]/u.test(mark) ||
    (/[?!;]/.test(mark) && /\s/.test(outside))
  );
}

function adjacentPath(
  path: string,
  literal: Set<string>,
  part: RegExpExecArray,
): string {
  if (!path.includes("/") || literal.has(path) || !ADJACENT_PROSE.test(path))
    return path;
  // A single final period can end a sentence. Check directory markers
  // before normalization strips them.
  const { input, index } = part;
  const end = index + part[0].length;
  // A drive-relative path such as C:src/file.ts leaves the drive outside
  // the matched token. A prose label such as fix: still permits recovery.
  const prefix = input.slice(Math.max(0, index - 3), index);
  if (
    /(?:^|[^a-z0-9_])[a-z]:$/i.test(prefix) ||
    /^\.[\\/]/.test(part[0]) ||
    /(?:[\\/]\.?|\.\.)$/.test(part[0]) ||
    !proseBoundary(input[index - 1], input[index - 2]) ||
    !proseBoundary(input[end], input[end + 1])
  )
    return path;
  const parts = path.split(ADJACENT_PROSE).filter(Boolean);
  const key = parts[0];
  if (
    parts.length !== 1 ||
    !key ||
    !key.includes("/") ||
    rooted(key) ||
    /(?:^|\/)\.{1,2}\//.test(key) ||
    !literal.has(key)
  )
    return path;
  // Preserve a match that recovery would lose. A suffix shared with
  // the recovered key remains available as a fallback.
  const suffix = "/" + path;
  for (const stored of literal) {
    if (stored.endsWith(suffix)) return path;
    const tail = "/" + stored;
    if (path.endsWith(tail) && !key.endsWith(tail)) return path;
  }
  return key;
}

// Spaces alone can belong to the checkout. Only split an explicit list
// when both sides identify stored, qualified files. A basename fallback
// cannot decide whether a Windows argument is one path or two.
function windowsPair(text: string, whole: string, literal: Set<string>) {
  if (!/[a-z]:[\\/]/i.test(text)) return;
  const parts = text.split(/(?:[,;]|\sand)\s+/i, 3);
  if (parts.length !== 2) return;
  const paths = parts.map((part) => {
    const raw = part.trim();
    return { raw, path: normalize(raw) };
  });
  if (!paths.some(({ path }) => /^[a-z]:\//.test(path))) return;
  const keys = [...literal].filter((key) => key.includes("/"));
  for (const { path } of paths) {
    if (!path.includes("/")) return;
    if (literal.has(path)) continue;
    if (
      !/^[a-z]:\//.test(path) ||
      !keys.some((key) => path.endsWith("/" + key))
    )
      return;
  }
  // Preserve a stored key spanning the separator.
  if (
    keys.some(
      (key) => key.length > paths[1]!.path.length && whole.endsWith("/" + key),
    )
  )
    return;
  return paths;
}

export function fileQuery(
  query: string,
  rows: readonly Memory[],
  readPath?: string,
) {
  const trimmed = query.trim();
  let whole = normalize(trimmed);
  const literal = new Set<string>();
  for (const row of rows)
    for (const file of row.files ?? []) literal.add(normalize(file));
  const paths = new Map<string, Map<string, string>>();
  function add(path: string, raw: string) {
    if (path.length < 3) return;
    const name = basename(path);
    if (!paths.has(name)) paths.set(name, new Map());
    paths.get(name)?.set(path, raw);
  }
  // Keep stored keys intact before interpreting quotes as shell commands,
  // parentheses as diagnostics, or a leading @ as a file mention.
  // Read tools pass a single Windows path, including any spaces or
  // punctuation in the checkout prefix. Don't score those as prose.
  const driveRead = readPath && /^[a-z]:[\\/]/i.test(readPath) ? readPath : "";
  const pair =
    !driveRead && !literal.has(whole) && windowsPair(trimmed, whole, literal);
  const windowsPath =
    !pair &&
    /^(?:[a-z]:[\\/]|\\\\)[^:*\r\n"<>|?]+$/i.test(trimmed) &&
    [...literal].some((key) => whole.endsWith("/" + key));
  if (pair) {
    for (const { path, raw } of pair) add(path, raw);
  } else if (literal.has(whole) || windowsPath || driveRead === trimmed) {
    add(whole, trimmed);
  } else {
    // The combined pull query appends tool output after the argument.
    // Search that output without reinterpreting any part of the read path.
    if (driveRead) add(normalize(driveRead), driveRead);
    for (const part of trimmed.slice(driveRead.length).matchAll(PATH)) {
      const [match, , quoted] = part;
      const raw = quoted ?? match;
      // A basename at the end of a quoted command is not evidence that
      // the command itself is a path. Preserve spaces within a known key.
      const normalized = normalize(raw);
      const spaced =
        quoted &&
        /\s/.test(raw) &&
        [...literal].some(
          (key) =>
            ((/\s/.test(key) || /^[a-z]:\//.test(normalized)) &&
              normalized.endsWith("/" + key)) ||
            key.endsWith("/" + normalized),
        );
      const tokens =
        spaced || literal.has(normalized)
          ? [raw]
          : (raw.match(REFERENCE) ?? []);
      for (const token of tokens) {
        let path = normalize(token);
        if (
          !quoted &&
          !path.startsWith("@") &&
          token === raw &&
          (!readPath || part.index + driveRead.length >= readPath.length)
        )
          path = adjacentPath(path, literal, part);
        const sole =
          !driveRead &&
          tokens.length === 1 &&
          part.index === 0 &&
          /^[?!,;:]*$/.test(trimmed.slice(match.length));
        if (
          !sole &&
          !/[\\/]/.test(token) &&
          !path.includes(".") &&
          !path.startsWith("@")
        )
          continue;
        if (path.startsWith("@") && !literal.has(path)) path = path.slice(1);
        if (sole) whole = path;
        if (path.startsWith("**/")) path = path.slice(3);
        add(path, token);
      }
    }
  }
  return { whole, paths, trimmed, pair: !!pair };
}

// Only a complete relative path may match below a checkout root.
// Sharing a basename never connects two different qualified paths.
export function fileMatch(
  query: ReturnType<typeof fileQuery>,
  files?: string[],
  references?: Set<string>,
) {
  let rank = 0;
  let token = "";
  let exactName = false;
  let absolute = false;
  let nested = false;
  const tokens: string[] = [];
  const names: string[] = [];
  let exact = "";
  let multiple = false;
  for (const file of files ?? []) {
    const key = normalize(file);
    if (key.length < 3) continue;
    if (key === query.whole) {
      references?.add(key);
      return {
        rank: 4,
        token: query.trimmed,
        tokens: [query.trimmed],
        names,
        absolute: false,
        nested: false,
        multiple: false,
        exactName: false,
      };
    }
    for (const [path, raw] of query.paths.get(basename(key)) ?? []) {
      const [short, long] =
        key.length < path.length ? [key, path] : [path, key];
      if (key !== path && !long.endsWith(`/${short}`)) continue;
      // Only a real matched key can shorten a rooted reference in prose.
      references?.add(path);
      if (references && rooted(path) && key.includes("/")) references.add(key);
      tokens.push(raw);
      const strength = !short.includes("/") ? 1 : key === path ? 3 : 2;
      if (strength === 3) {
        if (exact && exact !== key) multiple = true;
        exact = key;
      }
      const literalName = strength === 1 && key === path;
      if (strength < rank) continue;
      // A relative suffix is weaker in either direction. A checkout root
      // on the key or the query can still identify the same file.
      const relativeSuffix = strength === 2 && !rooted(long);
      nested = strength > rank ? relativeSuffix : nested && relativeSuffix;
      if (strength > rank || (literalName && !exactName)) {
        rank = strength;
        token = raw;
        exactName = literalName;
        absolute = false;
        names.length = 0;
      }
      if (strength === 1 && literalName === exactName) {
        absolute ||= rooted(key);
        names.push(raw);
      }
    }
  }
  return { rank, token, tokens, names, multiple, exactName, absolute, nested };
}

// Resolve the identity of a near-copy once, before comparing timestamps.
// A correction may identify the requested file in prose even if its keys
// describe another file. A basename in prose alone cannot override a
// different qualified key.
export function copyPriorities(
  references: Set<string>,
  hits: {
    m: Memory;
    rank: number;
    exactName: boolean;
    absolute: boolean;
    nested: boolean;
  }[],
) {
  const priorities = new Map<Memory, number>();
  if (!references.size) return priorities;
  const qualified = [...references].filter((path) => path.includes("/"));
  const names = [...references].filter((path) => !path.includes("/"));
  for (const { m, rank, exactName, absolute, nested } of hits) {
    // Qualified path > nested path or literal name > basename fallback.
    let strength = rank;
    if (rank >= 2)
      strength = nested || (rank === 4 && !qualified.length) ? 2 : 3;
    else if (exactName || absolute) strength = 2;
    if (strength < 3 && (qualified.length || !m.files?.length)) {
      const text = normalize(m.content);
      if (qualified.some((path) => mentionsPath(text, path))) strength = 3;
      else if (
        !m.files?.length &&
        names.some((path) => mentionsPath(text, path))
      )
        strength = 2;
    }
    if (strength) priorities.set(m, strength);
  }
  return priorities;
}

// Separate the names in a row from its prose. Anything with a dot or a
// separator can be a file, including code such as Math.round. `own` lists the
// requested file's names, which are neither evidence nor a conflict.
export function splitNames(content: string, own: ReadonlySet<string>) {
  const names = new Set<string>();
  const prose: string[] = [];
  for (const token of content.match(REFERENCE) ?? []) {
    // Most tokens are plain words, which normalizing would only lower-case.
    const name = /[@./\\]/.test(token)
      ? normalize(token).replace(/^@/, "")
      : token.toLowerCase();
    if (own.has(name)) continue;
    if (/[./]/.test(name)) names.add(name);
    else prose.push(token);
  }
  return { names, prose: prose.join(" ") };
}

export function mentionsQualifiedPath(
  references: Set<string>,
  content: string,
) {
  let text: string | undefined;
  for (const path of references) {
    if (!path.includes("/")) continue;
    text ??= normalize(content);
    if (mentionsPath(text, path)) return true;
  }
  return false;
}

function mentionsPath(text: string, path: string) {
  for (let i = text.indexOf(path); i >= 0; i = text.indexOf(path, i + 1)) {
    const end = i + path.length;
    if (
      (i === 0 || /[\s"'(=:<\x60]/.test(text[i - 1]!)) &&
      (end === text.length ||
        /[\s"'),;:!?>\x60]/.test(text[end]!) ||
        (text[end] === "." && /\s/.test(text[end + 1] ?? "")))
    )
      return true;
  }
  return false;
}

// Only exchange slots for the same filename. A global boost would move
// unrelated prose down, and a pairwise exception would break sort transitivity.
export function preferExactNames<
  T extends {
    rank: number;
    names: string[];
    exactName: boolean;
    absolute: boolean;
    score: number;
  },
>(ranked: T[], longQuery: (token: string) => boolean) {
  const literalScores = new Map<string, number>();
  for (const hit of ranked)
    if (hit.exactName)
      for (const name of hit.names)
        if (!literalScores.has(name)) literalScores.set(name, hit.score);
  if (!literalScores.size) return;
  // A row naming two files connects their competing slots. Partition each
  // connected set once, so neither file order nor a second swap loses a hit.
  const owner = new Map<string, number>();
  const parent = new Map<number, number>();
  function root(i: number) {
    while (parent.has(i)) {
      const next = parent.get(i)!;
      parent.set(i, parent.get(next) ?? next);
      i = next;
    }
    return i;
  }
  const eligible: number[] = [];
  for (const [i, hit] of ranked.entries()) {
    if (hit.rank !== 1) continue;
    eligible.push(i);
    for (const name of hit.names) {
      // An absolute key can be the literal file under a checkout root.
      // Preserve a stronger prose match, but let the literal win a tie.
      if (hit.absolute && hit.score > (literalScores.get(name) ?? -1)) continue;
      // In prose only break ties. In short lookups prefer the literal name.
      const key = longQuery(name) ? `${hit.score}:${name}` : `*:${name}`;
      const first = owner.get(key);
      if (first === undefined) owner.set(key, i);
      else {
        const a = root(first);
        const b = root(i);
        if (a !== b) parent.set(Math.max(a, b), Math.min(a, b));
      }
    }
  }
  const groups = new Map<number, number[]>();
  for (const i of eligible) {
    const group = root(i);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(i);
  }
  for (const slots of groups.values()) {
    const matches = slots.map((i) => ranked[i]);
    let next = 0;
    for (const exact of [true, false])
      for (const hit of matches) {
        if (hit.exactName !== exact) continue;
        ranked[slots[next++]] = hit;
      }
  }
}

type Match = { rank: number; score: number };

// A mixed query can name a file shared by many rows. Only an unambiguous
// best file hit gets priority over prose. Pure lookups keep path ordering.
export function matchOrder(query: ReturnType<typeof fileQuery>, hits: Match[]) {
  const pure = query.paths.get(basename(query.whole))?.has(query.whole);
  let best = 1;
  let count = 0;
  for (const { rank } of hits) {
    if (rank > best) {
      best = rank;
      count = 0;
    }
    if (rank === best) count++;
  }
  const priority = (rank: number) =>
    pure || (rank === best && count === 1) ? Math.max(rank, 1) : 1;
  return (a: Match, b: Match) =>
    priority(b.rank) - priority(a.rank) || b.score - a.score || b.rank - a.rank;
}
