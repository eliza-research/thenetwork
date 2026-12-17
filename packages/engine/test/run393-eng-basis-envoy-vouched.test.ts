import { describe, expect, test } from "vitest";
import { basisOf } from "../src/judgeCommon.ts";

describe("eng-basis-envoy-vouched", () => {
  test("eng-basis-envoy-vouched", () => {
    expect(basisOf({ source: "envoy", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "Envoy", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "envoy", provenance: "observed", inferred: true, confidence: 1 })).toBe("inferred");
    expect(basisOf({ source: "gmail", provenance: "observed", confidence: 1 })).toBe("observed");
  });
});
