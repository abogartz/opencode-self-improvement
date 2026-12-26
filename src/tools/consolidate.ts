// The memory_consolidate tool, extracted from index.ts. Schema, description
// and handler are byte-identical to the pre-split source; closure access arrives
// through ToolDeps.
import type { ToolRegister } from "./deps.ts";
import { proposeConsolidations } from "../consolidate/propose.ts";
import { renderProposals } from "../consolidate/render.ts";
import { captureEvidenceContext, record } from "../telemetry/record.ts";
import { readLedger, readReads } from "../telemetry/ledger.ts";
import { loadAll } from "../store/files/load.ts";
import { isInjectable } from "../store/model/predicates.ts";
import { isVisibleTo, readerFromSid } from "../store/model/visibility.ts";
import { ConsolidateArgs, validated } from "./schema.ts";

export const register: ToolRegister = (editor, deps) => {
  const { toolIds } = deps;
  editor.add(
    validated(ConsolidateArgs, {
      name: "memory_consolidate",
      description:
        "Propose consolidations of near-duplicate settled rows — read-only, nothing is written. Clusters same-scope same-type rows by jaccard under the read path's duplicate guards — rows under the content floor, pairs where exactly one side carries a negation the other lacks, pairs whose prose matches but whose numeric facts differ, and pairs where one side's tokens are wholly contained in the other's never cluster — picks the most recently used member as canonical (#42's rule: the row retrieval keeps landing on), and proposes it ONLY when replaying the cluster's own logged reads proves the merged row catches at least as many reads as the best single member did. A cluster with no recorded reads is listed as unmeasured and never merged on resemblance. Resolve a proposal with memory_merge_review; absorbed rows stay recoverable. The merge is deterministic — the canonical row is the survivor's prose plus the absorbed rows' aliases — because this plugin ships no model and a rewritten row cannot be diffed or audited.",
      async execute(args, context): Promise<{ content: string }> {
        const { sid } = toolIds(context);
        const evidenceContext = captureEvidenceContext(sid);
        const reader = readerFromSid(sid);
        const all = (await loadAll())
          .filter(isInjectable)
          .filter((m) => isVisibleTo(m, reader));
        const rows = args.scope
          ? all.filter((m) => m.scope === args.scope)
          : all;
        const ledger = await readLedger();
        const use = ledger.byRow;
        const reads = await readReads();
        const report = proposeConsolidations(rows, use, reads, {
          ...(args.jaccard !== undefined ? { jaccard: args.jaccard } : {}),
        });
        const shown = report.plans.slice(0, args.limit ?? 10);
        const out = renderProposals({ ...report, plans: shown });
        await record(
          "consolidate_propose",
          {
            clusters: shown.length,
            clusters_unmeasured: report.unmeasured.length,
            clusters_oversized: report.oversized.length,
            rows: report.rowsBefore,
            would_drop: report.rowsBefore - report.rowsAfter,
          },
          false,
          sid,
          evidenceContext,
        );
        return { content: out };
      },
    }),
  );
};
