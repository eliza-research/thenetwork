import { describe, expect, test } from "vitest";
import { parseCitedFacts } from "../src/judgeCommon.ts";

describe("eng-citedfacts-extract-key", () => {
  test("eng-citedfacts-extract-key", () => {
    expect(parseCitedFacts([{ ref: "P1", field: "intents[0]", extract: "likes hiking" }])).toEqual([{ ref: "P1", field: "intents[0]", fact: "likes hiking" }]);
    expect(parseCitedFacts([{ ref: "P1", field: "intents[0]", fact: "", extract: "likes hiking" }])).toEqual([{ ref: "P1", field: "intents[0]", fact: "likes hiking" }]);
    expect(parseCitedFacts([{ ref: "P1", field: "intents[0]", fact: 42, extract: "likes hiking" }])).toEqual([{ ref: "P1", field: "intents[0]", fact: "likes hiking" }]);
    expect(parseCitedFacts([{ ref: "P1", field: "x" }])).toEqual([]);
  });
});
