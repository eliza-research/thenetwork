import { describe, expect, test } from "vitest";
import { basisOf, keyOrderOk, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-prob-fraction-string", () => {
  test("eng-prob-fraction-string", () => {
    expect(prob("3/4")).toBe(0.75);
    expect(prob("5/4")).toBeUndefined();
    expect(prob("0.5")).toBe(0.5);
  });
});
