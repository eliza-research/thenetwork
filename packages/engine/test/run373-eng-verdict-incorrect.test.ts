import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-verdict-incorrect", () => {
  test("eng-verdict-incorrect", () => {
    expect(parsePassVerdict("incorrect", false)).toBe("no");
    expect(parsePassVerdict("yes", false)).toBe("yes");
  });
});
