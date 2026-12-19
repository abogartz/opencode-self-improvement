import type {
  GenerateSampling,
  SessionModelRef,
} from "opencode-self-improvement/host";

type Fields = Record<string, unknown>;

function object(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Only these two containers support dotted leaves. Never walk an arbitrary
// path or let a sampling option replace the prompt, model or tool surface.
const containers = ["generationConfig", "generationConfig.thinkingConfig"];
const reserved = new Set([
  "__proto__",
  "prototype",
  "constructor",
  "model",
  "models",
  "messages",
  "input",
  "prompt",
  "system",
  "instructions",
  "previous_response_id",
  "conversation",
  "functions",
  "function_call",
  "cachedContent",
  "cached_content",
  "system_instruction",
  "tool_config",
  "toolChoice",
  "generation_config",
  "thinking_config",
  "contents",
  "systemInstruction",
  "tools",
  "tool_choice",
  "toolConfig",
  "stream",
  "generationConfig",
  "thinkingConfig",
]);

function supported(key: string) {
  const dot = key.lastIndexOf(".");
  const leaf = key.slice(dot + 1);
  return (
    leaf.trim() &&
    !reserved.has(leaf) &&
    (dot === -1 || containers.includes(key.slice(0, dot)))
  );
}

/** Parse once per host. Both the route and the wire hook use the same entries. */
export function parseCaptureOptions(options?: Fields) {
  const entries = new Map<string, Fields>();
  const raw = options?.captureOptions;
  if (raw === undefined || options?.captureModel !== undefined) return entries;
  let invalid = !object(raw);
  for (const [ref, vars] of Object.entries(object(raw) ? raw : {})) {
    const slash = ref.indexOf("/");
    if (
      slash < 1 ||
      !ref.slice(0, slash).trim() ||
      !ref.slice(slash + 1).trim() ||
      !object(vars)
    ) {
      invalid = true;
      continue;
    }
    const fields = Object.entries(vars).filter(([key]) => supported(key));
    if (fields.length !== Object.keys(vars).length) invalid = true;
    if (fields.length) entries.set(ref, Object.fromEntries(fields));
  }
  if (invalid)
    console.warn(
      "[opencode-self-improvement] captureOptions: ignored invalid entries or unsupported paths. Expected provider/id keys with sampling objects.",
    );
  return entries;
}

export function forModel(
  entries: Map<string, Fields>,
  model?: SessionModelRef,
) {
  if (!model?.providerID || !model.id) return;
  return entries.get(`${model.providerID}/${model.id}`);
}

export function mergeSampling(
  body: Fields,
  vars?: Fields,
  lock?: GenerateSampling,
  anthropic = false,
) {
  const result = { ...body };
  const gemini = Array.isArray(body.contents) || object(body.generationConfig);
  for (const [key, value] of Object.entries(vars ?? {})) {
    if (!key.includes(".")) {
      if (key === "reasoning" && object(value)) {
        const reasoning = {
          ...(object(body.reasoning) ? body.reasoning : {}),
          ...value,
        };
        if ("effort" in value) delete reasoning.max_tokens;
        else if ("max_tokens" in value) delete reasoning.effort;
        result.reasoning = reasoning;
      } else result[key] = value;
      continue;
    }
    const config = object(result.generationConfig)
      ? result.generationConfig
      : {};
    const leaf = key.slice(key.lastIndexOf(".") + 1);
    if (key.startsWith("generationConfig.thinkingConfig.")) {
      const thinking = object(config.thinkingConfig)
        ? config.thinkingConfig
        : {};
      if (leaf === "thinkingBudget" && thinking.thinkingLevel !== undefined)
        continue;
      const thinkingConfig = { ...thinking, [leaf]: value };
      if (leaf === "thinkingLevel") delete thinkingConfig.thinkingBudget;
      result.generationConfig = { ...config, thinkingConfig };
    } else {
      result.generationConfig = {
        ...config,
        [leaf]: value,
      };
    }
  }
  if (gemini) {
    const config = object(result.generationConfig)
      ? result.generationConfig
      : {};
    const temperature =
      lock?.temperature ?? config.temperature ?? result.temperature;
    if (temperature !== undefined)
      result.generationConfig = { ...config, temperature };
    delete result.temperature;
    delete result.reasoning_effort;
    return result;
  }
  if (lock?.temperature !== undefined) result.temperature = lock.temperature;
  const effort = lock?.reasoning_effort;
  if (effort === undefined) return result;
  const enabled = effort !== "none" && effort !== "off";
  if (anthropic) {
    // Anthropic needs a budget or an adaptive mode to enable thinking.
    // A bare effort is insufficient to synthesize that configuration.
    if (!enabled && object(result.thinking))
      result.thinking = { type: "disabled" };
    delete result.reasoning_effort;
    return result;
  }
  if (object(result.reasoning) || Array.isArray(body.input)) {
    const reasoning = object(result.reasoning) ? { ...result.reasoning } : {};
    delete reasoning.max_tokens;
    if ("enabled" in reasoning) reasoning.enabled = enabled;
    result.reasoning = { ...reasoning, effort };
    delete result.reasoning_effort;
  } else if (typeof result.enable_thinking === "boolean") {
    result.enable_thinking = enabled;
    if (enabled || "reasoning_effort" in result)
      result.reasoning_effort = effort;
  } else if (object(result.thinking) && "type" in result.thinking) {
    if (!enabled) result.thinking = { type: "disabled" };
    else if (result.thinking.type === "disabled")
      result.thinking = { type: "enabled" };
    if (enabled || "reasoning_effort" in result)
      result.reasoning_effort = effort;
  } else result.reasoning_effort = effort;
  return result;
}
