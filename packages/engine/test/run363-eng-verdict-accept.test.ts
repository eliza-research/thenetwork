import { describe, expect, test } from "vitest";
import { basisOf, keyOrderOk, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-verdict-accept", () => {
  test("eng-verdict-accept", () => {
    expect(parsePassVerdict("accept", false)).toBe("yes");
    expect(parsePassVerdict("maybe", false)).toBeUndefined();
  });
});
