import { readFileSync } from "node:fs";
import { join } from "node:path";
import { memoryDirectory } from "opencode-self-improvement/host";

export function memoryOptions(
  overrides: Record<string, unknown> = {},
  host = { name: "oh-my-pi", configEnv: "OMP_MEMORY_CONFIG" },
): Record<string, unknown> {
  const explicit = process.env[host.configEnv];
  const file = explicit || join(memoryDirectory(), `${host.name}.json`);
  let text = "{}";
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (explicit || (error as NodeJS.ErrnoException).code !== "ENOENT")
      throw new Error(`Cannot read ${host.name} memory configuration: ${file}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(
      `Invalid JSON in ${host.name} memory configuration: ${file}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error(
      `${host.name} memory configuration must be an options object: ${file}`,
    );
  const options = { ...parsed, ...overrides } as Record<string, unknown>;
  for (const key of [
    "autoCapture",
    "captureOnCompact",
    "captureGuidedRules",
    "captureDelta",
    "captureOnSignal",
    "contradictionSurface",
    "notifyBlocked",
  ]) {
    if (options[key] !== undefined && typeof options[key] !== "boolean")
      throw new Error(`${host.name} memory option ${key} must be boolean`);
  }
  // captureEveryNTurns is not a boolean: 0 is the documented off switch
  // (docs/reference/options.md), and every other present value must be a
  // positive integer (a numeric string is accepted, as everywhere else).
  // A boolean here would coerce to one - Number(true) === 1, the most
  // aggressive cadence - without an error.
  // Absent, the key is left alone: the shared parse (src/runtime/capture.ts)
  // defaults it on at 5, so every adapter gets the same default.
  const cadence = options.captureEveryNTurns;
  if (cadence !== undefined) {
    const value =
      typeof cadence === "number" || typeof cadence === "string"
        ? Number(cadence)
        : Number.NaN;
    if (!Number.isSafeInteger(value) || value < 0)
      throw new Error(
        `${host.name} memory option captureEveryNTurns must be a non-negative integer (0 is the off switch)`,
      );
  }
  return options;
}
