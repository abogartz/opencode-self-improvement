import type { MemoryLifecycleHost } from "opencode-self-improvement/host";
import {
  forModel,
  mergeSampling,
  parseCaptureOptions,
} from "./capture-options.ts";
import type { PluginCtx } from "./context.ts";
import {
  observedToolResults,
  resultMeta,
  resultText,
  writePullIntoResult,
} from "./delivery.ts";
import { sessionIdentityEvent, sessionUsageEvent } from "./observations.ts";
import { parseGenerateSampling } from "opencode-self-improvement/host";
import { decodeTranscript } from "./transcript.ts";

const string = (value: unknown) =>
  typeof value === "string" ? value : undefined;

function appendSystem(event: any): ((text: string) => void) | undefined {
  const parts = event?.system;
  return typeof parts?.push === "function"
    ? (text) => {
        parts.push({ type: "text", text });
      }
    : undefined;
}

function modelRef(model: any) {
  const providerID = string(model?.providerID)?.trim();
  const id = string(model?.id)?.trim();
  return providerID && id ? { providerID, id } : undefined;
}

/** OpenCode owns payload translation, mutable delivery surfaces and subscriptions. */
export function createOpenCodeLifecycle(
  ctx: PluginCtx,
  entries = parseCaptureOptions(ctx.options),
): MemoryLifecycleHost {
  return {
    async register(handlers) {
      const controller = new AbortController();
      const hooks: Array<{ dispose?: () => Promise<void> | void }> = [];
      let cleanup: Promise<void> | undefined;
      const registration = {
        dispose(): Promise<void> {
          if (cleanup) return cleanup;
          controller.abort();
          cleanup = (async () => {
            const results = await Promise.allSettled(
              hooks.reverse().map(async (hook) => hook.dispose?.()),
            );
            for (const result of results)
              if (result.status === "rejected") handlers.error(result.reason);
          })();
          return cleanup;
        },
      };
      const keep = (hook: { dispose?: () => Promise<void> | void } | void) => {
        if (hook) hooks.push(hook);
      };
      try {
        keep(
          await ctx.tool?.hook("execute.before", (raw: any) => {
            if (controller.signal.aborted) return;
            return handlers.beforeTool({
              sessionID: string(raw?.sessionID),
              callID: string(raw?.callID ?? raw?.id),
              tool: string(raw?.tool),
            });
          }),
        );
        keep(
          await ctx.tool?.hook("execute.after", (raw: any) => {
            if (controller.signal.aborted) return;
            const result = raw?.result;
            const text = resultText(result);
            return handlers.afterTool({
              sessionID: string(raw?.sessionID),
              callID: string(raw?.callID ?? raw?.id),
              tool: string(raw?.tool),
              args: raw?.input,
              text,
              metadata: resultMeta(result),
              appendResult: (after) => writePullIntoResult(result, text, after),
            });
          }),
        );
        keep(
          await ctx.session?.hook("context", (raw: any) => {
            if (controller.signal.aborted) return;
            const append = appendSystem(raw);
            return handlers.context({
              sessionID: string(raw?.sessionID),
              model: modelRef(raw?.model),
              observedResults: observedToolResults(raw?.messages),
              appendSystem: append,
            });
          }),
        );
        keep(
          await ctx.session?.hook("prompt", (raw: any) => {
            if (controller.signal.aborted) return;
            return handlers.prompt({
              sessionID: string(raw?.sessionID),
              text: string(raw?.prompt?.text) ?? "",
            });
          }),
        );
        keep(
          await ctx.session?.hook("compaction", (raw: any) => {
            if (controller.signal.aborted) return;
            const append = appendSystem(raw);
            return handlers.compact({
              sessionID: string(raw?.sessionID),
              transcript: decodeTranscript(raw?.messages),
              appendSystem: append,
            });
          }),
        );
      } catch (error) {
        await registration.dispose();
        throw error;
      }
      // An older host may lack this optional hook. Keep the other hooks
      // alive and leave per-model captures bounded if registration fails.
      const parsed = parseGenerateSampling(ctx.options);
      const sampling = parsed.kind === "lock" ? parsed.sampling : undefined;
      if (sampling || entries.size) {
        let warnedSigned = false;
        try {
          keep(
            await ctx.session?.hook("http.request", async (raw: any) => {
              if (controller.signal.aborted) return;
              if (raw?.kind !== "generate") return;
              // Use the host ref on this request. A wire model name may be
              // an alias, and concurrent sessions can use different models.
              const vars = forModel(entries, modelRef(raw.model));
              if (!sampling && !vars) return;
              // The host hands a Fetch Request: .body is a one-shot
              // ReadableStream that cannot be mutated in place, so the
              // body is read through a clone — reading the original would
              // starve the request the host is about to send.
              if (!raw?.request?.body) return;
              const headers = new Headers(raw.request.headers);
              // Bedrock signs the serialized body before this hook runs.
              if (
                /^AWS4-(HMAC-SHA256|ECDSA-P256-SHA256)\s/i.test(
                  headers.get("authorization") ?? "",
                )
              ) {
                if (!warnedSigned) {
                  warnedSigned = true;
                  console.warn(
                    "[opencode-self-improvement] capture sampling skipped for AWS-signed requests.",
                  );
                }
                return;
              }
              let body: unknown;
              try {
                body = await raw.request.clone().json();
              } catch {
                return; // not JSON: nothing safe to merge into
              }
              if (!body || typeof body !== "object" || Array.isArray(body))
                return;
              const patched = mergeSampling(
                body as Record<string, unknown>,
                vars,
                sampling,
                headers.has("anthropic-version") ||
                  /\/messages\/?$/.test(new URL(raw.request.url).pathname),
              );
              // Replace the request wholesale: the rebuilt copy is what
              // goes on the wire, so model-config sampling loses.
              headers.delete("content-length");
              raw.request = new Request(raw.request.url, {
                method: raw.request.method,
                headers,
                signal: raw.request.signal,
                body: JSON.stringify(patched),
              });
            }),
          );
        } catch (error) {
          entries.clear();
          console.warn(
            `[opencode-self-improvement] generateOverrides/captureOptions: http.request hook registration failed, the generate sampling rewrite is off: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      if (ctx.event?.subscribe) {
        const eventApi = ctx.event;
        void (async () => {
          try {
            for await (const raw of eventApi.subscribe({
              signal: controller.signal,
            })) {
              if (controller.signal.aborted) break;
              const identity = sessionIdentityEvent(raw);
              if (identity) {
                handlers.identity(identity);
                continue;
              }
              const usage = sessionUsageEvent(raw);
              if (usage) await handlers.usage(usage);
            }
          } catch (error) {
            if (!controller.signal.aborted) handlers.error(error);
          }
        })();
      }
      return registration;
    },
  };
}
