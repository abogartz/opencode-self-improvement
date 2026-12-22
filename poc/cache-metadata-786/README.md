# Cache metadata POC for #786

This branch preserves the validated append-only metadata transport POC for `abogartz/opencode-self-improvement#786`.

## Source candidate

The candidate is based on `35edaa8` (`0.52.1`) and changes only:

- `src/adapters/opencode/lifecycle.ts`
- `src/host/lifecycle.ts`
- `src/inject/epochs.ts`
- `src/runtime/events.ts`

It keeps relevance out of the cached system prefix and delivers changes through message metadata and an append-only `ocsi-relevance-update` user message. Already-delivered messages are not rewritten.

## Verified findings

- The controls reproduce `cached: 0` when delivered relevance bytes change.
- Both metadata candidates passed the 13-arm fake-host matrix; `validate-metadata.py` reported 48 assertions across four versions and 13 arms.
- The real OpenCode host test delivered the mid-turn correction with large cache reads on both candidates. The loaded `0.55.0` control fell back to the 1907-token system prefix.
- The targeted suites matched the unmodified controls: loaded candidates had the same two pre-existing epoch-freeze failures; local candidates had no failures.

## Harness

`harness/` contains the original reproduction scripts and the definitive findings. These are archival POC scripts with hardcoded temporary paths and local EVO configuration references; they are not a production deployment or a portable test suite. Raw logs and temporary repository copies are intentionally not included.
