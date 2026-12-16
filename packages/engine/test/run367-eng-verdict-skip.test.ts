import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-verdict-skip", () => {
  test("eng-verdict-skip", () => {
    expect(parsePassVerdict("skip", false)).toBe("no");
    expect(parsePassVerdict("yes", false)).toBe("yes");
  });
});
