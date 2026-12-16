import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-verdict-denied", () => {
  test("eng-verdict-denied", () => {
    expect(parsePassVerdict("denied", false)).toBe("no");
    expect(parsePassVerdict("yes", false)).toBe("yes");
  });
});
