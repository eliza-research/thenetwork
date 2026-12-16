import { describe, expect, test } from "vitest";
import { basisOf, boundaryRelevance, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-verdict-unknown-insufficient", () => {
  test("eng-verdict-unknown-insufficient", () => {
    expect(parsePassVerdict("unknown", true)).toBe("insufficient_information");
    expect(parsePassVerdict("unknown", false)).toBeUndefined();
    expect(parsePassVerdict("no", true)).toBe("no");
  });
});
