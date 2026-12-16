import { describe, expect, test } from "vitest";
import { basisOf, keyOrderOk, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-prob-percent-word", () => {
  test("eng-prob-percent-word", () => {
    expect(prob("70 percent")).toBe(0.7);
    expect(prob("70")).toBe(0.7);
  });
});
