// The scan-count control of `bench/runners/availability-policy-compare.ts`,
// pinned shape by shape without the bench and without an inference server.
//
// The contract: the control holds only when `verdicts === restatements` and no
// stored row carries the tag. An equality against the tagged-row count is the
// trap it avoids — a healthy refusal reports verdicts=1 restatements=1 and
// ZERO tagged rows (the shape `capture-available.test.ts` pins), so such an
// equality reads red on that correct behaviour and green only when the fixture
// contains no candidate at all: it measures the fixture, not the code. These
// are the shapes the extracted predicate must separate deterministically.
import { describe, expect, test } from "bun:test";
import { scanControlHolds } from "../../bench/lib/scan-control.ts";

describe("scan control", () => {
  test("a healthy refusal holds: one candidate matched, refused, stored nowhere", () => {
    // The shape an equality against the tag count cannot meet: it reads
    // `1 === 0` and calls a healthy refusal red.
    expect(
      scanControlHolds({ verdicts: 1, restatements: 1, taggedRows: 0 }),
    ).toBe(true);
  });

  test("zero candidates holds: no verdicts, no refusals, nothing tagged", () => {
    expect(
      scanControlHolds({ verdicts: 0, restatements: 0, taggedRows: 0 }),
    ).toBe(true);
  });

  test("red when a refused candidate leaked into the store as a tagged row", () => {
    expect(
      scanControlHolds({ verdicts: 1, restatements: 1, taggedRows: 1 }),
    ).toBe(false);
  });

  test("red when a matched candidate escaped unrefused", () => {
    expect(
      scanControlHolds({ verdicts: 2, restatements: 1, taggedRows: 0 }),
    ).toBe(false);
  });

  test("red when stored tagged rows sit behind no scan verdicts", () => {
    expect(
      scanControlHolds({ verdicts: 0, restatements: 0, taggedRows: 1 }),
    ).toBe(false);
  });
});
