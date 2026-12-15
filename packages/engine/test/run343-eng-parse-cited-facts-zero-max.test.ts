import { describe, expect, test } from "vitest";
import { parseCitedFacts } from "../src/judgeCommon.ts";

describe("eng-parse-cited-facts-zero-max", () => {
  test("eng-parse-cited-facts-zero-max", () => {
    expect(parseCitedFacts([{ ref: "P1", field: "intents[0]", fact: "likes chess" }], 0)).toEqual([]);
    expect(parseCitedFacts([{ ref: "P1", field: "intents[0]", fact: "likes chess" }], -2)).toEqual([]);
    expect(parseCitedFacts([{ ref: "P1", field: "intents[0]", fact: "likes chess" }], 1)).toHaveLength(1);
    const facts = [1, 2, 3, 4].map(i => ({ ref: `P${i}`, field: "f", fact: `fact ${i}` }));
    expect(parseCitedFacts(facts, 2.5)).toHaveLength(2);
    expect(parseCitedFacts(facts, 0.5)).toEqual([]);
  });
});
