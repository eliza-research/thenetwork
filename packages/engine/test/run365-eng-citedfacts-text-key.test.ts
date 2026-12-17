import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-citedfacts-text-key", () => {
  test("eng-citedfacts-text-key", () => {
    expect(parseCitedFacts([{ ref: "P1", field: "intents[0]", text: "likes hiking" }])).toEqual([{ ref: "P1", field: "intents[0]", fact: "likes hiking" }]);
    expect(parseCitedFacts([{ ref: "P1", field: "x" }])).toEqual([]);
    expect(parseCitedFacts([{ ref: "P1", field: "x", fact: "", text: "likes hiking" }])[0].fact).toBe("likes hiking");
    expect(parseCitedFacts([{ ref: "P1", field: "x", fact: 42, text: "likes hiking" }])[0].fact).toBe("likes hiking");
  });
});
