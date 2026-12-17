import { describe, expect, test } from "vitest";
import { basisOf } from "../src/judgeCommon.ts";

describe("eng-basis-ally-vouched", () => {
  test("eng-basis-ally-vouched", () => {
    expect(basisOf({ source: "ally", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "Ally", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "ally", provenance: "observed", inferred: true, confidence: 1 })).toBe("inferred");
    expect(basisOf({ source: "gmail", provenance: "observed", confidence: 1 })).toBe("observed");
  });
});
