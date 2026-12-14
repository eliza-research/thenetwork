import { describe, expect, test } from "vitest";
import { parseCitedFacts } from "../src/judgeCommon.ts";

describe("judgecommon-cited-max0", () => {
  test("judgecommon-cited-max0", () => {
    expect(parseCitedFacts([{ ref: "P1", field: "intents[0]", fact: "likes chess" }], 0)).toEqual([]);
    expect(parseCitedFacts([{ ref: "P1", field: "intents[0]", fact: "likes chess" }], 1)).toHaveLength(1);
  });
});
