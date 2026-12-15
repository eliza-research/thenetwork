import { describe, expect, test } from "vitest";
import { weightedTerms } from "../src/match/pair.ts";

describe("eng-weighted-terms-corrupt", () => {
  test("eng-weighted-terms-corrupt", () => {
    const terms = weightedTerms({ complement: Number.NaN, affinity: 1, closeness: 1, pack: 1 } as never, true, true, { complement: 10, affinity: Number.POSITIVE_INFINITY, closeness: 5, pack: 5 });
    expect(terms[0]).toEqual({ weight: 0, value: 10 });
    expect(terms[1]).toEqual({ weight: 1, value: 0 });
    expect(terms[2]).toEqual({ weight: 1, value: 5 });
  });
});
