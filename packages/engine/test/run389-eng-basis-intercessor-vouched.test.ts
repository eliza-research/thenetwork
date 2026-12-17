import { describe, expect, test } from "vitest";
import { basisOf } from "../src/judgeCommon.ts";

describe("eng-basis-intercessor-vouched", () => {
  test("eng-basis-intercessor-vouched", () => {
    expect(basisOf({ source: "intercessor", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "Intercessor", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "intercessor", provenance: "observed", inferred: true, confidence: 1 })).toBe("inferred");
    expect(basisOf({ source: "gmail", provenance: "observed", confidence: 1 })).toBe("observed");
  });
});
