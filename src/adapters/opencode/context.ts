// Structural subset of the OpenCode host used by setup and hook wiring.
export interface OpenCodeTool {
  name: string;
  description: string;
  input: Record<string, unknown>;
  options?: { codemode?: boolean; namespace?: string };
  execute: (args: any, context: any) => Promise<{ content: string }>;
}
interface ToolEditorLike {
  add: (tool: OpenCodeTool) => void;
}
interface HookReg {
  dispose?: () => Promise<void> | void;
}
export interface PluginCtx {
  location?: { directory?: string };
  options?: Record<string, unknown>;
  tool?: {
    transform: (cb: (editor: ToolEditorLike) => void) => Promise<unknown>;
    hook: (
      name: "execute.before" | "execute.after",
      cb: (event: any) => Promise<void> | void,
    ) => Promise<HookReg | void>;
  };
  session?: {
    // "http.request" carries the wire request a session is about to send
    // (`{ kind, model, request: Request }` — a Fetch Request whose .body is a
    // one-shot stream); the lifecycle registers it only for
    // generateOverrides or captureOptions. The shape is pinned by the adapter tests,
    // not by the SDK: the installed @opencode/plugin is type-only here.
    hook: (
      name: "context" | "prompt" | "compaction" | "http.request",
      cb: (event: any) => Promise<void> | void,
    ) => Promise<HookReg | void>;
    context?: (input: { sessionID: string }) => Promise<unknown>;
    get?: (input: { sessionID: string }) => Promise<unknown>;
    // The unset-captureModel route: generation that rides the session's own
    // model, so the session's http.request hooks can see and rewrite it.
    // Mirrors generate.text's `{ text } | string` normalization and signal.
    generate?: (
      input: { sessionID: string; prompt: string },
      options?: { signal?: AbortSignal },
    ) => Promise<{ text?: string } | string>;
  };
  event?: {
    subscribe: (o?: { signal?: AbortSignal }) => AsyncIterable<unknown>;
  };
  model?: {
    default?:
      | {
          get?: () => { providerID: string; modelID: string } | undefined;
        }
      | ((input?: { location?: { directory?: string } }) => Promise<{
          data: { providerID: string; modelID: string } | null;
        }>);
  };
  generate?: {
    text: (
      input: { prompt: string; model: { providerID: string; id: string } },
      options?: { signal?: AbortSignal },
    ) => Promise<{ text?: string } | string>;
  };
}
