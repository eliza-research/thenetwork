import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-citedfacts-evidence-key", () => {
  test("eng-citedfacts-evidence-key", () => {
    expect(parseCitedFacts([{ ref: "P1", field: "intents[0]", evidence: "likes hiking" }])).toEqual([{ ref: "P1", field: "intents[0]", fact: "likes hiking" }]);
    expect(parseCitedFacts([{ ref: "P1", field: "x" }])).toEqual([]);
    expect(parseCitedFacts([{ ref: "P1", field: "x", fact: "", evidence: "likes hiking" }])).toEqual([{ ref: "P1", field: "x", fact: "likes hiking" }]);
    expect(parseCitedFacts([{ ref: "P1", field: "x", fact: 42, evidence: "likes hiking" }])).toEqual([{ ref: "P1", field: "x", fact: "likes hiking" }]);
  });
});
