import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-verdict-granted", () => {
  test("eng-verdict-granted", () => {
    expect(parsePassVerdict("granted", false)).toBe("yes");
    expect(parsePassVerdict("yes", false)).toBe("yes");
  });
});
