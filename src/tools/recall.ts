// memory_recall receives its setup dependencies through ToolDeps.
import { firstFrontierTap, markFrontierTap } from "../capture/triggers.ts";
import { formatMemory } from "../inject/format.ts";
import { ambiguousLine } from "../recall/ambiguous.ts";
import { isDisputedSpec } from "../recall/conflicts.ts";
import { type CorrectionRule, correctionRule } from "../recall/corrections.ts";
import { dedupeThreshold, dedupeWindowGrouped } from "../recall/dedupe.ts";
import {
  copyPriorities,
  fileMatch,
  fileQuery,
  matchOrder,
  mentionsQualifiedPath,
  preferExactNames,
} from "../recall/file-match.ts";
import {
  admitsRow,
  exactAliasMatches,
  gateEnabled,
  queryConcepts,
  recallHaystack,
} from "../recall/gate.ts";
import { fileContext, proseQuery, QUERY_STOPWORDS } from "../recall/score.ts";
import { modelFacingRows } from "../recall/select.ts";
import { isVerifiedRender, VERIFIED_CAVEAT_BODY } from "../recall/verify.ts";
import { loadAll } from "../store/files/load.ts";
import type { Memory } from "../store/model/memory.ts";
import { readerFromSid } from "../store/model/visibility.ts";
import { record } from "../telemetry/record.ts";
import type { ToolRegister } from "./deps.ts";
import { RecallArgs, validated } from "./schema.ts";

function scoreMemory(m: Memory, q: string): number {
  // Prose uses the injection scorer's indexed fields; file keys use the
  // normalized file match below.
  const hay = recallHaystack(m);
  let score = 0;
  for (const w of q.toLowerCase().split(/\s+/).filter(Boolean)) {
    if (hay.includes(w)) score++;
    if (m.scope.toLowerCase() === w) score += 2;
    if (m.type.toLowerCase() === w) score += 2;
  }
  return score;
}

export const register: ToolRegister = (editor, deps) => {
  const { toolIds, noteHits, contradictionSurface } = deps;
  editor.add(
    validated(RecallArgs, {
      name: "memory_recall",
      description:
        "Look up durable project knowledge — build/test/lint commands, decisions, patterns, preferences, blockers — BEFORE searching the repo or reading files. Use for 'how do I run X', conventions, and past decisions. By scope, type, or free-text query; with no filters it returns the most recent memories. Returns at most 5 rows by default, best match first — pass `limit` when you genuinely need a wider sweep.",
      async execute(args, context): Promise<{ content: string }> {
        const { sid, call } = toolIds(context);
        const reader = readerFromSid(sid);
        // The recall path renders rows itself (formatMemory below), bypassing
        // selectRelevant — so it must run the shared model-facing selection
        // here too (filter + contradiction surface + verified tier), or a
        // withheld or contradicted row surfaces plain on this channel exactly
        // as it did in run7.
        const repoDir = reader.kind === "repo" ? reader.scope.path : undefined;
        const sel = modelFacingRows(await loadAll(), reader, {
          repoDir,
          conflictCheck: contradictionSurface,
        });
        let results = sel.rows;
        if (!results.length) return { content: "No memories found" };
        const total = results.length;
        if (args.scope)
          results = results.filter((m) => m.scope.includes(args.scope!));
        if (args.type) results = results.filter((m) => m.type === args.type);
        let filePriority: ReadonlyMap<Memory, number> | undefined;
        let corrections: CorrectionRule | undefined;
        if (args.query) {
          const gate = gateEnabled();
          const files = fileQuery(args.query, results);
          const references = new Set<string>();
          const allowFile = !gate || !QUERY_STOPWORDS.has(files.whole);
          const concepts = gate ? queryConcepts(args.query) : [];
          const rankingQuery = gate ? proseQuery(args.query) : args.query;
          const aliases = exactAliasMatches(args.query, concepts, results);
          const hits = results
            .map((m) => {
              const hit = fileMatch(
                files,
                allowFile ? m.files : undefined,
                references,
              );
              const { rank, names, exactName, absolute } = hit;
              return {
                m,
                rank,
                names,
                exactName,
                absolute,
                nested: hit.nested,
                score: Math.max(
                  scoreMemory(m, rankingQuery),
                  aliases.has(m) ? 1 : 0,
                  rank ? 1 : 0,
                ),
              };
            })
            .filter((x) => {
              // All visible file keys have now contributed their references.
              // Give an unkeyed path mention one term of credit even when
              // quotes or a checkout root prevent a literal query match.
              if (
                !x.score &&
                !x.m.files?.length &&
                mentionsQualifiedPath(references, x.m.content)
              )
                x.score = 1;
              return (
                x.score > 0 &&
                (!gate ||
                  aliases.has(x.m) ||
                  x.rank > 0 ||
                  admitsRow(x.m, concepts))
              );
            });
          hits.sort(matchOrder(files, hits));
          const queryContext = fileContext(args.query);
          if (allowFile) preferExactNames(hits, queryContext.long);
          filePriority = copyPriorities(references, hits);
          corrections = correctionRule(files, queryContext, hits);
          results = hits.map((x) => x.m);
        }
        // the default window was 20. A live audit joined 1,090 recall
        // events to their session transcripts: rank-1 rows go on to be
        // referenced at 3.4x the rate of a random store row, ranks 11-20 at
        // 1.16x — noise. Returning 17.7 rows per call meant most of the window
        // was paid for in context and never read. 5 is the last rank where a
        // useful row survives the cut; a caller that wants more still asks.
        // Only positive integers override the default. Flooring a fraction
        // below one to zero would make slice(-limit) return every matching row.
        const limit =
          args.limit && Number.isInteger(args.limit) && args.limit > 0
            ? args.limit
            : 5;
        // dedup lane (RESULTS §17): default on at 0.8 — near-duplicate
        // copies are skipped so the window fills with distinct rows instead of
        // repeats of the top hit. OPENCODE_MEMORY_DEDUP=0 restores the plain
        // slice. A clash where one row is wholly contained in the other names a
        // second thing rather than a corrected one, so both are kept and an
        // AMBIGUOUS line says so; OPENCODE_MEMORY_AMBIGUOUS=0 collapses those too.
        const dedupeAt = dedupeThreshold();
        const grouped = args.query
          ? dedupeWindowGrouped(
              results,
              limit,
              dedupeAt,
              undefined,
              filePriority,
              corrections,
            )
          : { rows: results.slice(-limit), groups: [] };
        const limited = grouped.rows;
        if (!limited.length) return { content: "No matching memories" };
        const openIn = limited.filter((m) => m.status === "open").length;
        if (openIn > 0) {
          markFrontierTap(sid, call);
          await record(
            "frontier_tapped",
            {
              n_open: openIn,
              in_results: limited.length,
              turn: firstFrontierTap(sid)?.turn,
            },
            true,
            sid,
          );
        }
        if (args.query) await noteHits("recall", sid, limited, args.query);
        // Render copies come from the shared selection: verified over
        // conflict over stored. The map is keyed on the stored row objects
        // the window holds, so lookup is by identity, not position.
        const lines = limited.map((m) =>
          formatMemory(sel.verified.get(m) ?? sel.conflict.get(m) ?? m),
        );
        // A kept group is named after the rows it describes, numbered to match
        // the list above. Resolved by object identity rather than by position
        // arithmetic: the group carries the same objects the window holds.
        for (const family of grouped.groups) {
          // The footer quotes raw differences and suggests using both.
          if (family.some((m) => isDisputedSpec(m, sel.disputedRefs))) continue;
          // Resolved by object identity rather than position arithmetic: the
          // family carries the same objects the window holds.
          const at = family.map((m) => limited.indexOf(m));
          if (at.every((i) => i >= 0))
            lines.push(
              ambiguousLine(
                family,
                at.map((i) => i + 1),
              ),
            );
        }
        // The verified vouch rides the recall tail when a [code-checked] row is
        // actually in the window — the same instruction injection puts in its
        // header, so the "rely on it, do not re-derive" rule reaches the model
        // through this channel too.
        const verifiedRides = limited.some((m) =>
          isVerifiedRender(m, sel.verified),
        );
        return {
          content: `Found ${results.length} (${total} total)\n\n${lines.join("\n")}${
            verifiedRides ? `\n\n${VERIFIED_CAVEAT_BODY}` : ""
          }`,
        };
      },
    }),
  );
};
