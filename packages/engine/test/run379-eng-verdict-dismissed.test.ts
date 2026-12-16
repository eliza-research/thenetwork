import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict } from "../src/judgeCommon.ts";

describe("eng-verdict-dismissed", () => {
  test("eng-verdict-dismissed", () => {
    expect(parsePassVerdict("dismissed", false)).toBe("no");
    expect(parsePassVerdict("yes", false)).toBe("yes");
    expect(parsePassVerdict("maybe", false)).toBeUndefined();
  });
});
