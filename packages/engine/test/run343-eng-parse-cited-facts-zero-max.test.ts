import { describe, expect, test } from "vitest";
import { parseCitedFacts } from "../src/judgeCommon.ts";

describe("eng-parse-cited-facts-zero-max", () => {
  test("eng-parse-cited-facts-zero-max", () => {
    expect(parseCitedFacts([{ ref: "P1", field: "intents[0]", fact: "likes chess" }], 0)).toEqual([]);
    expect(parseCitedFacts([{ ref: "P1", field: "intents[0]", fact: "likes chess" }], -2)).toEqual([]);
    expect(parseCitedFacts([{ ref: "P1", field: "intents[0]", fact: "likes chess" }], 1)).toHaveLength(1);
  });
});
