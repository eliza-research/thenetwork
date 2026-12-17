import { describe, expect, test } from "vitest";
import { basisOf } from "../src/judgeCommon.ts";

describe("eng-basis-guardian-vouched", () => {
  test("eng-basis-guardian-vouched", () => {
    expect(basisOf({ source: "guardian", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "Guardian", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "guardian", provenance: "observed", inferred: true, confidence: 1 })).toBe("inferred");
    expect(basisOf({ source: "gmail", provenance: "observed", confidence: 1 })).toBe("observed");
  });
});
