import { describe, expect, test } from "vitest";
import { parseCitedFacts } from "../src/judgeCommon.ts";

describe("eng-citedfacts-footnote-key", () => {
  test("eng-citedfacts-footnote-key", () => {
    expect(parseCitedFacts([{ ref: "P1", field: "intents[0]", footnote: "likes hiking" }])).toEqual([{ ref: "P1", field: "intents[0]", fact: "likes hiking" }]);
    expect(parseCitedFacts([{ ref: "P1", field: "intents[0]", fact: "", footnote: "likes hiking" }])).toEqual([{ ref: "P1", field: "intents[0]", fact: "likes hiking" }]);
    expect(parseCitedFacts([{ ref: "P1", field: "intents[0]", fact: 42, footnote: "likes hiking" }])).toEqual([{ ref: "P1", field: "intents[0]", fact: "likes hiking" }]);
    expect(parseCitedFacts([{ ref: "P1", field: "x" }])).toEqual([]);
  });
});
