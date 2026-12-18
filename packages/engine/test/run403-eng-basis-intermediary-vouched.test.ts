import { describe, expect, test } from "vitest";
import { basisOf } from "../src/judgeCommon.ts";

describe("eng-basis-intermediary-vouched", () => {
  test("eng-basis-intermediary-vouched", () => {
    expect(basisOf({ source: "intermediary", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "Intermediary", provenance: "observed", confidence: 1 })).toBe("vouched");
    expect(basisOf({ source: "intermediary", provenance: "observed", inferred: true, confidence: 1 })).toBe("inferred");
    expect(basisOf({ source: "gmail", provenance: "observed", confidence: 1 })).toBe("observed");
  });
});
