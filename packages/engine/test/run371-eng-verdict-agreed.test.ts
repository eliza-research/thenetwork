import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-verdict-agreed", () => {
  test("eng-verdict-agreed", () => {
    expect(parsePassVerdict("agreed", false)).toBe("yes");
    expect(parsePassVerdict("yes", false)).toBe("yes");
  });
});
