import { describe, expect, test } from "vitest";
import { basisOf, keyOrderOk, parseCitedFacts, parsePassVerdict, prob } from "../src/judgeCommon.ts";

describe("eng-basis-vouched-source", () => {
  test("eng-basis-vouched-source", () => {
    expect(basisOf({ source: "vouched", provenance: "connected", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "gmail", provenance: "connected", confidence: 1 })).toBe("observed");
    expect(basisOf({ source: "Vouched", provenance: "connected", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "VOUCHED", provenance: "connected", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "Vouch", provenance: "connected", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "gmail", provenance: "Vouched", confidence: 1 })).toBe("vouched");
  });
});
