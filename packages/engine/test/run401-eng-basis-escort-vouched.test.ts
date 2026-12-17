import { describe, expect, test } from "vitest";
import { basisOf } from "../src/judgeCommon.ts";

describe("eng-basis-escort-vouched", () => {
  test("eng-basis-escort-vouched", () => {
    expect(basisOf({ source: "escort", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "Escort", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "escort", provenance: "observed", inferred: true, confidence: 1 })).toBe("inferred");
    expect(basisOf({ source: "gmail", provenance: "observed", confidence: 1 })).toBe("observed");
    expect(basisOf({ source: " escorts", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "escort_service", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "escort", provenance: "inferred", confidence: 1 })).toBe("inferred");
    expect(basisOf({ provenance: "vouched", inferred: true, confidence: 1 })).toBe("inferred");
  });
});
