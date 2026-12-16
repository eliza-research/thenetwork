import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-verdict-negative", () => {
  test("eng-verdict-negative", () => {
    expect(parsePassVerdict("negative", false)).toBe("no");
    expect(parsePassVerdict("yes", false)).toBe("yes");
  });
});
