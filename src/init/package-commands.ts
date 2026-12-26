import { parseLine } from "../core/logfmt/format.ts";
import { readLines } from "../core/logfmt/read.ts";
import type { GateContext } from "../gate/gate.ts";
import { loadScope } from "../store/files/load.ts";
import { contentHash, evidenceFileFor } from "../telemetry/record.ts";
import { packageRunners, type ScriptRecord } from "./detect.ts";
import { auditDays } from "./stamp.ts";

// A user or import can supply the same tags. Require the trusted write
// receipt as well as the exact script command before retiring a row.
async function trustedWrites(day: string) {
  const writes = new Map<string, string>();
  const file = evidenceFileFor(day);
  if (!file) return writes;
  for (const line of await readLines(file).catch(() => [])) {
    if (!line.includes("write_promoted")) continue;
    const e = parseLine(line);
    if (
      e?.ev === "write_promoted" &&
      e.trusted === "true" &&
      typeof e.mem === "string" &&
      typeof e.ch === "string"
    )
      writes.set(e.mem, e.ch);
  }
  return writes;
}

export async function previousCommands(
  scripts: ScriptRecord[],
  scope: string,
  ctx: GateContext,
) {
  const previous = new Map<ScriptRecord, string[]>();
  if (!ctx.writeAt?.ok || !ctx.reader) return previous;
  const owner = ctx.writeAt.scope?.key ?? "global";
  const alternatives = new Map<string, ScriptRecord>();
  for (const script of scripts) {
    if (script.source !== "package.json") continue;
    for (const runner of packageRunners) {
      const cmd = `${runner} run ${script.key}`;
      if (cmd !== script.cmd) {
        alternatives.set(
          `${scope} ${script.key} command: run "${cmd}" from the repo root (package.json).`,
          script,
        );
      }
    }
  }
  if (!alternatives.size) return previous;
  const receipts = new Map<string, Map<string, string>>();
  for (const row of await loadScope(scope, ctx.reader)) {
    const script = alternatives.get(row.content);
    if (
      !script ||
      row.superseded_by ||
      row.type !== "pattern" ||
      row.repo !== owner ||
      !row.tags?.includes("init") ||
      !row.tags.includes("package.json")
    )
      continue;
    for (const day of auditDays(row.ts)) {
      if (!receipts.has(day)) receipts.set(day, await trustedWrites(day));
      if (receipts.get(day)?.get(row.ts) === contentHash(row.content)) {
        previous.set(script, [...(previous.get(script) ?? []), row.ts]);
        break;
      }
    }
  }
  return previous;
}
