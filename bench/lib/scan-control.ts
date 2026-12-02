// The scan-count control of `bench/runners/availability-policy-compare.ts`,
// extracted so every shape it must separate is pinned without the bench and
// without live model time.
//
// `verdicts` counts candidates the availability check matched; `restatements`
// counts candidates it refused because of it. Under ADR 0009 every candidate
// the check matched is refused by it and none reaches the store, so the control
// holds when the two counts are equal and ZERO stored rows carry the tag: red
// when a refused candidate is stored (`taggedRows > 0`) or when a matched
// candidate escaped unrefused (`verdicts > restatements`).
//
// Comparing either count with the number of tagged rows is deliberately NOT
// part of the contract. A healthy refusal reports verdicts=1, restatements=1
// and zero tagged rows — the shape `test/capture/capture-available.test.ts`
// pins — so an equality against the tag count reads red on that correct
// behaviour and green only when the fixture holds no candidate at all: it
// measures the fixture, not the code.
//
// This lives in its own module rather than inside the runner because the runner
// executes top-to-bottom when imported — a unit case bank could not import it
// without running the whole bench. Same shape as `bench/lib/legacy-tokenizer.ts`.
export function scanControlHolds({
  verdicts,
  restatements,
  taggedRows,
}: {
  verdicts: number;
  restatements: number;
  taggedRows: number;
}): boolean {
  return verdicts === restatements && taggedRows === 0;
}
