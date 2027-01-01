// When an unkeyed memory can correct one keyed to the requested file.
import type { Memory } from "../store/model/memory.ts";
import { type fileQuery, splitNames } from "./file-match.ts";
import { type fileContext, words } from "./score.ts";

export interface CorrectionRule {
  /** Rows keyed to the requested file. */
  anchors: ReadonlySet<Memory>;
  /** An unkeyed row whose prose answers the rest of the query. */
  supported(m: Memory): boolean;
  /** Whether the correction avoids naming a file its original does not. */
  compatible(original: Memory, correction: Memory): boolean;
}

// One compound identifier can connect two previously separate query groups.
// Merge all overlaps before excluding path words, without changing scoring.
function independentConcepts(
  concepts: readonly ReadonlySet<string>[],
  token: string,
) {
  const byWord = new Map<string, Set<string>>();
  for (const concept of concepts) {
    let group = new Set<string>();
    for (const word of concept) {
      let other = byWord.get(word);
      if (other === group) continue;
      if (!other) {
        group.add(word);
        byWord.set(word, group);
        continue;
      }
      // Move the smaller group so repeated joins cannot recopy a long query.
      if (other.size > group.size) [group, other] = [other, group];
      for (const member of other) {
        group.add(member);
        byWord.set(member, group);
      }
    }
  }
  for (const word of words(token)) {
    const group = byWord.get(word);
    if (group) for (const member of group) byWord.delete(member);
  }
  return byWord;
}

/**
 * File keys are optional, so a correction can arrive without one. Its text
 * then has to connect it to the query: two different query words, from two
 * concepts, that are not part of the path. This never admits a row. It only
 * lets recency decide between copies that are already hits.
 *
 * Applies to a query naming a single qualified path. With several paths, or
 * a bare filename, nothing says which file an unkeyed row would describe.
 */
export function correctionRule(
  files: ReturnType<typeof fileQuery>,
  context: ReturnType<typeof fileContext>,
  hits: { m: Memory; rank: number; nested: boolean }[],
): CorrectionRule | undefined {
  const named = [...files.paths.values()].flatMap((paths) => [...paths]);
  if (named.length !== 1) return;
  const [path, token] = named[0]!;
  if (!path.includes("/")) return;
  const anchors = new Set<Memory>();
  for (const { m, rank, nested } of hits)
    if (rank >= 2 && !nested) anchors.add(m);
  if (!anchors.size) return;
  // The query's own spelling keeps the word boundaries of a camelCase name.
  const concepts = independentConcepts(context.concepts, token);
  if (new Set(concepts.values()).size < 2) return;
  const base = path.slice(path.lastIndexOf("/") + 1);
  const own = new Set([path, base, base.replace(/\.[^.]*$/, "")]);
  const cache = new Map<Memory, ReturnType<typeof splitNames>>();
  const split = (m: Memory) => {
    let parts = cache.get(m);
    if (!parts) {
      parts = splitNames(m.content, own);
      cache.set(m, parts);
    }
    return parts;
  };
  return {
    anchors,
    supported(m) {
      if (m.files?.length) return false;
      let first: Set<string> | undefined;
      for (const word of words(split(m).prose)) {
        const concept = concepts.get(word);
        if (!concept) continue;
        if (first && first !== concept) return true;
        first = concept;
      }
      return false;
    },
    compatible(original, correction) {
      const { names } = split(correction);
      if (!names.size) return true;
      const known = split(original).names;
      return [...names].every((name) => known.has(name));
    },
  };
}
