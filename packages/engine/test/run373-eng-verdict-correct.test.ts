import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-verdict-correct", () => {
  test("eng-verdict-correct", () => {
    expect(parsePassVerdict("correct", false)).toBe("yes");
    expect(parsePassVerdict("yes", false)).toBe("yes");
  });
});
