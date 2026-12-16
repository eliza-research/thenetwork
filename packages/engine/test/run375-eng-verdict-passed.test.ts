import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict } from "../src/judgeCommon.ts";

describe("eng-verdict-passed", () => {
  test("eng-verdict-passed", () => {
    expect(parsePassVerdict("passed", false)).toBe("yes");
    expect(parsePassVerdict("yes", false)).toBe("yes");
    expect(parsePassVerdict("maybe", false)).toBeUndefined();
  });
});
