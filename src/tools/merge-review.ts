// The memory_merge_review tool, extracted from index.ts.
// Closure access arrives through ToolDeps.
import type { ToolRegister } from "./deps.ts";
import { memoryRoot } from "../core/config/paths.ts";
import { record } from "../telemetry/record.ts";
import { withStoreBatch } from "../store/lock.ts";
import { loadAll, toMemory } from "../store/files/load.ts";
import { stampRow } from "../store/files/snapshots.ts";
import { formatLine } from "../core/logfmt/format.ts";
import {
  absorbAliases,
  consolidationStepKey,
  sameConsolidationScope,
} from "../consolidate/propose.ts";
import { clearSuperseded, markSuperseded } from "../store/files/supersede.ts";
import { normalizeFiles } from "../store/model/memory.ts";
import { isVisibleTo, readerFromSid } from "../store/model/visibility.ts";
import { isActive, isInjectable } from "../store/model/predicates.ts";
import { MergeReviewArgs, validated } from "./schema.ts";

export const register: ToolRegister = (editor, deps) => {
  const { toolIds, bindSessionIdentity } = deps;
  editor.add(
    validated(MergeReviewArgs, {
      name: "memory_merge_review",
      description:
        "Resolve an open merge/review gate non-destructively: mark the loser as superseded_by the survivor, and clear any supersession the survivor itself carries so the canonical row stays recallable. Both rows stay active data (the loser is recoverable via memory_undo); nothing is deleted. A session may merge exactly the rows it may read: global rows are mergeable from anywhere, but a row belonging to another repository is refused in either seat. Refuses before writing when the reason or the survivor id is missing, either id names a missing or blocklisted row, the loser is already superseded or is the survivor itself, either seat names a foreign repository's row, or the survivor's supersession was written by a row other than this review's loser (a later update's marker is never erased). A consolidation command also refuses before writing if its expected digest is missing or no longer matches the store. Later lock or I/O failures can leave partial changes; the reply names the completed retirement and failure.",
      async execute(args, context): Promise<{ content: string }> {
        const { sid } = toolIds(context);
        // Identity before authorization: the entry binding is only
        // provisional on the INSTANCE's directory. On a serve host the session
        // row is the sole truth, and a tool call can be the first thing this
        // instance sees for a session — resolve it like the write tools do
        // before the Reader below partitions the seats.
        await bindSessionIdentity(sid);
        if (deps.awaitingStandIn(sid))
          return deps.refuseOwnerlessWrite(sid, "merge_review");
        if (!args.loser || !args.survivor || !args.reason) {
          return {
            content:
              "merge_review blocked: loser, survivor, and reason are all required (fail-closed).",
          };
        }
        if (args.expected !== undefined && !args.consolidate) {
          return {
            content:
              "Consolidation blocked: use the full command printed by memory_consolidate.",
          };
        }
        if (args.loser === args.survivor) {
          // (Same-row input would mark and then revive the same row: a
          // silent no-op that reports full success.)
          return {
            content:
              "merge_review blocked: loser and survivor are the same row — nothing to resolve. No evidence written.",
          };
        }
        // A row id is a pointer, not authority: resolving and
        // authorizing BOTH seats happens against the caller's Reader —
        // captured at entry, never re-read after an await — and the
        // whole resolve/check/mutate runs under the same update-order lock
        // memory_update serializes on, so the authorization is
        // revalidated under the mutation lock instead of against a snapshot
        // a concurrent update could have replaced. Acquisition order is
        // always update-order then store-file locks, never the reverse, so
        // this cannot deadlock against a plain writer; on timeout it fails
        // closed with nothing written.
        const reader = readerFromSid(sid);
        // A batch may publish the loser then refuse a later file. The sink
        // records that publish before the overall promise settles.
        const mergeDurable: string[] = [];
        let consolidationStarted = false;
        try {
          return await withStoreBatch(
            memoryRoot(),
            "update-order",
            async () => {
              const all = await loadAll();
              const survivorRow = all.find((m) => m.ts === args.survivor);
              // Probed: marking with a survivor id that names no row retired
              // the loser toward a pointer to nothing (the scope ended with
              // zero active rows) while the response declared it canonical.
              // Validate BEFORE touching the loser — a resolution must never
              // retire real data for a phantom.
              if (!survivorRow) {
                return {
                  content: `merge_review blocked: survivor ${args.survivor} does not exist in the store — nothing to resolve. No evidence written.`,
                };
              }
              const loserRow = all.find((m) => m.ts === args.loser);
              // loadAll omits blocklisted rows. An unresolved id therefore
              // proves neither existence nor ownership; raw mutation helpers
              // must not use it to bypass this read boundary.
              if (!loserRow) {
                return {
                  content:
                    "merge_review blocked: loser is missing or unavailable — nothing to resolve. No evidence written.",
                };
              }
              // Visibility is the authorization contract: a session
              // may merge exactly the rows it may read. Global and legacy
              // unstamped rows are visible everywhere and therefore
              // mergeable from anywhere — stated here, not granted
              // implicitly by store-wide reach. A foreign row in EITHER
              // seat — including an attempt to revive another repository's
              // superseded survivor — is refused before any mutation.
              if (!isVisibleTo(loserRow, reader)) {
                return {
                  content:
                    "merge_review blocked: the loser belongs to another repository — this session may not retire it. Nothing was done. No evidence written.",
                };
              }
              if (!isVisibleTo(survivorRow, reader)) {
                return {
                  content:
                    "merge_review blocked: the survivor belongs to another repository — this session may not promote or revive it. Nothing was done. No evidence written.",
                };
              }
              // Provenance guard: a survivor carrying a supersession
              // written by anything OTHER than this review — its marker points
              // at a later row (a memory_update that retired the survivor
              // after the review was filed), and the marker's reason is not
              // this review's reason — must not be revived. Clearing that
              // marker would erase the later supersession and leave the
              // retired survivor active next to its live replacement. Refuse
              // BEFORE touching the loser: a half-applied merge is exactly the
              // state this guard exists to prevent.
              const later = survivorRow.superseded_by;
              if (
                later &&
                later !== args.loser &&
                survivorRow.reason !== args.reason
              ) {
                const laterRow = all.find((m) => m.ts === later);
                return {
                  content:
                    `merge_review blocked: survivor ${args.survivor} was superseded by ${later}` +
                    (laterRow && isActive(laterRow)
                      ? ` — ${later} is the current live row`
                      : "") +
                    ` after this review was written; reviving the survivor would erase that supersession. Nothing was done. No evidence written.`,
                };
              }
              if (args.consolidate) {
                if (
                  !isInjectable(loserRow) ||
                  !isInjectable(survivorRow) ||
                  loserRow.status === "open" ||
                  survivorRow.status === "open" ||
                  !sameConsolidationScope(loserRow, survivorRow) ||
                  all.filter(
                    (m) => m.ts === args.loser || m.ts === args.survivor,
                  ).length !== 2
                ) {
                  return {
                    content:
                      "Consolidation blocked: the proposal requires two distinct, available settled rows of the same type, scope and repository. Run memory_consolidate again.",
                  };
                }
                // Publish the aliases first. If retirement fails, the loser
                // remains searchable and reapplying the union is idempotent.
                let stale = false;
                const present = await stampRow(
                  survivorRow.file,
                  survivorRow.ts,
                  (fields) => {
                    const current = toMemory(
                      fields,
                      survivorRow.file,
                      survivorRow.index,
                    );
                    if (
                      !current ||
                      !isInjectable(current) ||
                      current.status === "open" ||
                      !sameConsolidationScope(current, loserRow)
                    ) {
                      throw new Error("survivor changed since the proposal");
                    }
                    const merged = absorbAliases(current, loserRow);
                    if (
                      consolidationStepKey(merged, loserRow) !== args.expected
                    ) {
                      stale = true;
                      return null;
                    }
                    consolidationStarted = true;
                    const kw = merged.kw?.join(",");
                    const tags = merged.tags!.join(",");
                    // The merged row keeps up to MAX_FILES file keys, survivor-first.
                    // A retained key from the retired row still surfaces the memory.
                    const files = normalizeFiles([
                      ...(current.files ?? []),
                      ...(loserRow.files ?? []),
                    ])?.join(",");
                    if (
                      fields.kw === kw &&
                      fields.tags === tags &&
                      fields.files === files
                    )
                      return null;
                    return formatLine({ ...fields, kw, tags, files });
                  },
                );
                if (stale) {
                  return {
                    content:
                      "Consolidation blocked: this command no longer matches the preview or is missing its expected value. Run memory_consolidate again and review the new read estimate before applying it.",
                  };
                }
                if (present === null)
                  throw new Error("survivor no longer exists");
              }
              const ok = await markSuperseded(
                args.loser,
                {
                  superseded_by: args.survivor,
                  reason: args.reason,
                  symbol: args.loser,
                  from: args.loser,
                  to: args.survivor,
                },
                mergeDurable,
              );
              if (!ok) {
                if (args.consolidate)
                  return {
                    content:
                      "Consolidation incomplete: the survivor has its aliases, but the loser was unavailable for retirement. Run memory_consolidate again.",
                  };
                return {
                  content:
                    "merge_review: loser not found or already superseded — nothing to resolve. No evidence written.",
                };
              }
              // The survivor may itself have been superseded earlier (e.g. by
              // a row this very call just made the loser). Declaring it
              // canonical has to make it recallable, so clear its own marker —
              // but only the marker this review owns: the guard above
              // already refused anything else, and this re-check runs under the
              // file lock against the line as it is at mutation time.
              const revived =
                !args.consolidate &&
                (await clearSuperseded(args.survivor, {
                  supersededBy: args.loser,
                  reason: args.reason,
                }));
              // The response has always claimed "Evidence recorded" — now it
              // is true, and it names the session the merge ran FOR (
              // residue on this line). The host tool_result hook covers
              // grep/read/edit/shell only, so a merge used to leave zero
              // trace: which reviewer decision, on which reason, reviving
              // what — unauditable.
              await record(
                "merge_resolved",
                {
                  loser: args.loser,
                  survivor: args.survivor,
                  revived,
                  reason: args.reason,
                },
                true,
                sid,
              );
              return {
                content:
                  `Resolved merge: ${args.survivor} is canonical; ${args.loser} superseded (recoverable via memory_undo). ` +
                  (revived
                    ? `Survivor's own supersession cleared, it is active again. `
                    : "") +
                  `Evidence recorded for reason='${args.reason}'.`,
              };
            },
            {
              onTimeout: "fail",
              onEvent: (event, waitedMs) => {
                void record("store_lock", {
                  event,
                  waited_ms: waitedMs,
                  op: "merge",
                });
              },
            },
          );
        } catch (err) {
          // Before mutation this is the fail-closed lock contract: nothing
          // written. Once a file published, the loser IS retired —
          // the honest report names the completed mutation and the failed
          // follow-up (evidence/revive), not a blanket "nothing was done".
          const why = err instanceof Error ? err.message : String(err);
          if (mergeDurable.length === 0) {
            if (consolidationStarted)
              return {
                content: `Consolidation incomplete: no retirement confirmed. The survivor may already have the aliases. Retry after checking the store. ${why}`,
              };
            return {
              content: `merge_review blocked: ${why} — nothing was done. Retry.`,
            };
          }
          return {
            content:
              `merge_review PARTIAL: ${args.loser} IS retired on disk (superseded_by ${args.survivor}; ` +
              `recoverable via memory_undo) but the remaining operation failed: ${why}. ` +
              `The evidence line may be missing; re-running reports the loser already superseded.`,
          };
        }
      },
    }),
  );
};
