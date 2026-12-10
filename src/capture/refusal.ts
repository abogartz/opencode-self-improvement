// Provider-refusal classification: the closed vocabulary a refused capture
// call is recorded under, and the mapping from an error message to one code.
// The writer (src/runtime/capture.ts) records a classified refusal under its
// own reason instead of the generic capture_threw bucket; the status reader
// (src/status/metrics.ts) allowlists every code here; the report
// (src/status/report.ts) renders each one. The enumeration test in
// test/status/status.test.ts refuses a code without a rendering.
//
// The mapping is message-shaped on purpose. Provider error objects are
// external to this repo — the adapter passes host errors through raw — so
// the message is the one shape every host delivers. An error that matches no
// pattern stays in capture_threw: an unclassifiable error must never suspend
// capture, because a wrong "permanent" verdict is exactly the silent loss
// this vocabulary exists to name.

export const CAPTURE_REFUSAL_REASONS = [
  "quota_exhausted",
  "auth_failed",
  "model_unavailable",
  "rate_limited",
] as const;
export type CaptureRefusalReason = (typeof CAPTURE_REFUSAL_REASONS)[number];

/**
 * The classes that stop attempts for the session until the resolved model
 * ref changes: the provider will not serve until quota, credentials, or the
 * model itself changes — conditions outside this process. Every other class
 * retries with backoff and never suspends.
 */
export const PERMANENT_REFUSAL_REASONS: readonly CaptureRefusalReason[] = [
  "quota_exhausted",
  "auth_failed",
  "model_unavailable",
];

/**
 * Ordered patterns: the first match wins, so the specific condition is
 * tested before the generic one. A 429 that names a quota is a session-long
 * condition, and so is a free-tier usage limit ("Free usage limit reached");
 * a bare 429 or "too many requests" is the transient rate limit. Each
 * pattern is pinned by a case-bank row in
 * test/capture/provider-refusal.test.ts.
 */
const CLASSIFIERS: readonly (readonly [RegExp, CaptureRefusalReason])[] = [
  [/quota|free usage limit|usage limit reached/i, "quota_exhausted"],
  [
    /unauthorized|forbidden|invalid (?:api )?key|authentication/i,
    "auth_failed",
  ],
  [
    /\bmodel\b[^.]*\b(?:not found|not available|unavailable|disabled)\b/i,
    "model_unavailable",
  ],
  [/rate.?limit|too many requests|\b429\b/i, "rate_limited"],
];

/**
 * The refusal class of an error message, or null when the message matches no
 * pattern. Callers pass the mirrored (redacted) message the evidence line
 * carries, so classification and evidence cannot diverge.
 */
export function classifyProviderRefusal(
  message: string,
): CaptureRefusalReason | null {
  for (const [pattern, reason] of CLASSIFIERS) {
    if (pattern.test(message)) return reason;
  }
  return null;
}
