import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-citedfacts-member-ref", () => {
  test("eng-citedfacts-member-ref", () => {
    expect(parseCitedFacts([{ member: "P1", field: "intents[0]", fact: "likes hiking" }])).toEqual([{ ref: "P1", field: "intents[0]", fact: "likes hiking" }]);
    expect(parseCitedFacts([{ ref: "P2", field: "x", fact: "y" }])[0].ref).toBe("P2");
    expect(parseCitedFacts([{ ref: "", member: "P1", field: "x", fact: "y" }])[0].ref).toBe("P1");
    expect(parseCitedFacts([{ ref: 42, member: "P1", field: "x", fact: "y" }])[0].ref).toBe("P1");
  });
});
