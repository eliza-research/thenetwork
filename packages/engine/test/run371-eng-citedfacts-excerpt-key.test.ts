import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-citedfacts-excerpt-key", () => {
  test("eng-citedfacts-excerpt-key", () => {
    expect(parseCitedFacts([{ ref: "P1", field: "intents[0]", excerpt: "likes hiking" }])).toEqual([{ ref: "P1", field: "intents[0]", fact: "likes hiking" }]);
    expect(parseCitedFacts([{ ref: "P1", field: "x" }])).toEqual([]);
    expect(parseCitedFacts([{ ref: "P1", field: "x", fact: "", excerpt: "likes hiking" }])).toEqual([{ ref: "P1", field: "x", fact: "likes hiking" }]);
    expect(parseCitedFacts([{ ref: "P1", field: "x", fact: 42, excerpt: "likes hiking" }])).toEqual([{ ref: "P1", field: "x", fact: "likes hiking" }]);
    expect(parseCitedFacts([{ ref: "P1", field: "x", fact: "kept", excerpt: "dropped" }])).toEqual([{ ref: "P1", field: "x", fact: "kept" }]);
  });
});
