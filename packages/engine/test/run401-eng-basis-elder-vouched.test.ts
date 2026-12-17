import { describe, expect, test } from "vitest";
import { basisOf } from "../src/judgeCommon.ts";

describe("eng-basis-elder-vouched", () => {
  test("eng-basis-elder-vouched", () => {
    expect(basisOf({ source: "elder", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "Elder", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "elder", provenance: "observed", inferred: true, confidence: 1 })).toBe("inferred");
    expect(basisOf({ source: "gmail", provenance: "observed", confidence: 1 })).toBe("observed");
  });
});
