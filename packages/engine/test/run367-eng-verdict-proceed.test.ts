import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-verdict-proceed", () => {
  test("eng-verdict-proceed", () => {
    expect(parsePassVerdict("proceed", false)).toBe("yes");
    expect(parsePassVerdict("no", false)).toBe("no");
  });
});
