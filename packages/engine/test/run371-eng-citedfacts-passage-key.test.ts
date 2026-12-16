import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-citedfacts-passage-key", () => {
  test("eng-citedfacts-passage-key", () => {
    expect(parseCitedFacts([{ ref: "P1", field: "intents[0]", passage: "likes hiking" }])).toEqual([{ ref: "P1", field: "intents[0]", fact: "likes hiking" }]);
    expect(parseCitedFacts([{ ref: "P1", field: "x" }])).toEqual([]);
    expect(parseCitedFacts([{ ref: "P1", field: "x", fact: "", passage: "likes hiking" }])).toEqual([{ ref: "P1", field: "x", fact: "likes hiking" }]);
    expect(parseCitedFacts([{ ref: "P1", field: "x", fact: 42, passage: "likes hiking" }])).toEqual([{ ref: "P1", field: "x", fact: "likes hiking" }]);
    expect(parseCitedFacts([{ ref: "P1", field: "x", fact: "kept", passage: "dropped" }])).toEqual([{ ref: "P1", field: "x", fact: "kept" }]);
  });
});
