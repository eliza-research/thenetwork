import { describe, expect, test } from "vitest";
import { basisOf } from "../src/judgeCommon.ts";

describe("eng-basis-chaperone-vouched", () => {
  test("eng-basis-chaperone-vouched", () => {
    expect(basisOf({ source: "chaperone", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "Chaperone", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "chaperone", provenance: "observed", inferred: true, confidence: 1 })).toBe("inferred");
    expect(basisOf({ source: "gmail", provenance: "observed", confidence: 1 })).toBe("observed");
    expect(basisOf({ source: " chaperone", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "chaperones", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "chaperone", provenance: "inferred", confidence: 1 })).toBe("inferred");
    expect(basisOf({ provenance: "vouched", inferred: true, confidence: 1 })).toBe("inferred");
  });
});
