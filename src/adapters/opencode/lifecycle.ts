import type { MemoryLifecycleHost } from "opencode-self-improvement/host";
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

const RELEVANCE_METADATA = "ocsiRelevance";
const RELEVANCE_START = "<!-- ocsi-relevance-start -->";
const RELEVANCE_END = "<!-- ocsi-relevance-end -->";

function hasRelevanceMetadata(message: any): boolean {
  return typeof message?.metadata?.[RELEVANCE_METADATA] === "string";
}

function metadataTransport(messages: any): boolean {
  return Array.isArray(messages) && messages.some(hasRelevanceMetadata);
}

function relevancePart(part: any): boolean {
  return (
    part?.type === "text" &&
    typeof part.text === "string" &&
    part.text.startsWith(RELEVANCE_START) &&
    part.text.endsWith(RELEVANCE_END)
  );
}

function withoutRelevanceParts(message: any): any[] {
  const content = Array.isArray(message?.content) ? [...message.content] : [];
  while (content.length && relevancePart(content[content.length - 1])) content.pop();
  return content;
}

function messageText(message: any): string {
  return withoutRelevanceParts(message)
    .map((part) => (typeof part?.text === "string" ? part.text : ""))
    .join("\n");
}

function latestMetadataUser(messages: any): number {
  if (!Array.isArray(messages)) return -1;
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.role === "user" && hasRelevanceMetadata(messages[index])) return index;
  }
  return -1;
}

function latestPromptText(messages: any): string | undefined {
  const index = latestMetadataUser(messages);
  return index < 0 ? undefined : messageText(messages[index]);
}

function injectMetadataRelevance(
  messages: any,
  current: string | undefined,
  sessionID: string | undefined,
  delivered: Map<string, string>,
): void {
  if (!Array.isArray(messages)) return;
  // Context-hook edits are request-only. Remove only our own trailing update
  // if a host retries the same hook, then rebuild it from the current epoch.
  while (messages.length && messages[messages.length - 1]?.id === "ocsi-relevance-update") messages.pop();
  const latest = latestMetadataUser(messages);
  let latestInjected: string | undefined;
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    const admitted = message?.metadata?.[RELEVANCE_METADATA];
    if (message?.role !== "user" || typeof admitted !== "string" || !Array.isArray(message?.content)) continue;
    const key = typeof message.id === "string" ? `${sessionID ?? ""}:${message.id}` : undefined;
    const previous = key ? delivered.get(key) : undefined;
    const hasLaterMessage = messages.slice(index + 1).some((later) => later?.role === "user" || later?.role === "assistant" || later?.role === "tool");
    // A new last user message has not been sent yet. It is safe to give it
    // current relevance; rewriting an older message would break the prefix.
    const pending = previous === undefined && !hasLaterMessage;
    const relevance = pending && typeof current === "string" ? current : previous ?? admitted;
    const content = withoutRelevanceParts(message);
    content.push({ type: "text", text: `${RELEVANCE_START}\n${relevance}\n${RELEVANCE_END}` });
    messages[index] = { ...message, content };
    if (key) {
      delivered.delete(key);
      delivered.set(key, relevance);
      if (delivered.size > 512) delivered.delete(delivered.keys().next().value as string);
    }
    if (index === latest) latestInjected = relevance;
  }
  // Do not rewrite an already-delivered user message: doing so breaks the
  // previous request's prefix. An append-only update preserves that prefix
  // and carries a relevance change discovered after prompt admission.
  if (latest >= 0 && typeof current === "string" && current !== latestInjected) {
    messages.push({
      id: "ocsi-relevance-update",
      role: "user",
      metadata: {},
      content: [{ type: "text", text: `<!-- ocsi-relevance-update-start -->\n${current}\n<!-- ocsi-relevance-update-end -->` }],
    });
  }
}

function modelRef(model: any) {
  const providerID = string(model?.providerID)?.trim();
  const id = string(model?.id)?.trim();
  return providerID && id ? { providerID, id } : undefined;
}

/** OpenCode owns payload translation, mutable delivery surfaces and subscriptions. */
export function createOpenCodeLifecycle(ctx: PluginCtx): MemoryLifecycleHost {
  const deliveredRelevance = new Map<string, string>();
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
          await ctx.session?.hook("context", async (raw: any) => {
            if (controller.signal.aborted) return;
            const append = appendSystem(raw);
            const event: any = {
              sessionID: string(raw?.sessionID),
              model: modelRef(raw?.model),
              observedResults: observedToolResults(raw?.messages),
              appendSystem: append,
              messages: raw?.messages,
              metadataTransport: metadataTransport(raw?.messages),
              promptText: latestPromptText(raw?.messages),
            };
            await handlers.context(event);
            injectMetadataRelevance(raw?.messages, event.relevance, event.sessionID, deliveredRelevance);
          }),
        );
        keep(
          await ctx.session?.hook("prompt", (raw: any) => {
            if (controller.signal.aborted) return;
            return handlers.prompt({
              sessionID: string(raw?.sessionID),
              text: string(raw?.prompt?.text) ?? "",
              setRelevance: (text: string) => {
                raw.metadata = { ...(raw.metadata ?? {}), [RELEVANCE_METADATA]: text };
              },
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
      // The rewrite knob is optional by construction: a registration
      // failure — a host that does not know the http.request hook name —
      // must not take plugin setup down for everyone who set it. Warn and
      // continue: capture still rides its route, just without the wire
      // rewrite, which is the knob's absence made visible. This sits after
      // the fatal block above on purpose: it joins the dispose ledger but
      // never triggers the dispose-and-rethrow.
      // The policy parse is core's (the same one configureAutoCapture
      // evaluates and warns about once at setup — no copy, no drift): a
      // non-lock knob simply registers no rewrite hook here, and the
      // capture route stays bounded.
      const parsed = parseGenerateSampling(ctx.options);
      if (parsed.kind === "lock") {
        const sampling = parsed.sampling;
        try {
          keep(
            await ctx.session?.hook("http.request", async (raw: any) => {
              if (controller.signal.aborted) return;
              // The kind is the whole blast radius: only generation
              // requests are rewritten. Primary turns, titles, and
              // compactions keep their sampling — the discriminator the
              // e2e wire log has to prove before merge.
              if (raw?.kind !== "generate") return;
              // The host hands a Fetch Request: .body is a one-shot
              // ReadableStream that cannot be mutated in place, so the
              // body is read through a clone — reading the original would
              // starve the request the host is about to send.
              if (!raw?.request?.body) return;
              let body: unknown;
              try {
                body = await raw.request.clone().json();
              } catch {
                return; // not JSON: nothing safe to merge into
              }
              if (!body || typeof body !== "object" || Array.isArray(body))
                return;
              const patched = {
                ...(body as Record<string, unknown>),
                ...sampling,
              };
              // Replace the request wholesale: the rebuilt copy is what
              // goes on the wire, so model-config sampling loses.
              raw.request = new Request(raw.request.url, {
                method: raw.request.method,
                headers: raw.request.headers,
                body: JSON.stringify(patched),
              });
            }),
          );
        } catch (error) {
          console.warn(
            `[opencode-self-improvement] generateOverrides: http.request hook registration failed, the generate sampling rewrite is off: ${error instanceof Error ? error.message : String(error)}`,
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
