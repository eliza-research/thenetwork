import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-verdict-unclear-insufficient", () => {
  test("eng-verdict-unclear-insufficient", () => {
    expect(parsePassVerdict("unclear", true)).toBe("insufficient_information");
    expect(parsePassVerdict("yes", true)).toBe("yes");
    expect(parsePassVerdict("unclear", false)).toBeUndefined();
  });
});
