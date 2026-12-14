import { describe, expect, test } from "vitest";
import { parseCitedFacts } from "../src/judgeCommon.ts";

describe("cited-facts-cap-validation", () => {
  test("cited-facts-cap-validation", () => {
    const facts = [{ ref: "a", field: "f", fact: "one" }, { ref: "b", field: "f", fact: "two" }];
    expect(parseCitedFacts(facts, -1)).toEqual([]);
    expect(parseCitedFacts(facts, Number.NaN)).toHaveLength(2);
    expect(parseCitedFacts(facts, 1)).toHaveLength(1);
  });
});
