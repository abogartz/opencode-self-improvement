// propose — split from src/consolidate.ts. Declaration bodies are unchanged.
// Consolidation proposals: episodic rows → one canonical row, proposed and
// measured, never silently applied.
//
// The write-gate already collapses byte-identical restatements and flags >0.9
// jaccard overlaps *at write time*. What it cannot do is notice the slow drift
// that only a store develops later: three settled rows in one scope, written
// weeks apart, saying nearly the same thing in slightly different words. Every
// one of them rides the budget, and each is reachable by a different fragment
// of vocabulary.
//
// The literature is blunt that this step is where memory systems break (arXiv
// 2603.07670: "rarely automatic… fragile and hard to validate"), and NOOA's
// published numbers are the reason this file refuses to be clever: their
// reflection records were 22% of rows but ~1% of reads, and abstracting hurt
// pinpoint lookup. So the rules here are:
//
//   1. DETERMINISTIC MERGE. The canonical row is the survivor's prose, verbatim,
//      plus the aliases and distinctive vocabulary of the rows it absorbs. No
//      model rewrites anything — a rewrite cannot be diffed, audited, or proven
//      to preserve meaning, and this plugin ships no model.
//   2. PROVEN READS, per cluster. Every read the cluster has actually served is
//      taken from the use ledger and replayed against the merged store. A merge
//      is proposed only when the merged row catches at least as many of those
//      reads as the best single member did. "Looks redundant" is not a reason.
//   3. PROPOSALS, not writes. Nothing here mutates the store. A human resolves a
//      proposal through memory_merge_review (supersede-not-delete, recoverable).
//   4. The most recently used member is never a loser (the rule, inherited).
import { createHash } from "node:crypto";
import {
  MAX_KEYWORDS,
  type Memory,
  normalizeKeywords,
} from "../store/model/memory.ts";
import type { UseSignal } from "../telemetry/ledger.ts";
import { cmpTs } from "../core/cmp-ts.ts";
import { formatMemory } from "../inject/format.ts";
import { scoreMemories, words } from "../recall/score.ts";
import {
  classifyPair,
  droppedChunks,
  MIN_CONTENT,
  POLARITY_WORDS,
} from "../recall/dedupe.ts";

/** Default jaccard floor for "these two rows are the same statement". */
export const DEFAULT_JACCARD = 0.55;
const MERGE_LIMIT = 6;

/** Aliases are useful up to a point; a merged row that hoards 60 words is noise. */
export const MAX_MERGED_KW = MAX_KEYWORDS;

/** Copying aliases must preserve the original rows' visibility. */
export function sameConsolidationScope(a: Memory, b: Memory): boolean {
  return (
    a.type === b.type &&
    a.scope === b.scope &&
    (a.repo ?? "global") === (b.repo ?? "global") &&
    a.repoPath === b.repoPath
  );
}

export interface ReadSet {
  /** The terms a real read used, exactly as the ledger recorded them. */
  terms: string[];
  /** Row ids that read credited. */
  rows: string[];
}

export interface ClusterOptions {
  jaccard?: number;
  /** Smallest cluster worth proposing (2 = a pair). */
  minMembers?: number;
  /** Ceiling on cluster size: 6 rows merged is a rewrite, not a merge. */
  maxMembers?: number;
}

function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_.]+/)
    .filter(Boolean);
}

function jaccard(a: Set<string>, b: Set<string>): number {
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

/**
 * The read-side guard family (src/recall/dedupe.ts) applied to this pass's
 * own tokens: the metric stays the content-only tokenizer, the guards decide
 * which edges it may speak on. One predicate family, two consumers.
 */
function hasPolarity(toks: Set<string>): boolean {
  for (const t of toks) if (POLARITY_WORDS.has(t)) return true;
  return false;
}

function eqChunks(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Same prose, different numbers: the short-chunk multisets agree except for
 * the digit-bearing ones ("redis db 3" vs "redis db 4") — the fact change
 * the read-side guard exists for. The read path compares the FULL multiset
 * because words() is blind to every chunk of two characters or fewer; this
 * pass's tokenizer keeps them, so a full comparison would read stopword
 * drift as a fact change and split clusters whose prose genuinely differs —
 * measured on the near-duplicate rows that motivate this pass, whose chunk
 * multisets differ on stopword count alone (docs/adr/0012). The guard
 * speaks only where this metric cannot: identical prose chunks, different
 * numeric facts.
 */
function sameProseDifferentFact(a: Memory, b: Memory): boolean {
  const da = droppedChunks(a.content);
  const db = droppedChunks(b.content);
  const sameProse = eqChunks(
    da.filter((c) => !/[0-9]/.test(c)),
    db.filter((c) => !/[0-9]/.test(c)),
  );
  const diffFacts = !eqChunks(
    da.filter((c) => /[0-9]/.test(c)),
    db.filter((c) => /[0-9]/.test(c)),
  );
  return sameProse && diffFacts;
}

/**
 * Candidate clusters of settled, same-scope, same-type rows that say the same
 * thing. Grouping is transitive on the jaccard edge (union-find), so a chain of
 * "almost the same" rows becomes one cluster instead of N/2 arbitrary pairs.
 *
 * The jaccard edge is guarded before it can union (docs/adr/0012): rows
 * under MIN_CONTENT content tokens, pairs whose negation polarity differs,
 * pairs whose prose chunks match but whose numeric facts differ, and
 * additive pairs — one side's tokens wholly contained in the other's, the
 * false positive ADR 0002 records — never share a candidate cluster.
 *
 * Open rows are excluded on purpose: an open thread is a live plan, not episodic
 * material to compress, and collapsing it would destroy the frontier the panel
 * is showing the user.
 */
export function clustersFor(
  rows: Memory[],
  opts: ClusterOptions = {},
): Memory[][] {
  return scanClusters(rows, opts).clusters;
}

interface OversizedGroup {
  scope: string;
  type: string;
  size: number;
  limit: number;
}

function scanClusters(rows: Memory[], opts: ClusterOptions) {
  const min = opts.jaccard ?? DEFAULT_JACCARD;
  const minMembers = opts.minMembers ?? 2;
  const maxMembers = opts.maxMembers ?? MERGE_LIMIT;
  const pool = rows
    .filter((m) => !m.superseded_by && m.status !== "open" && m.content.trim())
    .sort((a, b) => cmpTs(a.ts, b.ts))
    .map((row) => ({ row, tokens: new Set(tokens(row.content)) }));
  type Member = (typeof pool)[number];

  const parent = pool.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!;
      i = parent[i]!;
    }
    return i;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const pairAllowed = (a: Member, b: Member): boolean =>
    sameConsolidationScope(a.row, b.row) &&
    a.tokens.size >= MIN_CONTENT &&
    b.tokens.size >= MIN_CONTENT &&
    hasPolarity(a.tokens) === hasPolarity(b.tokens) &&
    !sameProseDifferentFact(a.row, b.row) &&
    classifyPair(a.tokens, b.tokens) !== "addition";

  for (let i = 0; i < pool.length; i++) {
    const a = pool[i]!;
    for (let j = i + 1; j < pool.length; j++) {
      const b = pool[j]!;
      if (pairAllowed(a, b) && jaccard(a.tokens, b.tokens) >= min) union(i, j);
    }
  }

  const groups = new Map<number, Member[]>();
  pool.forEach((member, i) => {
    const root = find(i);
    const members = groups.get(root) ?? [];
    members.push(member);
    groups.set(root, members);
  });
  const clusters: Memory[][] = [];
  const oversized: OversizedGroup[] = [];
  // Insertion order follows the earliest member in the sorted pool.
  groupsLoop: for (const group of groups.values()) {
    if (group.length < minMembers) continue;
    // A third row can connect two rows whose direct edge was vetoed.
    // Check both kinds of groups without copying large slices.
    for (const [i, member] of group.entries()) {
      for (let j = i + 1; j < group.length; j++) {
        if (!pairAllowed(member, group[j]!)) continue groupsLoop;
      }
    }
    if (group.length > maxMembers) {
      const { type, scope } = group[0]!.row;
      oversized.push({ type, scope, size: group.length, limit: maxMembers });
    } else {
      clusters.push(group.map((member) => member.row));
    }
  }
  return { clusters, oversized };
}

/**
 * The canonical row of a cluster: the most recently used member, falling back to
 * the newest row when the ledger knows nothing. Recency in the boost is not
 * recency in the ledger — a row that retrieval has actually been landing on is
 * the one worth keeping, and this is rule applied to merges.
 */
export function survivorFor(
  cluster: Memory[],
  use?: Map<string, UseSignal>,
): Memory {
  return [...cluster].sort((a, b) => {
    const la = use?.get(a.ts)?.last ?? "";
    const lb = use?.get(b.ts)?.last ?? "";
    if (la !== lb) return la < lb ? 1 : -1;
    return cmpTs(b.ts, a.ts);
  })[0]!;
}

export interface MergePlan {
  id: string;
  scope: string;
  type: string;
  /** Weakest pairwise jaccard inside the cluster. */
  score: number;
  survivor: Memory;
  losers: Memory[];
  /** What the canonical row would look like. */
  merged: Memory;
  /** Reads the cluster served, taken from the ledger. */
  reads: ReadSet[];
  readsBefore: number;
  readsAfter: number;
  bestMemberBefore: number;
  bytesBefore: number;
  bytesAfter: number;
  accepted: boolean;
  reasons: string[];
}

/** One printed resolution step. Replay and persistence use the same keyword budget. */
export function absorbAliases(survivor: Memory, loser: Memory): Memory {
  const have = new Set(
    words(`${survivor.content} ${(survivor.kw ?? []).join(" ")}`),
  );
  return {
    ...survivor,
    kw: normalizeKeywords([
      ...(survivor.kw ?? []),
      ...(loser.kw ?? []),
      ...words(loser.content).filter((word) => !have.has(word)),
    ]),
    // The surviving prose keeps its own provenance.
    tags: [...new Set([...(survivor.tags ?? []), "consolidated"])],
  };
}

/** Bind one resolve command to the retrieval state that its step would publish. */
export function consolidationStepKey(merged: Memory, loser: Memory): string {
  const seats = [merged, loser].map((m) => [
    m.ts,
    m.repo ?? "global",
    m.repoPath,
    m.type,
    m.scope,
    m.content,
    m.kw ?? [],
  ]);
  return createHash("sha256").update(JSON.stringify(seats)).digest("hex");
}

/**
 * Replay the cluster's real reads against a store where the cluster has been
 * replaced by the merged row. `rows` is the whole active store; the function
 * returns how many of those reads still land on the cluster.
 */
// Cluster bookkeeping uses OBJECT identity, not `ts`. The ledger keys on ts
// (correctly — it is the row id in the store), but nothing here may assume two
// rows cannot share one timestamp: the eval store does exactly that, and a
// ts-keyed filter would silently absorb an entire cluster into its survivor.
function replayReads(
  rows: Memory[],
  cluster: Memory[],
  replacement: Memory | null,
  reads: ReadSet[],
): number {
  const inCluster = new Set(cluster);
  const store = replacement
    ? [...rows.filter((m) => !inCluster.has(m)), replacement]
    : rows;
  let hits = 0;
  for (const r of reads) {
    const query = r.terms.join(" ");
    if (!query.trim()) continue;
    const top = scoreMemories(query, store, 3);
    const landed = top.some((m) =>
      replacement ? m === replacement : inCluster.has(m),
    );
    if (landed) hits++;
  }
  return hits;
}

/** Reads the ledger says this cluster served (any member credited). */
export function readsFor(cluster: Memory[], allReads: ReadSet[]): ReadSet[] {
  const ids = new Set(cluster.map((m) => m.ts));
  return allReads.filter(
    (r) => r.rows.some((id) => ids.has(id)) && r.terms.length > 0,
  );
}

/**
 * One cluster → one measured proposal. `rows` is the full active store; `use`
 * and `reads` come from the use ledger. A cluster with no recorded reads is
 * reported as unmeasurable rather than merged on vibes.
 */
export function proposeCluster(
  rows: Memory[],
  cluster: Memory[],
  use: Map<string, UseSignal>,
  allReads: ReadSet[],
): MergePlan {
  const survivor = survivorFor(cluster, use);
  const losers = cluster.filter((m) => m !== survivor);
  const merged = losers.reduce(absorbAliases, survivor);
  const reads = readsFor(cluster, allReads);
  // The cluster's weakest pairwise jaccard: how close the least-similar
  // members are. The report carries it; the floor already decided the
  // cluster exists.
  const clusterToks = cluster.map((m) => new Set(tokens(m.content)));
  let score = 1;
  for (let i = 0; i < clusterToks.length; i++)
    for (let j = i + 1; j < clusterToks.length; j++)
      score = Math.min(score, jaccard(clusterToks[i]!, clusterToks[j]!));

  // The bar the ticket sets: the merged row must catch at least as many of the
  // cluster's own reads as the BEST single member did on its own.
  const members = cluster.map((m) => replayReads(rows, cluster, m, reads));
  const bestMemberBefore = members.length ? Math.max(...members) : 0;
  const readsBefore = replayReads(rows, cluster, null, reads);
  const readsAfter = replayReads(rows, cluster, merged, reads);

  const bytesBefore = cluster.reduce((n, m) => n + formatMemory(m).length, 0);
  const bytesAfter = formatMemory(merged).length;

  const reasons: string[] = [];
  if (!reads.length)
    reasons.push(
      "unmeasured: the ledger has no read for any member of this cluster",
    );
  else if (readsAfter < bestMemberBefore)
    reasons.push(
      `reads would drop: merged row catches ${readsAfter} of ${reads.length}, the best member alone caught ${bestMemberBefore}`,
    );
  if (bytesAfter > bytesBefore)
    reasons.push("merged row is larger than the rows it absorbs");

  return {
    id: `cl-${cluster
      .map((m) => m.ts)
      .sort()[0]!
      .replace(/[^0-9]/g, "")
      .slice(-9)}`,
    scope: survivor.scope,
    type: survivor.type,
    score,
    survivor,
    losers,
    merged,
    reads,
    readsBefore,
    readsAfter,
    bestMemberBefore,
    bytesBefore,
    bytesAfter,
    accepted: reasons.length === 0,
    reasons,
  };
}

export interface ProposalReport {
  /** Accepted plans only — the ones carrying resolve commands. */
  plans: MergePlan[];
  /**
   * Clustered rows the ledger has never read: listed, never proposed.
   * Visibility without mergeability is the bound.
   */
  unmeasured: MergePlan[];
  /** Summaries only. These groups never enter read replay. */
  oversized: OversizedGroup[];
  /** Every in-limit cluster, accepted or not. */
  clusters: number;
  rowsBefore: number;
  rowsAfter: number;
  injectedBefore: number;
  injectedAfter: number;
}

/**
 * The pass: cluster, measure, keep only proposals that prove the reads survive.
 * Clusters the ledger has never read come back as `unmeasured` — visible in
 * the report, never proposed. Dry by construction — the caller decides
 * whether anything is applied.
 */
export function proposeConsolidations(
  rows: Memory[],
  use: Map<string, UseSignal>,
  reads: ReadSet[],
  opts: ClusterOptions = {},
): ProposalReport {
  // A diagnostic clustersFor scan may raise the cutoff, a proposal cannot.
  const { clusters, oversized } = scanClusters(rows, {
    ...opts,
    maxMembers:
      opts.maxMembers !== undefined && opts.maxMembers < MERGE_LIMIT
        ? opts.maxMembers
        : MERGE_LIMIT,
  });
  const plans = clusters.map((c) => proposeCluster(rows, c, use, reads));
  const accepted = plans.filter((p) => p.accepted);
  const unmeasured = plans.filter((p) => !p.accepted && p.reads.length === 0);
  const absorbed = new Set<Memory>(accepted.flatMap((p) => p.losers));
  const injected = (list: Memory[]) =>
    list.reduce((n, m) => n + formatMemory(m).length, 0);
  return {
    plans: accepted,
    oversized,
    unmeasured,
    clusters: clusters.length,
    rowsBefore: rows.length,
    rowsAfter: rows.length - absorbed.size,
    injectedBefore: injected(rows),
    // Absorbed rows leave the budget; canonical rows keep theirs (kw never renders).
    injectedAfter: injected(rows.filter((m) => !absorbed.has(m))),
  };
}
