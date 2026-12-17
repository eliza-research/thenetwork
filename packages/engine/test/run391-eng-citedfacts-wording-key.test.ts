import { describe, expect, test } from "vitest";
import { parseCitedFacts } from "../src/judgeCommon.ts";

describe("eng-citedfacts-wording-key", () => {
  test("eng-citedfacts-wording-key", () => {
    expect(parseCitedFacts([{ ref: "P1", field: "intents[0]", wording: "likes hiking" }])).toEqual([{ ref: "P1", field: "intents[0]", fact: "likes hiking" }]);
    expect(parseCitedFacts([{ ref: "P1", field: "intents[0]", fact: "", wording: "likes hiking" }])).toEqual([{ ref: "P1", field: "intents[0]", fact: "likes hiking" }]);
    expect(parseCitedFacts([{ ref: "P1", field: "intents[0]", fact: 42, wording: "likes hiking" }])).toEqual([{ ref: "P1", field: "intents[0]", fact: "likes hiking" }]);
    expect(parseCitedFacts([{ ref: "P1", field: "x" }])).toEqual([]);
  });
});
