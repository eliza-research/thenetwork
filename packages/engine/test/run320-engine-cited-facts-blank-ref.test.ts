import { describe, expect, test } from "vitest";
import { parseCitedFacts } from "../src/judgeCommon.ts";

describe("engine-cited-facts-blank-ref", () => {
  test("engine-cited-facts-blank-ref", () => {
    expect(parseCitedFacts([{ ref: "", field: "intents[0]", fact: "likes chess" }])).toEqual([]);
    expect(parseCitedFacts([{ ref: "P1", field: "  ", fact: "likes chess" }])).toEqual([]);
    expect(parseCitedFacts([{ ref: "P1", field: "intents[0]", fact: "likes chess" }])).toHaveLength(1);
  });
});
