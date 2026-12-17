import { describe, expect, test } from "vitest";
import { basisOf } from "../src/judgeCommon.ts";

describe("eng-basis-recommender-vouched", () => {
  test("eng-basis-recommender-vouched", () => {
    expect(basisOf({ source: "recommender", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "Recommender", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "recommender", provenance: "observed", inferred: true, confidence: 1 })).toBe("inferred");
    expect(basisOf({ source: "gmail", provenance: "observed", confidence: 1 })).toBe("observed");
  });
});
