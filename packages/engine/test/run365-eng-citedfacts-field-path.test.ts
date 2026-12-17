import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-citedfacts-field-path", () => {
  test("eng-citedfacts-field-path", () => {
    expect(parseCitedFacts([{ ref: "P1", path: "intents[0]", fact: "likes hiking" }])).toEqual([{ ref: "P1", field: "intents[0]", fact: "likes hiking" }]);
    expect(parseCitedFacts([{ ref: "P1", field: "x", fact: "y" }])[0].field).toBe("x");
    expect(parseCitedFacts([{ ref: "P1", field: "", path: "intents[0]", fact: "likes hiking" }])[0].field).toBe("intents[0]");
    expect(parseCitedFacts([{ ref: "P1", field: 42, path: "intents[0]", fact: "likes hiking" }])[0].field).toBe("intents[0]");
  });
});
