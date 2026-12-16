import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-verdict-affirmative", () => {
  test("eng-verdict-affirmative", () => {
    expect(parsePassVerdict("affirmative", false)).toBe("yes");
    expect(parsePassVerdict("no", false)).toBe("no");
  });
});
