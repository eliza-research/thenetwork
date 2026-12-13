import { describe, expect, test } from "vitest";
import { parseCitedFacts } from "../src/judgeCommon.ts";

describe("cited facts cap", () => {
  test("zero and negative caps return nothing, NaN uses the default", () => {
    const facts = [{ ref: "P1", field: "intents[0]", fact: "likes hiking" }];
    expect(parseCitedFacts(facts, 0)).toEqual([]);
    expect(parseCitedFacts(facts, -3)).toEqual([]);
    expect(parseCitedFacts(facts, NaN)).toHaveLength(1);
    expect(parseCitedFacts(facts, 1)).toHaveLength(1);
  });
});
