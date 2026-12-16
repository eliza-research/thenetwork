import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict } from "../src/judgeCommon.ts";

describe("eng-verdict-permitted", () => {
  test("eng-verdict-permitted", () => {
    expect(parsePassVerdict("permitted", false)).toBe("yes");
    expect(parsePassVerdict("yes", false)).toBe("yes");
    expect(parsePassVerdict("maybe", false)).toBeUndefined();
  });
});
